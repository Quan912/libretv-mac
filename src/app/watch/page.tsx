'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import {
  endingTailSeconds,
  skipMarkKey,
  validateSegment,
  withEndingTail,
  type SkipSegment,
} from '@/lib/skip-marks';
import type { PlayerSkipApi } from '@/components/player-shell';
import { SaveFilmButton } from '@/components/film-library';
import { HandoffPanel } from '@/components/handoff-panel';
import { useToast } from '@/components/toast';
import { enqueueDownload } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { resolveFilmSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import {
  finishEpisode,
  progressKeyOf,
  saveProgress,
  upsertHistory,
  db,
} from '@/lib/db';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';

/**
 * 播放页（唯一入口，替代旧版 watch.html → player.html 跳转链）。
 * 状态全部由 URL 驱动：/watch?source=xx&id=..&index=..&title=..
 * 集数列表由服务端详情接口获取；进度与历史走 IndexedDB。
 */
export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { verified, checked, openLogin } = useAuth();
  const { toast } = useToast();

  const requestedKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;

  const [handoff, setHandoff] = useState<{ path: string; position: number } | null>(null);
  const [theater, setTheater] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [skipPanelOpen, setSkipPanelOpen] = useState(false);
  // 播放器对外暴露的精确时间读取接口（「记录当前」用），随播放器卸载置空
  const playerApiRef = useRef<PlayerSkipApi | null>(null);
  // 播放框：小屏「跳过标记」抽屉要按它的底边算剩余高度，避免压住画面
  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  const [sheetMaxHeight, setSheetMaxHeight] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!skipPanelOpen) return;
    const measure = () => {
      // 桌面端抽屉贴右侧、整屏高，不受播放器位置影响
      if (window.matchMedia('(min-width: 1024px)').matches) {
        setSheetMaxHeight(undefined);
        return;
      }
      const box = playerFrameRef.current?.getBoundingClientRect();
      if (!box) {
        setSheetMaxHeight(undefined);
        return;
      }
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const room = viewport - box.bottom - 12;
      // 不超过视口 60%；矮窗下最多压到 160px，再小就没法用了
      setSheetMaxHeight(Math.round(Math.max(160, Math.min(viewport * 0.6, room))));
    };
    measure();
    // 只在打开与尺寸变化时测：跟着滚动实时改高度会让抽屉边滚边长，很晃
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [skipPanelOpen]);

  const sharedUrl = searchParams.get('sourceUrl') || undefined;
  const source = resolveFilmSource(store, requestedKey, sharedUrl, searchParams.get('detail') || undefined);
  const sourceKey = source?.key ?? requestedKey;

  // 详情查询：无 id（纯直连链接分享）时跳过
  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const videoTitle = titleParam || detailQuery.data?.videoInfo?.title || '未知视频';

  // 当前播放地址：优先取剧集列表中的当前集，其次直连 URL 参数
  const currentUrl = useMemo(() => {
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [episodes, indexParam, directUrl]);

  const currentIndex = useMemo(() => {
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [episodes, indexParam]);

  // 跳过片段按剧名记忆：换集不变，换源到同名资源也能命中。
  // 标题缺失（直连链接）时退回 source:vodId，至少保证本源本片可用。
  const skipMarkFallback = `${sourceKey}:${vodId || currentUrl}`;
  const markKey = useMemo(
    () => skipMarkKey(videoTitle, skipMarkFallback),
    [videoTitle, skipMarkFallback]
  );
  const skipMark = store.skipMarks[markKey];
  const markedCount = skipMark?.segments.length ?? 0;

  // 中段两步态的起点：页面层持有，面板按钮与 Shift+S/E 共用同一份状态
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  // 换集清空中段两步态：起点属于上一集，不能和新集的位置拼成区间
  useEffect(() => setPendingStart(null), [sourceKey, vodId, currentIndex]);

  const goEpisode = useCallback(
    (index: number) => {
      if (index < 0 || index >= episodes.length || index === currentIndex) return;
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('source', sourceKey);
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl, currentIndex, sourceKey]
  );

  // 进度恢复优先级：URL position 参数 > IndexedDB 记录
  const getRestorePosition = useCallback(async () => {
    const urlPos = Number.parseInt(searchParams.get('position') ?? '', 10);
    if (Number.isFinite(urlPos) && urlPos >= 0) return urlPos;
    if (!vodId && !directUrl) return 0;
    const id = vodId || directUrl;
    const entry = await db.progress.get(progressKeyOf(sourceKey, id, currentIndex));
    if (entry) return entry.position;
    const history = await db.history.get(`${sourceKey}_${id}`);
    return history?.episodeIndex === currentIndex && !history.completed ? history.playbackPosition : 0;
  }, [searchParams, sourceKey, vodId, directUrl, currentIndex]);

  // 写入观看历史（进入页面即记录，进度后续增量更新）
  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl) return;
    void upsertHistory({
      sourceKey,
      sourceUrl: source?.url,
      vodId: vodId || currentUrl,
      title: videoTitle,
      pic: detailQuery.data?.videoInfo?.cover,
      episodeIndex: currentIndex,
      totalEpisodes: episodes.length,
      playbackPosition: 0,
      duration: 0,
      timestamp: Date.now(),
    }).catch(() => {});

  }, [verified, sourceKey, source?.url, vodId, currentIndex, videoTitle, currentUrl, episodes.length, detailQuery.data?.videoInfo?.cover]);

  // 播放中与暂停时的进度落盘逻辑一致，共用同一回调
  const handleProgress = useCallback(
    (position: number, duration: number) => {
      if (sourceKey && (vodId || currentUrl)) {
        void saveProgress(sourceKey, vodId || currentUrl, currentIndex, position, duration).catch(() => {});
      }
    },
    [sourceKey, vodId, currentIndex, currentUrl]
  );

  // 自动连播的 800ms 延迟切集要在卸载时取消，避免离开页面后跳转
  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, [sourceKey, vodId, currentIndex, store.autoplayNext]);

  const handleEnded = useCallback(() => {
    if (vodId || currentUrl) void finishEpisode(sourceKey, vodId || currentUrl, currentIndex).catch(() => {});
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      autoNextTimer.current = setTimeout(() => goEpisode(currentIndex + 1), 800);
    }
  }, [store.autoplayNext, currentIndex, episodes.length, goEpisode, sourceKey, vodId, currentUrl]);

  // 快捷键（Shift+I/O/S/E）记录片段：校验后写入
  const handleRecordSegment = useCallback(
    (raw: SkipSegment) => {
      const duration = playerApiRef.current?.getDuration() ?? 0;
      const existing = useAppStore.getState().skipMarks[markKey]?.segments ?? [];
      // 与面板同一套规则：片尾写入前先换算成「距结尾多长」，跨集才能各自倒算起点
      const segment = withEndingTail(raw, duration);
      const error = validateSegment(segment, duration, existing);
      if (error) {
        toast(error, 'error');
        return;
      }
      useAppStore.getState().setSkipMark(markKey, [...existing, segment]);
      const label =
        segment.type === 'opening' ? '片头结束' : segment.type === 'ending' ? '片尾开始' : '中段片段';
      const tail = endingTailSeconds(segment);
      // 中段命中时的表现取决于全局「自动跳过片段」，记完就说清楚，避免"标了却没反应"
      const hint =
        segment.type === 'middle'
          ? useAppStore.getState().autoSkipSegments
            ? '，命中时将自动跳过'
            : '，命中时显示跳过按钮'
          : segment.type === 'ending' && tail !== null
            ? `，最后 ${formatTime(tail)} 会被跳过（各集按本集时长倒算起点）`
            : '';
      toast(`已记录${label}${hint}`, 'success');
    },
    [markKey, toast]
  );

  // Alt+←/→ 集数切换快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]') || (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))) return;
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault();
        goEpisode(currentIndex - 1);
      } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
        e.preventDefault();
        goEpisode(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode]);

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        {checked ? <button className="btn-primary" onClick={openLogin}>验证后继续观看</button> : <p className="text-faint text-sm">等待访问验证…</p>}
      </div>
    );
  }

  if (!source) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">点播源不存在</h1>
          <p className="text-sm text-muted mb-4">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。请在设置中重新添加后重试。
          </p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="watch-page min-h-screen">
      <header className="border-b border-line bg-surface/80">
        <nav className="watch-width flex h-14 items-center gap-3" aria-label="播放页导航">
          <BackButton />
          <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight" aria-label="LibreTV 首页">
            <Image src="/icons/icon-96.png" width="28" height="28" alt="" />
            LibreTV
          </Link>
          <span aria-hidden className="h-4 w-px bg-line" />
          <span className="text-sm text-muted">点播</span>
        </nav>
      </header>

      <main className="watch-width py-4 sm:py-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="break-words text-xl font-semibold tracking-tight sm:text-2xl">{videoTitle}</h1>
            <p className="mt-1 flex items-center gap-2 text-xs text-muted">
              <Icon name="link" className="size-3.5" />{source.name}
              {episodes.length > 1 && <span>· 第 {currentIndex + 1} 集</span>}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {vodId && episodes.length > 0 && <SaveFilmButton watching film={{
              sourceKey, vodId, sourceUrl: source.url, detail: source.detail, title: videoTitle, total: episodes.length,
            }} />}
            <button
              className="btn-ghost min-h-9"
              disabled={!currentUrl}
              onClick={() => {
                if (!currentUrl) return;
                enqueueDownload({
                  url: currentUrl,
                  // 多集才带集数后缀；单集影片（含电影）文件名就是纯标题
                  title: `${videoTitle}${episodes.length > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                  format: 'MP4',
                });
                // 「已加入下载队列」由 DownloadManager 在真正入队后提示：
                // 这里先提示的话，用户随后取消保存位置会出现「已加入→已取消」的矛盾
              }}
            >
              <Icon name="download" className="size-4" />
              下载本集
            </button>
            <button className="btn-ghost min-h-9" onClick={() => setSwitchOpen(true)}>
              <Icon name="refresh" className="size-4" />切换资源
            </button>
          </div>
        </div>
        <div className={cn('watch-layout', theater && 'watch-theater')}>
          <div className="min-w-0">
            <div ref={playerFrameRef} className="watch-frame aspect-video bg-black">
              {currentUrl ? (
                <PlayerShell
                  url={currentUrl}
                  title={videoTitle}
                  adFilter={store.adFilter}
                  onRequestSwitchSource={() => setSwitchOpen(true)}
                  skipMark={skipMark}
                  autoSkipSegments={store.autoSkipSegments}
                  volumeBoost={store.volumeBoost}
                  miniProgressBar={store.miniProgressBar}
                  pendingStart={pendingStart}
                  onPendingStart={setPendingStart}
                  onPlayerApi={(api) => { playerApiRef.current = api; }}
                  onRecordSegment={handleRecordSegment}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined}
                  nextEpisodeKey={currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined}
                  getRestorePosition={getRestorePosition}
                  onTimeUpdate={handleProgress}
                  onPause={handleProgress}
                  onEnded={handleEnded}
                  hasPrevEpisode={currentIndex > 0}
                  hasNextEpisode={episodes.length > 0 && currentIndex < episodes.length - 1}
                  onPrevEpisode={() => goEpisode(currentIndex - 1)}
                  onNextEpisode={() => goEpisode(currentIndex + 1)}
                  onQuality={(height) => {
                    // 播放实测是最权威的画质来源，回写后搜索列表里该「源 + 影片」直接显示
                    if (!sourceKey || !vodId) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailQuery.isLoading ? (
                    <Spinner size="lg" />
                  ) : (
                    <p className="text-faint text-sm">
                      {detailQuery.isError ? '视频加载失败，请尝试其他资源' : '无可用播放地址'}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="watch-tools flex flex-wrap items-center gap-2 border border-line bg-surface p-2 sm:p-3">
              {episodes.length > 1 && <>
                <button className="btn-ghost min-h-10" disabled={currentIndex === 0} onClick={() => goEpisode(currentIndex - 1)}>上一集</button>
                <button className="btn-primary min-h-10" disabled={currentIndex === episodes.length - 1} onClick={() => goEpisode(currentIndex + 1)}>下一集</button>
              </>}
              <button
                className={cn('btn-ghost min-h-10', skipPanelOpen && 'bg-chip text-content')}
                aria-expanded={skipPanelOpen}
                aria-haspopup="dialog"
                onClick={() => setSkipPanelOpen((v) => !v)}
                title={
                  markedCount > 0
                    ? `本剧已标记 ${markedCount} 段${skipMark?.enabled === false ? '（本剧跳过已关闭）' : ''}`
                    : '标记片头 / 中段 / 片尾，供本剧各集自动跳过'
                }
              >
                跳过标记{markedCount > 0 ? ` (${markedCount})` : ''}
                {markedCount > 0 && skipMark?.enabled === false && (
                  <span className="ml-1 inline-block size-1.5 rounded-full bg-faint" aria-label="本剧跳过已关闭" />
                )}
              </button>
              <button className="btn-ghost min-h-10" disabled={!currentUrl} onClick={() => {
                const position = Math.floor(playerApiRef.current?.getCurrentTime() ?? 0);
                setHandoff({ position, path: buildWatchUrl({ sourceKey, vodId, index: currentIndex, title: videoTitle,
                  sourceUrl: source.url, detail: source.detail, episodeUrl: vodId && episodes.length ? undefined : currentUrl, position }) });
              }}>扫码接着看</button>
              <button className="btn-ghost ml-auto hidden min-h-10 lg:inline-flex" aria-pressed={theater} onClick={() => setTheater(v => !v)}>
                <Icon name="theater" className="size-4" />{theater ? '退出剧场' : '剧场模式'}
              </button>
            </div>

            <details className="mt-3 rounded-lg text-xs text-muted">
              <summary className="w-fit cursor-pointer py-2">播放操作</summary>
              <div className="flex flex-wrap gap-x-5 gap-y-2 py-2 leading-relaxed">
                <span>空格 / K 播放或暂停</span><span>← / → 跳转 5 秒</span><span>J / L 跳转 10 秒</span>
                <span>↑ / ↓ 调节音量</span><span>M 静音</span><span>F 全屏</span>
                {episodes.length > 1 && <span>Alt + ← / → 切集</span>}
                <span>触屏长按画面以 3 倍速播放，松手恢复</span>
              </div>
            </details>
            <SkipMarkPanel
              open={skipPanelOpen}
              onClose={() => setSkipPanelOpen(false)}
              markKey={markKey}
              pendingStart={pendingStart}
              onPendingStart={setPendingStart}
              mobileMaxHeight={sheetMaxHeight}
              getPlayerClock={() => {
                const api = playerApiRef.current;
                if (!api) return null;
                return {
                  currentTime: api.getCurrentTime(),
                  duration: api.getDuration(),
                  seek: (s) => api.seek(s),
                  pause: () => api.pause(),
                  isPaused: () => api.isPaused(),
                };
              }}
            />
          </div>

          <aside className="watch-sidebar h-fit rounded-xl border border-line bg-surface">
            <EpisodeList key={`${sourceKey}:${vodId}`} count={episodes.length} current={currentIndex}
              loading={detailQuery.isLoading} failed={detailQuery.isError} onSelect={goEpisode} />
            {episodes.length > 1 && (
              <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-line px-4 py-3 text-sm">
                自动连播
                <input type="checkbox" role="switch" className="watch-switch" checked={store.autoplayNext}
                  onChange={e => store.updateSettings({ autoplayNext: e.target.checked })} />
              </label>
            )}
          </aside>
        </div>
      </main>

      {handoff && <HandoffPanel {...handoff} onClose={() => setHandoff(null)} />}
      {switchOpen && (
        <SwitchSourceModal
          currentTitle={videoTitle}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          onClose={() => setSwitchOpen(false)}
        />
      )}
    </div>
  );
}

const EPISODES_PER_GROUP = 40;

function EpisodeList({ count, current, loading, failed, onSelect }: {
  count: number; current: number; loading: boolean; failed: boolean; onSelect: (index: number) => void;
}) {
  const [reversed, setReversed] = useState(false);
  const [group, setGroup] = useState(Math.floor(current / EPISODES_PER_GROUP));
  useEffect(() => setGroup(Math.floor(current / EPISODES_PER_GROUP)), [current]);
  const groups = Math.ceil(count / EPISODES_PER_GROUP);
  const start = Math.max(0, Math.min(group, groups - 1)) * EPISODES_PER_GROUP;
  const indices = Array.from({ length: Math.min(EPISODES_PER_GROUP, count - start) }, (_, i) => start + i);
  if (reversed) indices.reverse();

  return (
    <section className="p-4" aria-label="选集">
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 className="flex items-baseline gap-2 font-semibold">选集{count > 0 && <small className="text-xs font-normal text-muted">共 {count} 集</small>}</h2>
        {count > 1 && <button className="btn min-h-9 text-muted hover:bg-hover" aria-label={reversed ? '切换为正序' : '切换为倒序'}
          onClick={() => setReversed(v => !v)}>
          <Icon name="arrowDown" className={cn('size-4', reversed && 'rotate-180')} />{reversed ? '倒序' : '正序'}
        </button>}
      </div>
      {groups > 1 && (
        <select aria-label="选择集数范围" className="input mb-3 w-full" value={start / EPISODES_PER_GROUP} onChange={e => setGroup(Number(e.target.value))}>
          {Array.from({ length: groups }, (_, i) => reversed ? groups - 1 - i : i).map(i =>
            <option key={i} value={i}>第 {i * EPISODES_PER_GROUP + 1}–{Math.min(count, (i + 1) * EPISODES_PER_GROUP)} 集</option>)}
        </select>
      )}
      {count ? <div className="watch-episodes grid gap-2">
        {indices.map(i => (
          <button key={i} className={cn('btn-ghost min-h-11 tabular-nums', i === current && 'episode-active font-bold')}
            aria-current={i === current ? 'true' : undefined} aria-label={`第 ${i + 1} 集`} onClick={() => onSelect(i)}>
            {i === current && <span aria-hidden className="text-[9px]">▶</span>}{i + 1}
          </button>
        ))}
      </div> : loading ? <LoadingState /> : <EmptyState variant="plain" title={failed ? '获取剧集失败' : '暂无剧集信息'} />}
    </section>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}
