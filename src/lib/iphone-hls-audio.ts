import Hls from 'hls.js';
import { getAudioContext, VOLUME_BOOST_GAIN } from './volume-boost';

// iPhone 可由系统直接播放视频声音。取 hls.js 已拆出的音轨，经独立增益输出，
// 避免系统直通声音与网页混音。视频仍负责主时钟、缓冲、拖动和倍速。
const controllers = new WeakMap<HTMLVideoElement, IPhoneAudio>();
export const iphoneAudioFor = (video: HTMLVideoElement) => controllers.get(video);
export const isIPhone = () => /iPhone|iPod/.test(navigator.userAgent);

type Segment = { start: number; end: number; init: Uint8Array; bytes: Uint8Array; decoded?: Promise<AudioBuffer> };

export function watchIPhoneAudio(hls: Hls, video: HTMLVideoElement) {
  if (!isIPhone()) return;
  const player = new IPhoneAudio(video);
  controllers.set(video, player);
  let init: Uint8Array | undefined;
  hls.on(Hls.Events.BUFFER_APPENDING, (_, { type, data, frag, part }) => {
    if (type !== 'audio') return;
    const box = String.fromCharCode(...data.subarray(4, 8));
    if (box === 'ftyp' || box === 'moov') { init = data; return; }
    const timing = (part ?? frag).elementaryStreams.audio;
    if (init && timing && timing.endPTS > timing.startPTS) {
      player.remember({ start: timing.startPTS, end: timing.endPTS, bytes: data, init });
    }
  });
  hls.on(Hls.Events.DESTROYING, () => {
    player.dispose();
    if (controllers.get(video) === player) controllers.delete(video);
  });
}

class IPhoneAudio {
  private segments: Segment[] = [];
  private ctx: AudioContext | null = null;
  private gain?: GainNode;
  private nodes = new Map<Segment, AudioBufferSourceNode>();
  private timer?: ReturnType<typeof setInterval>;
  private anchor = 0;
  private epoch = 0;
  private stalled = false;
  private disposed = false;
  private bytes = 0;
  private missingSince = 0;
  private session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  private previousSessionType?: string;
  active = false;
  muted = false;
  level = 1;
  onFallback?: () => void;

  constructor(private video: HTMLVideoElement) {}

  remember(s: Segment) {
    // 同一个时间段在换码率或切换音轨后可能重新加载。
    const i = this.segments.findIndex(old => Math.abs(old.start - s.start) < 0.005);
    if (i >= 0) {
      this.bytes -= this.segments[i].bytes.length;
      this.segments.splice(i, 1);
      if (this.active) this.reset();
    }
    this.segments.push(s);
    this.segments.sort((a, b) => a.start - b.start);
    this.bytes += s.bytes.length;
    while (this.bytes > 12 * 1024 * 1024 || this.segments.length > 320) {
      // 优先释放播放点之前的片段，再丢最远的预取片段。
      const old = this.segments[0].end < this.video.currentTime ? this.segments.shift()! : this.segments.pop()!;
      this.bytes -= old.bytes.length;
    }
  }

  private at(time: number) {
    return this.segments.find(s => s.start <= time + 0.025 && s.end > time);
  }

  private decode(s: Segment) {
    if (!s.decoded) {
      const file = new Uint8Array(s.init.length + s.bytes.length);
      file.set(s.init);
      file.set(s.bytes, s.init.length);
      s.decoded = this.ctx!.decodeAudioData(file.buffer).then(buffer => {
        if (Math.abs(buffer.duration - (s.end - s.start)) > 0.15) {
          throw new Error('音轨片段时长与视频不匹配');
        }
        return buffer;
      });
    }
    return s.decoded;
  }

  async prepare(signal: AbortSignal) {
    const segment = this.at(this.video.currentTime);
    if (!segment) return false;
    this.ctx = getAudioContext();
    if (!this.ctx) return false;
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (signal.aborted || this.ctx.state !== 'running') return false;
    await this.decode(segment);
    return !signal.aborted && !this.disposed && !!this.at(this.video.currentTime);
  }

