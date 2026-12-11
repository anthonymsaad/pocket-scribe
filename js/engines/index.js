// The app talks to one small interface for speech and note writing:
//
//   info()                              -> { kind, webgpu, ... }
//   load('asr' | 'llm', model, onProgress, exclusive)
//   unload('asr' | 'llm')
//   transcribe(Float32Array, sampleRate) -> { text }
//   write(messages, { maxTokens, onToken }) -> { text }
//   abort()
//
// WebEngine runs open models in the browser. NativeEngine hands the same calls
// to an Xcode shell (Apple's on-device speech and language model) when the page
// is loaded inside one, so the screens do not change when the app goes native.

// Ordered heaviest to lightest: after an out-of-memory crash the app steps down one.
export const ASR_MODELS = [
  { key: 'small', name: 'Most accurate', detail: 'Whisper small, about 590 MB, computers only' },
  { key: 'base', name: 'Standard', detail: 'Whisper base, about 210 MB' },
  { key: 'lite', name: 'Lite', detail: 'Whisper base compressed, about 80 MB, slower' },
];

export const LLM_MODELS = [
  { key: 'gemma1b', name: 'AI writer', detail: 'Gemma 3 1B, about 780 MB, computers only' },
  { key: 'outline', name: 'Outline', detail: 'no AI model: sorts by your spoken headings, adds nothing' },
];

class WebEngine {
  constructor() {
    this.kind = 'web';
    this.seq = 0;
    this.pending = new Map();
    this.worker = new Worker(new URL('./web-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      if (e.data.type === 'progress') p.onProgress?.(e.data);
      else if (e.data.type === 'token') p.onToken?.(e.data.text);
      else {
        this.pending.delete(e.data.id);
        if (e.data.type === 'done') p.resolve(e.data.result);
        else p.reject(new Error(e.data.message));
      }
    };
    this.worker.onerror = (e) => {
      this.dead = new Error(e.message || 'The on-device engine failed to start. Reload the app.');
      for (const p of this.pending.values()) p.reject(this.dead);
      this.pending.clear();
    };
  }

  call(op, payload = {}, hooks = {}, transfer = []) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      this.pending.set(id, { resolve, reject, ...hooks });
      this.worker.postMessage({ id, op, ...payload }, transfer);
    });
  }

  async info() { return { kind: this.kind, ...(await this.call('info')) }; }
  load(what, model, onProgress, exclusive = false) { return this.call('load', { what, model, exclusive }, { onProgress }); }
  unload(what) { return this.call('unload', { what }); }
  transcribe(samples, sampleRate) { return this.call('transcribe', { samples, sampleRate }, {}, [samples.buffer]); }
  write(messages, { maxTokens = 1024, onToken } = {}) { return this.call('write', { messages, maxTokens }, { onToken }); }
  abort() { return this.call('abort'); }
}

// Bridge to a native iOS shell. The shell registers a WKScriptMessageHandler
// named "pocketScribe" and answers through window.__pocketScribeNative.
// Not exercised until that shell exists.
class NativeEngine {
  constructor() {
    this.kind = 'native';
    this.seq = 0;
    this.pending = new Map();
    window.__pocketScribeNative = {
      progress: (id, data) => this.pending.get(id)?.onProgress?.(data),
      token: (id, text) => this.pending.get(id)?.onToken?.(text),
      resolve: (id, result) => { this.pending.get(id)?.resolve(result); this.pending.delete(id); },
      reject: (id, message) => { this.pending.get(id)?.reject(new Error(message)); this.pending.delete(id); },
    };
  }

  call(op, payload = {}, hooks = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ...hooks });
      window.webkit.messageHandlers.pocketScribe.postMessage({ id, op, ...payload });
    });
  }

  async info() { return { kind: this.kind, ...(await this.call('info')) }; }
  load(what, model, onProgress) { return this.call('load', { what, model }, { onProgress }); }
  unload(what) { return this.call('unload', { what }); }
  transcribe(samples, sampleRate) { return this.call('transcribe', { samples: Array.from(samples), sampleRate }); }
  write(messages, { maxTokens = 1024, onToken } = {}) { return this.call('write', { messages, maxTokens }, { onToken }); }
  abort() { return this.call('abort'); }
}

export function createEngine() {
  return window.webkit?.messageHandlers?.pocketScribe ? new NativeEngine() : new WebEngine();
}
