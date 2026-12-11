// Pure audio helpers shared by the page and the worker (no DOM needed).

// Windowed-sinc resampler. Good enough for speech going to 16 kHz.
export function resample(x, from, to) {
  if (from === to) return x;
  const ratio = from / to;
  const outLen = Math.floor(x.length / ratio);
  const out = new Float32Array(outLen);
  const scale = Math.min(1, to / from);
  const fc = scale * 0.92; // cutoff as a fraction of the input Nyquist
  const span = Math.ceil(12 / scale);
  for (let n = 0; n < outLen; n++) {
    const t = n * ratio;
    const i0 = Math.floor(t);
    let acc = 0;
    let wsum = 0;
    const lo = Math.max(0, i0 - span + 1);
    const hi = Math.min(x.length - 1, i0 + span);
    for (let k = lo; k <= hi; k++) {
      const d = t - k;
      const a = Math.PI * d * fc;
      const s = a === 0 ? 1 : Math.sin(a) / a;
      const h = s * (0.5 + 0.5 * Math.cos((Math.PI * d) / span));
      acc += x[k] * h;
      wsum += h;
    }
    out[n] = wsum ? acc / wsum : 0;
  }
  return out;
}

export function rms(chunk) {
  let s = 0;
  for (let i = 0; i < chunk.length; i++) s += chunk[i] * chunk[i];
  return Math.sqrt(s / (chunk.length || 1));
}

// Cuts a live audio stream into pieces the speech model can take (under 30 s),
// preferring to cut during a pause so words are not split.
export class Segmenter {
  constructor({ sampleRate, onSegment, minSec = 12, maxSec = 27, pauseSec = 0.3 }) {
    this.sr = sampleRate;
    this.onSegment = onSegment;
    this.min = minSec * sampleRate;
    this.max = maxSec * sampleRate;
    this.pause = pauseSec * sampleRate;
    this.chunks = [];
    this.len = 0;
    this.quiet = 0; // samples of trailing silence
    this.peak = 0; // loudest chunk in this segment
    this.loud = 0.02; // slow-moving estimate of speech loudness
  }

  push(chunk) {
    const level = rms(chunk);
    this.chunks.push(chunk);
    this.len += chunk.length;
    this.peak = Math.max(this.peak, level);
    this.loud = Math.max(level, this.loud * 0.999);
    const silent = level < Math.max(0.004, this.loud * 0.12);
    this.quiet = silent ? this.quiet + chunk.length : 0;
    if (this.len >= this.max || (this.len >= this.min && this.quiet >= this.pause)) this.cut();
    return level;
  }

  cut() {
    if (!this.len) return;
    const hadSpeech = this.peak >= 0.003;
    const out = new Float32Array(this.len);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    this.chunks = [];
    this.len = 0;
    this.quiet = 0;
    this.peak = 0;
    // A stretch with no speech is dropped: speech models invent words from silence.
    if (hadSpeech && out.length > this.sr * 0.4) this.onSegment(out, this.sr);
  }

  flush() {
    this.cut();
  }
}

// Phrases Whisper-family models emit for silence or noise.
const NOISE_TAGS = /\[[A-Za-z_ ]{2,24}\]|\((?:silence|music|inaudible|blank audio|no audio|applause|noise)\)/gi;
const HALLUCINATIONS = /^[\s.,!?]*(thank you( very much| for watching)?|thanks for watching|you|bye|okay)?[\s.,!?]*$/i;

export function cleanSegmentText(text) {
  const t = String(text || '').replace(NOISE_TAGS, ' ').replace(/\s+/g, ' ').trim();
  return HALLUCINATIONS.test(t) ? '' : t;
}
