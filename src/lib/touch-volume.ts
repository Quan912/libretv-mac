import type Artplayer from 'artplayer';
import { iphoneAudioFor, isIPhone } from './iphone-hls-audio';
import { prepareTouchAudio, VOLUME_BOOST_GAIN, type VolumeBoostHandle } from './volume-boost';

/** 触屏用点击面板替代桌面端的悬停滑杆；注册在播放器内以支持网页全屏。 */
export function installVolumeControls(
  art: Artplayer,
  getAudio: () => VolumeBoostHandle | null,
  boostEnabled: () => boolean,
) {
  // 桌面原生滑杆仅在鼠标移动时解除静音，单击也应应用新音量。
  art.proxy(art.template.$player, 'mousedown', event => {
    const e = event as MouseEvent;
    if (e.button === 0 && e.target instanceof Element && e.target.closest('.art-volume-slider') && art.volume > 0) {
      art.muted = false;
    }
  });
  art.controls.add({
    name: 'touch-volume',
    position: 'left',
    index: 20,
    html: `<button type="button" class="tv-volume-toggle" aria-label="调节音量" aria-expanded="false">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M3 9h4l5-4v14l-5-4H3z"/><path class="sound-wave" d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>
      </svg></button>
      <div class="tv-volume-panel" hidden>
        <button type="button" class="tv-mute">静音</button>
        <input type="range" min="0" max="100" step="1" aria-label="播放音量">
        <output></output>
        <span class="tv-system-volume" hidden>请用设备音量键调节</span>
      </div>`,
    mounted(el) {
      const toggle = el.querySelector<HTMLButtonElement>('.tv-volume-toggle')!;
      const panel = el.querySelector<HTMLElement>('.tv-volume-panel')!;
      const mute = el.querySelector<HTMLButtonElement>('.tv-mute')!;
      const range = el.querySelector('input')!;
      const value = el.querySelector('output')!;
      const systemHint = el.querySelector<HTMLElement>('.tv-system-volume')!;
      let gainLevel: number | undefined;
      let audio: VolumeBoostHandle | null = null;
      let software: ReturnType<typeof iphoneAudioFor>;
      let probe: AbortController | undefined;
      let nativeVolume: boolean | undefined;
      let lastAudible = art.volume || 0.8;

      const sync = () => {
        const adjustable = nativeVolume || !!audio || !!software;
        range.hidden = value.hidden = !adjustable;
        systemHint.hidden = !!adjustable;
        const level = software ? software.level : audio ? (gainLevel ?? 1) : art.volume;
        const muted = software?.active ? software.muted : art.muted;
        if (level > 0) lastAudible = level;
        const silent = muted || level === 0;
        range.value = String(Math.round((muted ? 0 : level) * 100));
        value.value = range.value + '%';
        mute.textContent = silent ? '恢复' : '静音';
        toggle.classList.toggle('is-muted', silent);
      };
      const checkAudio = async () => {
        probe?.abort();
        if (nativeVolume || audio || software || panel.hidden) return;
        probe = new AbortController();
        const { signal } = probe;
        try {
          const track = iphoneAudioFor(art.video);
          if (track && await track.prepare(signal).catch(() => false) && !signal.aborted) {
            software = track;
            track.onFallback = () => {
              if (software === track) {
                software = undefined;
                sync();
              }
            };
            sync();
            return;
          }
          if (signal.aborted || art.video.paused || art.video.muted) return;
          const src = art.video.currentSrc || art.video.src;
          // 原生 HLS 可能绕过 Web Audio。允许 MSE 及明确的渐进媒体文件尝试取样。
          if (!/^(blob:|data:)|\.(mp4|m4v|webm|mp3|aac|ogg)(?:$|[?#])/i.test(src)) return;
          if (!await prepareTouchAudio(art.video) || signal.aborted) return;
          const handle = getAudio();
          if (handle && await handle.hasAudioSignal(signal) && !signal.aborted) {
            audio = handle;
            sync();
          }
        } catch { /* 系统音量键提示保持可见 */ }
      };
      const setLevel = (level: number) => {
        if (software) {
          software.setLevel(level, level === 0, boostEnabled() ? VOLUME_BOOST_GAIN : 1);
          sync();
          return;
        }
        if (audio) {
          audio.setOutputLevel(level, boostEnabled());
          gainLevel = level;
        } else if (nativeVolume) {
          try { art.volume = level; } catch { /* 检查实际读数 */ }
          if (Math.abs(art.volume - level) > 0.005) {
            nativeVolume = false;
            sync();
            void checkAudio();
            return;
          }
        } else return;
        art.muted = level === 0;
        sync();
      };
      const show = (open: boolean) => {
        panel.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        probe?.abort();
        if (!open) return;
        if (nativeVolume === undefined) {
          // 用独立元素检查写入能力，避免打开面板时改变正在播放的音量。
          const sample = document.createElement('video');
          try { sample.volume = 0.5; } catch { /* 受系统控制 */ }
          nativeVolume = !isIPhone() && sample.volume === 0.5;
        }
        sync();
        void checkAudio();
      };
      art.proxy(toggle, 'click', () => show(panel.hidden));
      art.proxy(range, 'input', () => setLevel(Number(range.value) / 100));
      art.proxy(mute, 'click', () => {
        if (software?.active) {
          if (software.level === 0) setLevel(lastAudible);
          else software.setLevel(software.level, !software.muted, boostEnabled() ? VOLUME_BOOST_GAIN : 1);
          sync();
          return;
        }
        if ((audio ? gainLevel ?? 1 : art.volume) === 0) setLevel(lastAudible);
        else art.muted = !art.muted;
        if (!art.muted) void checkAudio();
        sync();
      });
      art.proxy(document, 'pointerdown', e => {
        if (!panel.hidden && e.target instanceof Node && !el.contains(e.target)) show(false);
      }, true);
      art.proxy(el, 'keydown', e => {
        if ((e as KeyboardEvent).key === 'Escape' && !panel.hidden) {
          e.stopPropagation();
          show(false);
          toggle.focus();
        }
      });
      art.on('control', visible => { if (!visible) show(false); });
      art.on('video:volumechange', sync);
      art.on('video:emptied', () => { probe?.abort(); audio = null; software = undefined; sync(); });
      art.on('video:playing', () => { if (!panel.hidden) void checkAudio(); });
      art.on('destroy', () => probe?.abort());
      sync();
    },
  });
}
