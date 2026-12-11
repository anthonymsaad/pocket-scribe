// Runs the speech and note-writing models inside the browser, off the main
// thread. Audio and text never leave this worker except back to the page.

import { pipeline, env, TextStreamer, InterruptableStoppingCriteria } from '../../vendor/transformers/transformers.min.js';
import { resample } from '../audio-util.js';

// The library picks a runtime build for this browser and points at a CDN.
// Keep its choice of build, but load our own vendored copy instead.
const VENDOR = new URL('../../vendor/transformers/', import.meta.url).href;
const cdn = env.backends.onnx.wasm.wasmPaths;
const plain = typeof cdn?.mjs === 'string' && !cdn.mjs.includes('.asyncify');
const variant = plain ? '' : '.asyncify';
env.backends.onnx.wasm.wasmPaths = {
  mjs: `${VENDOR}ort-wasm-simd-threaded${variant}.mjs`,
  wasm: `${VENDOR}ort-wasm-simd-threaded${variant}.wasm`,
};
// Load the runtime straight from our own origin (the service worker keeps it
// offline). The library's own cache would import it from a blob: URL, which
// the content security policy forbids.
env.useWasmCache = false;
env.allowLocalModels = false;

// Model ids are pinned to exact commits so the weights cannot change underneath the app.
const ASR = {
  base: { id: 'onnx-community/whisper-base.en', revision: '51eefc0af78b103839eda9e7e4f4186acc6517fe' },
  small: { id: 'onnx-community/whisper-small.en', revision: '482fb8ba081b6e906f92efe103622316b2a0cc69' },
  // Same model as "base", 8-bit and on the processor: about 80 MB, for phones short on memory.
  lite: { id: 'onnx-community/whisper-base.en', revision: '51eefc0af78b103839eda9e7e4f4186acc6517fe', cpuOnly: true },
};
const LLM = {
  gemma1b: { id: 'onnx-community/gemma-3-1b-it-ONNX', revision: 'a58439f40017d3b99c7d378ff525e54e0ba08ebf' },
};

let gpu; // undefined = not probed, null = unavailable, { f16 }
async function probeGPU() {
  if (gpu !== undefined) return gpu;
  gpu = null;
  try {
    const adapter = self.navigator.gpu && (await self.navigator.gpu.requestAdapter());
    if (adapter) gpu = { f16: adapter.features.has('shader-f16') };
  } catch {
    gpu = null;
  }
  return gpu;
}

const loaded = { asr: null, llm: null }; // { key, pipe, device, spec }
const stopper = new InterruptableStoppingCriteria();

function progressRelay(id) {
  const files = new Map();
  return (p) => {
    if (p.status === 'progress_total') {
      postMessage({ id, type: 'progress', loaded: p.loaded, total: p.total });
    } else if (p.status === 'progress' && p.file) {
      files.set(p.file, { loaded: p.loaded || 0, total: p.total || 0 });
      let l = 0;
      let t = 0;
      for (const f of files.values()) { l += f.loaded; t += f.total; }
      postMessage({ id, type: 'progress', loaded: l, total: t });
    }
  };
}

async function unload(what) {
  const cur = loaded[what];
  loaded[what] = null;
  if (cur) {
    try { await cur.pipe.dispose(); } catch { /* already gone */ }
  }
}

async function load(id, what, key, exclusive) {
  if (loaded[what]?.key === key) return { device: loaded[what].device, cached: true };
  await unload(what);
  if (exclusive) await unload(what === 'asr' ? 'llm' : 'asr');
  const g = await probeGPU();
  const progress_callback = progressRelay(id);
  if (what === 'asr') {
    const spec = ASR[key];
    if (!spec) throw new Error(`Unknown speech model "${key}"`);
    const attempts = g && !spec.cpuOnly
      ? [{ device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }, { device: 'wasm', dtype: 'q8' }]
      : [{ device: 'wasm', dtype: 'q8' }];
    let lastErr;
    for (const a of attempts) {
      try {
        const pipe = await pipeline('automatic-speech-recognition', spec.id, { ...a, revision: spec.revision, progress_callback });
        loaded.asr = { key, pipe, device: a.device, spec };
        return { device: a.device };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }
  const spec = LLM[key];
  if (!spec) throw new Error(`Unknown writing model "${key}"`);
  const a = g ? { device: 'webgpu', dtype: g.f16 ? 'q4f16' : 'q4' } : { device: 'wasm', dtype: 'q4' };
  const pipe = await pipeline('text-generation', spec.id, { ...a, revision: spec.revision, progress_callback });
  loaded.llm = { key, pipe, device: a.device, spec };
  return { device: a.device };
}

async function transcribe(samples, sampleRate) {
  if (!loaded.asr) throw new Error('Speech model is not loaded');
  const audio = resample(samples, sampleRate, 16000);
  const out = await loaded.asr.pipe(audio);
  return { text: (Array.isArray(out) ? out[0].text : out.text) || '' };
}

async function write(id, messages, maxTokens) {
  if (!loaded.llm) throw new Error('Writing model is not loaded');
  const { pipe, spec } = loaded.llm;
  const msgs = spec.noThink
    ? messages.map((m, i) => (i === messages.length - 1 ? { ...m, content: m.content + '\n/no_think' } : m))
    : messages;
  stopper.reset();
  const streamer = new TextStreamer(pipe.tokenizer, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function: (text) => postMessage({ id, type: 'token', text }),
  });
  const out = await pipe(msgs, { max_new_tokens: maxTokens, do_sample: false, streamer, stopping_criteria: stopper });
  const gen = out[0].generated_text;
  return { text: typeof gen === 'string' ? gen : gen.at(-1).content };
}

self.onmessage = async (e) => {
  const { id, op } = e.data;
  try {
    let result;
    if (op === 'info') {
      const g = await probeGPU();
      result = { webgpu: !!g, f16: !!g?.f16, isolated: !!self.crossOriginIsolated, threads: self.navigator.hardwareConcurrency || 1 };
    } else if (op === 'load') result = await load(id, e.data.what, e.data.model, e.data.exclusive);
    else if (op === 'unload') result = await unload(e.data.what);
    else if (op === 'transcribe') result = await transcribe(e.data.samples, e.data.sampleRate);
    else if (op === 'write') result = await write(id, e.data.messages, e.data.maxTokens);
    else if (op === 'abort') { stopper.interrupt(); result = true; }
    else throw new Error(`Unknown op ${op}`);
    postMessage({ id, type: 'done', result });
  } catch (err) {
    postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