  setLevel(value: number, muted: boolean, boost: number) {
    if (!this.ctx || this.disposed) return;
    this.level = value;
    this.muted = muted;
    if (!this.active) {
      if (this.session) {
        try {
          this.previousSessionType = this.session.type;
          this.session.type = 'playback';
        } catch { /* 旧版 Safari 使用默认会话 */ }
      }
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
      this.active = true;
      this.stalled = this.video.readyState < 3;
      for (const event of this.events) this.video.addEventListener(event, this.onEvent);
      this.timer = setInterval(this.tick, 120);
      this.video.muted = true;
    }
    this.gain!.gain.value = muted ? 0 : value * boost;
    this.tick();
  }

  setBoost(enabled: boolean) {
    if (this.active && this.gain) this.gain.gain.value = this.muted ? 0 : this.level * (enabled ? VOLUME_BOOST_GAIN : 1);
  }

  private events = ['pause', 'playing', 'waiting', 'seeking', 'seeked', 'ratechange', 'ended', 'volumechange'];
  private onEvent = (e: Event) => {
    if (e.type === 'volumechange') {
      // 原生全屏或系统界面主动取消静音时，交还声音以免双重播放。
      if (!this.video.muted) this.fallback(true);
      return;
    }
    if (e.type === 'waiting') this.stalled = true;
    if (e.type === 'playing') this.stalled = false;
    this.reset();
    this.tick();
  };

  private reset() {
    this.epoch++;
    for (const node of this.nodes.values()) { node.stop(); node.disconnect(); }
    this.nodes.clear();
  }

  private tick = () => {
    const { video, ctx } = this;
    if (!this.active || !ctx || video.paused || video.seeking || video.ended || this.stalled) return;
    if (ctx.state !== 'running') { this.fallback(); return; }
    const time = video.currentTime;
    const current = this.at(time);
    if (!current) {
      // 刚跳到未缓冲位置时，给新音轨一小段到达时间。
      if (!this.missingSince) this.missingSince = performance.now();
      if (performance.now() - this.missingSince > 750) this.fallback();
      return;
    }
    this.missingSince = 0;
    const anchor = ctx.currentTime - time / video.playbackRate;
    if (this.nodes.size && Math.abs(anchor - this.anchor) > 0.14) this.reset();
    if (!this.nodes.size) this.anchor = anchor;
    for (const s of this.segments) {
      if (s.end <= time - 1 || s.start > time + 8) s.decoded = undefined;
      if (s.end <= time || s.start > time + 1 || this.nodes.has(s)) continue;
      const epoch = this.epoch;
      void this.decode(s).then(buffer => {
        if (!this.active || epoch !== this.epoch || this.nodes.has(s)) return;
        const now = ctx.currentTime;
        const start = this.anchor + s.start / video.playbackRate;
        // 各解码器对 AAC 首尾填充的裁剪略有差异，按视频片段时长调度，避免边界空隙。
        const rate = video.playbackRate * buffer.duration / (s.end - s.start);
        const offset = Math.max(0, (now - start) * rate);
        const remaining = buffer.duration - offset;
        if (remaining <= 0) return;
        const node = ctx.createBufferSource();
        node.buffer = buffer;
        node.playbackRate.value = rate;
        node.connect(this.gain!);
        this.nodes.set(s, node);
        node.onended = () => { if (this.nodes.get(s) === node) this.nodes.delete(s); node.disconnect(); };
        node.start(Math.max(now, start), offset, remaining);
      }).catch(() => { if (this.active && this.epoch === epoch) this.fallback(); });
    }
  };

  private fallback(nativeUnmute = false) {
    if (!this.active) return;
    // 低音量状态下解码失败时，避免突然切回系统满音量。
    if (!nativeUnmute && this.level < 1) this.muted = true;
    this.stop();
    this.onFallback?.();
  }

  private stop() {
    if (!this.active) return;
    this.active = false;
    clearInterval(this.timer);
    for (const event of this.events) this.video.removeEventListener(event, this.onEvent);
    this.reset();
    this.gain?.disconnect();
    if (this.session?.type === 'playback' && this.previousSessionType) {
      try { this.session.type = this.previousSessionType; } catch { /* 会话已释放 */ }
    }
    this.video.muted = this.muted || this.level === 0;
    for (const s of this.segments) s.decoded = undefined;
  }

  dispose() {
    this.disposed = true;
    this.stop();
    this.segments = [];
    this.onFallback?.();
    this.onFallback = undefined;
  }
}
