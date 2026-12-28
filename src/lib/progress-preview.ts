'use client';

import Hls from 'hls.js';

import { formatTime } from './utils';

/**
 * 进度条预览气泡：显示目标时间 + 该时间点画面。
 *
 * 统一取帧方式：另起一路隐藏解码器取单帧。
 * - 触屏：拖动只预览，**松手才跳转**；拖动期间暂停主视频，把带宽留给预览。
 * - 桌面：悬停/拖动进度条预览，跳转交给 ArtPlayer 原生逻辑。
 *
 * 提速策略（不预读全片：聚合源没有雪碧图，全片预读等于再下一遍整片）：
 * 1. 解码器一集之内常驻，第一次预热后不再冷启动；
 * 2. 正片起播后后台预热解码器，并按播放头前后窗口就近补帧；
 * 3. 触屏 4 秒一桶、就近借帧跨度加大，seek 次数减半；
 * 4. 触屏强制最低码率档，分片更小、单次 seek 更快；
 * 5. 分桶缓存 + seek 合并（同时只一个在飞，新目标覆盖旧的）+ seekable 门控与落点校验。
 */

interface ProgressPreviewOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  art: any;
  /** ArtPlayer 挂载的容器元素 */
  container: HTMLElement;
  /** 取当前实际媒体地址（代理回退后可能是 /api/proxy?url=…） */
  getMediaUrl: () => string;
  /** 是否接管鼠标悬停预览（桌面端传 true，触屏传 false） */
  enableMouse?: boolean;
}

export interface ProgressPreviewHandle {
  dispose: () => void;
}

/** 桌面分桶粒度（秒） */
const DESKTOP_BUCKET_SEC = 2;
/** 触屏放宽到 4 秒一桶：seek 次数减半，拖动更跟手 */
const TOUCH_BUCKET_SEC = 4;
/** 桌面就近借帧跨度（桶数） */
const DESKTOP_NEAREST_MAX = 1;
/** 触屏就近借帧跨度加大，远处用相邻帧顶着 */
const TOUCH_NEAREST_MAX = 2;
/** 缓存上限（张）：超出后按插入顺序淘汰，避免内存无界增长 */
const CACHE_LIMIT = 48;
/** 松手/移出后气泡延迟消失（毫秒） */
const HIDE_DELAY_MS = 300;
/** 松手后等最终帧上屏的最长时间（毫秒） */
const FINAL_FRAME_TIMEOUT = 1200;
/** 后台预取窗口：播放头向前 / 向后各覆盖多少秒 */
const PREFETCH_BEFORE_SEC = 30;
const PREFETCH_AFTER_SEC = 60;

