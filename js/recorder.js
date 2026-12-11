// Microphone capture. Audio is held in memory only until it is transcribed,
// and is never written to storage.

import { Segmenter } from './audio-util.js';

export class Recorder {
  constructor({ onSegment, onLevel }) {
    this.onSegment = onSegment;
    this.onLevel = onLevel;
    this.paused = false;
    this.elapsedSamples = 0;
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
    });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    await this.ctx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
    this.segmenter = new Segmenter({ sampleRate: this.ctx.sampleRate, onSegment: this.onSegment });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'capture');
    this.node.port.onmessage = (e) => {
      if (this.paused) return;
      this.elapsedSamples += e.data.length;
      this.onLevel?.(this.segmenter.push(e.data));
    };
    // The worklet only runs while it is part of a graph that reaches the output.
    this.mute = this.ctx.createGain();
    this.mute.gain.value = 0;
    this.source.connect(this.node).connect(this.mute).connect(this.ctx.destination);
    try { this.wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  }

  get seconds() {
    return this.ctx ? this.elapsedSamples / this.ctx.sampleRate : 0;
  }

  setPaused(p) {
    this.paused = p;
    if (p) this.segmenter?.flush();
  }

  async stop() {
    this.paused = true;
    this.segmenter?.flush();
    this.stream?.getTracks().forEach((t) => t.stop());
    try { this.node?.disconnect(); this.source?.disconnect(); } catch { /* already torn down */ }
    try { await this.ctx?.close(); } catch { /* already closed */ }
    try { await this.wake?.release(); } catch { /* optional */ }
    this.stream = this.ctx = this.node = this.source = this.wake = null;
  }
}

// Feeds a recorded file through the same path as the microphone. Used by tests.
export async function feedAudioFile(url, onSegment) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const buf = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
  const data = buf.getChannelData(0);
  const seg = new Segmenter({ sampleRate: buf.sampleRate, onSegment });
  for (let i = 0; i < data.length; i += 4096) seg.push(data.slice(i, i + 4096));
  seg.flush();
  await ctx.close();
  return buf.duration;
}
