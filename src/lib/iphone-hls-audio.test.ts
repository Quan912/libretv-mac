import { EventEmitter } from 'node:events';
import Hls from 'hls.js';
import { afterEach, expect, it, vi } from 'vitest';
import { iphoneAudioFor, watchIPhoneAudio } from './iphone-hls-audio';
import * as audio from './volume-boost';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(userAgent: string) {
  vi.stubGlobal('navigator', { userAgent });
  const events = new EventEmitter();
  const video = Object.assign(new EventTarget(), {
    currentTime: 1, muted: false, volume: 1, playbackRate: 1, paused: false, readyState: 4,
  }) as unknown as HTMLVideoElement;
  watchIPhoneAudio(events as unknown as Hls, video);
  return { events, video, player: iphoneAudioFor(video) };
}

it('桌面不接管 HLS 音轨', () => {
  const { player, events } = setup('Macintosh');
  expect(player).toBeUndefined();
  expect(events.listenerCount(Hls.Events.BUFFER_APPENDING)).toBe(0);
});

it('iPhone 在片段解码成功后调节独立音量，暂停、销毁后停止输出', async () => {
  vi.useFakeTimers();
  const { player, video, events } = setup('iPhone');
  const node = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), playbackRate: { value: 1 } };
  const gain = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
  const ctx = {
    state: 'running', currentTime: 1, destination: {}, createGain: () => gain,
    createBufferSource: () => node, decodeAudioData: vi.fn(async () => ({ duration: 4 })),
  };
  vi.spyOn(audio, 'getAudioContext').mockReturnValue(ctx as unknown as AudioContext);
  const signal = new AbortController().signal;
  expect(await player!.prepare(signal)).toBe(false);
  const frag = { elementaryStreams: { audio: { startPTS: 0, endPTS: 4 } } };
  for (const box of ['ftyp', 'moof']) {
    const data = Uint8Array.from([0, 0, 0, 8, ...Buffer.from(box)]);
    events.emit(Hls.Events.BUFFER_APPENDING, Hls.Events.BUFFER_APPENDING, { type: 'audio', data, frag });
  }
  expect(await player!.prepare(signal)).toBe(true);
  expect(video.muted).toBe(false);
  player!.setLevel(0.2, false, 1);
  await Promise.resolve();
  expect(node.start).toHaveBeenCalled();
  expect(video.muted).toBe(true);
  expect(gain.gain.value).toBe(0.2);
  player!.setLevel(0.8, false, 1);
  expect(gain.gain.value).toBe(0.8);
  Object.defineProperty(video, 'paused', { value: true });
  video.dispatchEvent(new Event('pause'));
  expect(node.stop).toHaveBeenCalled();
  events.emit(Hls.Events.DESTROYING);
  expect(iphoneAudioFor(video)).toBeUndefined();
  expect(video.muted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