export function attachProgressPreview({
  art,
  container,
  getMediaUrl,
  enableMouse = false,
}: ProgressPreviewOptions): ProgressPreviewHandle {
  // 气泡挂在播放器根节点内：根元素是 position:relative，原生全屏时气泡跟着全屏元素一起显示
  const host = (art?.template?.$player as HTMLElement | undefined) ?? container;
  host.classList.add('lp-preview-on');

  const bubble = document.createElement('div');
  bubble.className = 'progress-preview';
  const canvas = document.createElement('canvas');
  canvas.className = 'progress-preview-canvas';
  canvas.width = 176;
  canvas.height = 99;
  const timeLabel = document.createElement('span');
  timeLabel.className = 'progress-preview-time';
  timeLabel.textContent = '00:00';
  bubble.append(canvas, timeLabel);
  host.appendChild(bubble);

  const ctx = canvas.getContext('2d');
  /** 帧缓存：分桶的桶起点秒数 → 已画好的小图 */
  const frameCache = new Map<number, HTMLCanvasElement>();

  // 桶粒度 / 就近借帧跨度按设备分流：触屏更粗，减少 seek 次数
  const BUCKET_SEC = enableMouse ? DESKTOP_BUCKET_SEC : TOUCH_BUCKET_SEC;
  const NEAREST_MAX_BUCKETS = enableMouse ? DESKTOP_NEAREST_MAX : TOUCH_NEAREST_MAX;

  let dragging = false;
  let hovering = false;
  let mouseDragging = false;
  /** 拖动前主视频是否在播放，用于松手后恢复 */
  let wasPlayingBeforeDrag = false;
  /** 进度条位置：按在进度条上时锁存，避免手指滑出后左右抖动 */
  let barRect: DOMRect | null = null;
  let hostRect: DOMRect | null = null;
  let targetTime = 0;
  /** 松手后等待最终帧上屏的目标桶，null 表示不等待 */
  let hideWhenReady: number | null = null;

  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  // —— 隐藏解码器 ——
  let decoder: HTMLVideoElement | null = null;
  let decoderHls: Hls | null = null;
  let decoderUrl = '';
  let decoderReady = false;
  let decoderSeeking = false;
  let pendingBucket: number | null = null;
  let requestedBucket = 0;
  let seekRetried = false;

  // —— 后台就近预取：起播后按播放头窗口顺序补帧，不预读全片 ——
  let prefetchStarted = false;
  let prefetchQueue: number[] = [];

  const progressEl = (): HTMLElement | undefined => art?.template?.$progress as HTMLElement | undefined;
  const bucketOf = (time: number): number => Math.floor(Math.max(time, 0) / BUCKET_SEC) * BUCKET_SEC;
  const mainVideo = (): HTMLVideoElement | undefined => art?.video as HTMLVideoElement | undefined;

  function setCanvasReady(ready: boolean) {
    if (ready) canvas.dataset.ready = '1';
    else delete canvas.dataset.ready;
  }

  function cacheCurrentFrame(bucket: number) {
    // 同一个桶反复覆盖同一张画布：拖动时每帧都会进来，不能每次都新建 canvas
    let target = frameCache.get(bucket);
    if (!target) {
      target = document.createElement('canvas');
      target.width = canvas.width;
      target.height = canvas.height;
      frameCache.set(bucket, target);
      if (frameCache.size > CACHE_LIMIT) {
        const oldest = frameCache.keys().next();
        if (!oldest.done) frameCache.delete(oldest.value);
      }
    }
    const targetCtx = target.getContext('2d');
    if (targetCtx) targetCtx.drawImage(canvas, 0, 0);
  }

  /** 把一帧画进气泡（等比 contain、黑底填充）并缓存 */
  function paintFrame(video: HTMLVideoElement, bucket: number): boolean {
    if (!ctx) return false;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return false;
    const cw = canvas.width;
    const ch = canvas.height;
    const scale = Math.min(cw / vw, ch / vh);
    const w = vw * scale;
    const h = vh * scale;
    try {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(video, (cw - w) / 2, (ch - h) / 2, w, h);
      setCanvasReady(true);
    } catch {
      // 画布被跨域污染等：降级为只显示时间
      setCanvasReady(false);
      return false;
    }
    cacheCurrentFrame(bucket);
    // 松手后等到最终位置的帧上屏再收气泡，避免"最后看到的图"和实际位置对不上
    if (hideWhenReady != null && bucket === hideWhenReady) finishHide();
    return true;
  }

  /**
   * 立刻显示该分桶的画面：命中缓存直接贴图，未命中就借最近的缓存帧，
   * 保证拖动过程中气泡不会空着。
   */
  function paintCached(bucket: number): boolean {
    if (!ctx) return false;
    const exact = frameCache.get(bucket);
    if (exact) {
      ctx.drawImage(exact, 0, 0);
      setCanvasReady(true);
      return true;
    }
    for (let step = 1; step <= NEAREST_MAX_BUCKETS; step += 1) {
      const before = frameCache.get(bucket - step * BUCKET_SEC);
      const after = frameCache.get(bucket + step * BUCKET_SEC);
      const pick = before ?? after;
      if (pick) {
        ctx.drawImage(pick, 0, 0);
        setCanvasReady(true);
        return true;
      }
    }
    return false;
  }

  // ————————————————— 隐藏解码器 —————————————————

  function destroyDecoder() {
    if (decoderHls) {
      try { decoderHls.destroy(); } catch { /* 忽略 */ }
      decoderHls = null;
    }
    if (decoder) {
      decoder.removeEventListener('seeked', onDecoderSeeked);
      decoder.removeEventListener('progress', onDecoderProgress);
      try { decoder.removeAttribute('src'); decoder.load(); } catch { /* 忽略 */ }
      decoder.remove();
      decoder = null;
    }
    decoderUrl = '';
    decoderReady = false;
    decoderSeeking = false;
    pendingBucket = null;
    seekRetried = false;
  }

  function seekableReady(video: HTMLVideoElement): boolean {
    try {
      return video.seekable.length > 0 && video.seekable.end(0) > 0;
    } catch {
      return false;
    }
  }

  function ensureDecoder(): HTMLVideoElement | null {
    const url = getMediaUrl();
    if (!url) return null;
    if (decoder && decoderUrl === url) return decoder;
    destroyDecoder();

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    video.setAttribute('aria-hidden', 'true');
    // 隐藏但保持解码：display:none 的部分浏览器不解码，用 2px 尺寸藏到视口外
    video.style.cssText =
      'position:absolute;width:2px;height:2px;left:-9999px;top:0;opacity:0;pointer-events:none';
    host.appendChild(video);
    decoder = video;
    decoderUrl = url;
    decoderReady = false;
    decoderSeeking = false;

    const hls = new Hls({
      debug: false,
      enableWorker: true,
      // 只要一帧，缓冲越短越省内存和带宽
      backBufferLength: 0,
      maxBufferLength: 4,
      startLevel: -1,
    });
    decoderHls = hls;
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      const levels = hls.levels ?? [];
      if (levels.length > 0) {
        let best = 0;
        if (enableMouse) {
          // 桌面：优先选不高于 720p 的最高档，没有则退最低档。
          let bestHeight = -1;
          for (let i = 0; i < levels.length; i += 1) {
            const height = levels[i]?.height ?? 0;
            if (height > 0 && height <= 720 && height > bestHeight) {
              best = i;
              bestHeight = height;
            }
          }
          if (bestHeight < 0) {
            best = 0;
            for (let i = 1; i < levels.length; i += 1) {
              if ((levels[i]?.bitrate ?? 0) < (levels[best]?.bitrate ?? 0)) best = i;
            }
          }
        } else {
          // 触屏：强制最低码率档，分片最小、单次 seek 最快，避免手机上拉几 MB 才出帧
          best = 0;
          for (let i = 1; i < levels.length; i += 1) {
            if ((levels[i]?.bitrate ?? 0) < (levels[best]?.bitrate ?? 0)) best = i;
          }
        }
        hls.currentLevel = best;
        hls.autoLevelCapping = best;
      }
      decoderReady = true;
      const next = pendingBucket;
      pendingBucket = null;
      if (next != null) requestThumb(next);
      else pumpPrefetch();
    });
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      // 取帧失败（源不可用/跨域）：降级为只显示时间，不影响播放
      if (data.fatal) {
        pendingBucket = null;
        destroyDecoder();
      }
    });
    video.addEventListener('seeked', onDecoderSeeked);
    video.addEventListener('progress', onDecoderProgress);
    hls.loadSource(url);
    hls.attachMedia(video);
    return video;
  }

  /** 缓冲一到位就补做被推迟的取帧：MediaSource 没有 seekable 之前设置 currentTime 会被夹到 0 */
  function onDecoderProgress() {
    if (!decoder || !decoderReady || decoderSeeking || pendingBucket == null) return;
    const next = pendingBucket;
    pendingBucket = null;
    requestThumb(next);
  }

  function onDecoderSeeked() {
    decoderSeeking = false;
    const video = decoder;
    if (!video) return;
    // 校验落点：HLS seek 精度受关键帧/分片影响，误差过大就重试一次
    if (Math.abs(video.currentTime - requestedBucket) > 2 && !seekRetried) {
      seekRetried = true;
      decoderSeeking = true;
      try {
        video.currentTime = requestedBucket;
      } catch {
        decoderSeeking = false;
      }
      return;
    }
    seekRetried = false;
    paintFrame(video, requestedBucket);
    const next = pendingBucket;
    pendingBucket = null;
    if (next != null) requestThumb(next);
    else pumpPrefetch();
  }

  /** seek 合并：同时只允许一个 seek 在飞，新目标覆盖旧目标（latest wins） */
  function requestThumb(bucket: number) {
    const video = ensureDecoder();
    if (!video) return;
    if (!decoderReady) {
      pendingBucket = bucket;
      return;
    }
    if (decoderSeeking) {
      pendingBucket = bucket;
      return;
    }
    if (!seekableReady(video)) {
      pendingBucket = bucket;
      return;
    }
    if (Math.abs(video.currentTime - bucket) < 0.6) {
      paintFrame(video, bucket);
      return;
    }
    decoderSeeking = true;
    requestedBucket = bucket;
    seekRetried = false;
    try {
      video.currentTime = bucket;
    } catch {
      decoderSeeking = false;
    }
  }

  // ————————————————— 后台就近预取 —————————————————

  /** 按当前播放头重建窗口内未缓存的桶，离播放头近的优先 */
  function rebuildPrefetchQueue() {
    if (!prefetchStarted) return;
    const main = mainVideo();
    const now = main?.currentTime ?? 0;
    const duration = Number(art.duration) || 0;
    if (duration <= 0) return;
    const lo = Math.max(0, now - PREFETCH_BEFORE_SEC);
    const hi = Math.min(duration, now + PREFETCH_AFTER_SEC);
    const buckets: number[] = [];
    for (let t = lo; t <= hi; t += BUCKET_SEC) {
      const b = bucketOf(t);
      if (!frameCache.has(b)) buckets.push(b);
    }
    buckets.sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
    prefetchQueue = buckets;
  }

  /** 解码器空闲且正片在播时，从队列取下一个未缓存桶补帧；交互期间不抢解码器 */
  function pumpPrefetch() {
    if (dragging || hovering || mouseDragging) return;
    const main = mainVideo();
    if (!main || main.paused) return;
    if (!decoderReady || decoderSeeking) return;
    if (prefetchQueue.length === 0) rebuildPrefetchQueue();
    let bucket = prefetchQueue.shift();
    while (bucket != null && frameCache.has(bucket)) {
      bucket = prefetchQueue.shift();
    }
    if (bucket == null) return;
    requestThumb(bucket);
  }

  // ————————————————— 气泡定位与显隐 —————————————————

  function positionBubble(clientX: number) {
    if (!hostRect || !barRect) return;
    const bubbleW = bubble.offsetWidth || 140;
    const centerX = Math.min(
      Math.max(clientX - hostRect.left, bubbleW / 2 + 4),
      Math.max(hostRect.width - bubbleW / 2 - 4, bubbleW / 2 + 4),
    );
    const top = Math.max(barRect.top - hostRect.top - bubble.offsetHeight - 10, 4);
    bubble.style.left = `${centerX}px`;
    bubble.style.top = `${top}px`;
  }

  function showBubble() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    bubble.style.display = 'flex';
  }

  function finishHide() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    hideWhenReady = null;
    bubble.style.display = 'none';
    // 解码器保留常驻：下一次拖动不再冷启动；只在组件卸载 / 换集时销毁
  }

  function hideBubbleSoon() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!dragging && !hovering) {
        hideWhenReady = null;
        bubble.style.display = 'none';
      }
    }, HIDE_DELAY_MS);
  }

  function timeFromX(clientX: number): number {
    if (!barRect) return 0;
    const duration = Number(art.duration) || 0;
    if (duration <= 0) return 0;
    const ratio = Math.min(Math.max((clientX - barRect.left) / (barRect.width || 1), 0), 1);
    return ratio * duration;
  }

  function updateAt(clientX: number) {
    const time = timeFromX(clientX);
    if (time <= 0) return;
    targetTime = time;
    timeLabel.textContent = formatTime(time);
    positionBubble(clientX);
    const bucket = bucketOf(time);
    // 先贴缓存（拖动过的区间瞬时出图），精确帧由解码器回填。
    // 取帧不再做防抖：requestThumb 内部已合并 seek，只会有一个在飞、新的覆盖旧的。
    paintCached(bucket);
    requestThumb(bucket);
  }

  // ————————————————— 触屏：只预览，松手才跳转 —————————————————

  function onTouchStart(event: TouchEvent) {
    if (art.isLock) return;
    if (event.touches.length !== 1) return;
    const target = event.target as HTMLElement | null;
    const progress = progressEl();
    if (!progress || !target || !progress.contains(target)) return;

    // 抢在 ArtPlayer 自己的触摸跳转之前接管（capture 阶段阻止继续下发）
    event.preventDefault();
    event.stopPropagation();

    dragging = true;
    hideWhenReady = null;
    barRect = progress.getBoundingClientRect();
    hostRect = host.getBoundingClientRect();
    // 拖动期间暂停主视频：主视频不跳也不占带宽，预览取帧才能快
    wasPlayingBeforeDrag = !(mainVideo()?.paused ?? true);
    if (wasPlayingBeforeDrag) {
      try { mainVideo()?.pause(); } catch { /* 忽略 */ }
    }
    showBubble();
    ensureDecoder();
    updateAt(event.touches[0].clientX);
  }

  function onTouchMove(event: TouchEvent) {
    if (!dragging) return;
    if (event.touches.length !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    updateAt(event.touches[0].clientX);
  }

  function onTouchEnd() {
    if (!dragging) return;
    dragging = false;
    // 松手执行唯一一次跳转
    if (targetTime > 0) {
      try { art.currentTime = targetTime; } catch { /* 忽略 */ }
    }
    if (wasPlayingBeforeDrag) {
      wasPlayingBeforeDrag = false;
      try {
        const playing = mainVideo()?.play();
        if (playing && typeof playing.catch === 'function') playing.catch(() => {});
      } catch { /* 忽略 */ }
    }
    // 等最终位置的帧上屏再收气泡；超时兜底
    hideWhenReady = targetTime > 0 ? bucketOf(targetTime) : null;
    if (hideWhenReady != null) requestThumb(hideWhenReady);
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(finishHide, FINAL_FRAME_TIMEOUT);
  }

  // ————————————————— 桌面悬停 —————————————————

  function onMouseMove(event: MouseEvent) {
    if (!enableMouse || dragging || mouseDragging) return;
    const progress = progressEl();
    // 音量浮层会横跨时间轴，坐标重叠时以浏览器实际命中的控件为准。
    if (!art.controls.show || event.buttons !== 0 || !progress ||
        !(event.target instanceof Node) || !progress.contains(event.target)) {
      hovering = false;
      finishHide();
      return;
    }
    hovering = true;
    barRect = progress.getBoundingClientRect();
    hostRect = host.getBoundingClientRect();
    showBubble();
    ensureDecoder();
    updateAt(event.clientX);
  }

  function onMouseLeave() {
    if (!enableMouse || mouseDragging) return;
    hovering = false;
    finishHide();
  }

  // 桌面拖动：按下后鼠标会滑出进度条，靠 document 上的移动事件维持气泡
  function onMouseDown(event: MouseEvent) {
    if (!enableMouse || event.button !== 0) return;
    const progress = progressEl();
    const target = event.target as HTMLElement | null;
    if (!progress || !target || !progress.contains(target)) return;
    mouseDragging = true;
    hovering = true;
    barRect = progress.getBoundingClientRect();
    hostRect = host.getBoundingClientRect();
    showBubble();
    ensureDecoder();
    updateAt(event.clientX);
  }

  function onDocMouseMove(event: MouseEvent) {
    if (!enableMouse || !mouseDragging) return;
    updateAt(event.clientX);
  }

  function onDocMouseUp() {
    if (!enableMouse || !mouseDragging) return;
    mouseDragging = false;
    hovering = false;
    hideBubbleSoon();
  }

  // —— 正片起播后：后台预热解码器，并按播放头窗口就近补帧 ——
  const mainEl = mainVideo();
  const onMainPlaying = () => {
    prefetchStarted = true;
    ensureDecoder();
    rebuildPrefetchQueue();
    pumpPrefetch();
  };
  const onMainTimeUpdate = () => {
    if (!dragging && !hovering && !mouseDragging) rebuildPrefetchQueue();
  };
  mainEl?.addEventListener('playing', onMainPlaying);
  mainEl?.addEventListener('timeupdate', onMainTimeUpdate);

  host.addEventListener('touchstart', onTouchStart, { capture: true, passive: false });
  host.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  host.addEventListener('touchend', onTouchEnd, true);
  host.addEventListener('touchcancel', onTouchEnd, true);
  if (enableMouse) {
    host.addEventListener('mousemove', onMouseMove);
    host.addEventListener('mouseleave', onMouseLeave);
    host.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mousemove', onDocMouseMove);
    document.addEventListener('mouseup', onDocMouseUp);
  }

  return {
    dispose() {
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = null;
      mainEl?.removeEventListener('playing', onMainPlaying);
      mainEl?.removeEventListener('timeupdate', onMainTimeUpdate);
      host.removeEventListener('touchstart', onTouchStart, true);
      host.removeEventListener('touchmove', onTouchMove, true);
      host.removeEventListener('touchend', onTouchEnd, true);
      host.removeEventListener('touchcancel', onTouchEnd, true);
      if (enableMouse) {
        host.removeEventListener('mousemove', onMouseMove);
        host.removeEventListener('mouseleave', onMouseLeave);
        host.removeEventListener('mousedown', onMouseDown);
        document.removeEventListener('mousemove', onDocMouseMove);
        document.removeEventListener('mouseup', onDocMouseUp);
      }
      host.classList.remove('lp-preview-on');
      destroyDecoder();
      frameCache.clear();
      bubble.remove();
    },
  };
}
