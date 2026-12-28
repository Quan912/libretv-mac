'use client';

import Link from 'next/link';
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAuth } from './auth';
import { db } from '@/lib/db';
import { api } from '@/lib/client-api';
import { resolveFilmSource, useAppStore, type SavedFilm } from '@/lib/store';
import { buildWatchUrl } from '@/lib/utils';

type FilmInfo = Pick<SavedFilm, 'sourceKey' | 'vodId' | 'sourceUrl' | 'detail' | 'title' | 'total'>;

export function SaveFilmButton({ film, watching = false }: { film: FilmInfo; watching?: boolean }) {
  const id = JSON.stringify([film.sourceUrl ?? film.sourceKey, film.vodId]);
  const saved = useAppStore(s => s.savedFilms.find(f => f.id === id));
  const { total } = film;
  const savedAt = saved?.savedAt;
  useEffect(() => {
    if (watching && total > 0 && savedAt !== undefined) {
      useAppStore.getState().updateFilmCount(id, savedAt, total, true);
    }
  }, [watching, total, id, savedAt]);
  // 连载首集也可以追剧，影片种类由观看者选择。
  const save = (kind: SavedFilm['kind']) => {
    const now = Date.now();
    useAppStore.getState().saveFilm({ ...film, id, kind, checkedAt: now, seenTotal: total, savedAt: now });
  };
  if (saved) return <button className="btn-ghost min-h-9" aria-pressed="true"
    onClick={() => useAppStore.getState().removeFilm(id)}>{saved.kind === 'follow' ? '取消追剧' : '移出想看'}</button>;
  return <div className="flex gap-1.5">
    <button className="btn-ghost min-h-9" onClick={() => save('want')}>加入想看</button>
    <button className="btn-ghost min-h-9" onClick={() => save('follow')}>追剧</button>
  </div>;
}

const CHECK_INTERVAL = 15 * 60_000;

// 同一次刷新逐部查询，只写仍在追的条目；已取消或重新收藏的条目不会被旧请求改写。
async function refreshFollowed(signal: AbortSignal, force: boolean) {
  let failures = 0;
  for (const film of useAppStore.getState().savedFilms) {
    if (signal.aborted) break;
    if (film.kind !== 'follow' || (!force && Date.now() - film.checkedAt < CHECK_INTERVAL)) continue;
    const store = useAppStore.getState();
    const source = resolveFilmSource(store, film.sourceKey, film.sourceUrl, film.detail);
    if (!source) { failures++; continue; }
    try {
      const data = await api.detail(film.vodId, source, signal);
      if (signal.aborted) break;
      if (!data.episodes.length) { failures++; continue; }
      const latest = useAppStore.getState().savedFilms.find(f => f.id === film.id);
      if (latest?.checkedAt === film.checkedAt) {
        store.updateFilmCount(film.id, film.savedAt, data.episodes.length, false);
      }
    } catch {
      if (!signal.aborted) failures++;
    }
  }
  return failures;
}

const FollowUpdates = createContext({ busy: false, failures: 0, refresh: () => {} });

export function FilmUpdatesProvider({ children }: { children: ReactNode }) {
  const films = useAppStore(s => s.savedFilms);
  const { verified } = useAuth();
  const forceNext = useRef(false);
  const followed = films.filter(f => f.kind === 'follow');
  const query = useQuery({
    queryKey: ['followed-episodes', followed.map(f => [f.id, f.savedAt])],
    queryFn: ({ signal }) => {
      const force = forceNext.current;
      forceNext.current = false;
      return refreshFollowed(signal, force);
    },
    enabled: verified && followed.length > 0,
    staleTime: CHECK_INTERVAL,
    retry: false,
  });
  return <FollowUpdates.Provider value={{
    busy: query.isFetching, failures: query.data ?? 0, refresh: () => {
      if (!verified || query.isFetching) return;
      forceNext.current = true;
      void query.refetch();
    },
  }}>{children}</FollowUpdates.Provider>;
}

export function FilmShelf() {
  const films = useAppStore(s => s.savedFilms);
  const { verified } = useAuth();
  const history = useLiveQuery(() => db.history.toArray());
  const updates = useContext(FollowUpdates);
  if (!films.length) return null;

  return <section aria-label="我的片单" className="mb-8">
    <div className="mb-3 flex items-center justify-between">
      <h2 className="text-lg font-semibold">我的片单</h2>
      {films.some(f => f.kind === 'follow') && <button className="btn-ghost btn-sm" disabled={!verified || updates.busy}
        onClick={updates.refresh}>{updates.busy ? '正在检查…' : '检查更新'}</button>}
    </div>
    {!!updates.failures && <p role="status" className="mb-2 text-xs text-muted">{updates.failures} 部剧暂时无法检查，已保留上次的集数。</p>}
    <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {films.map(film => {
        const h = history?.find(row => row.vodId === film.vodId &&
          (row.sourceUrl && film.sourceUrl ? row.sourceUrl === film.sourceUrl : row.sourceKey === film.sourceKey));
        const index = Math.min(Math.max(0, film.total - 1), (h?.episodeIndex ?? 0) + (h?.completed ? 1 : 0));
        const href = buildWatchUrl({ ...film, index });
        return <li className="card flex items-center justify-between gap-2 p-3" key={film.id}>
          <Link href={href} className="min-w-0 flex-1 rounded hover:text-accent">
            <span className="block truncate text-sm font-semibold">{film.title}</span>
            <span className="mt-1 block text-xs text-muted">
              {film.kind === 'want' ? '想看' : `追剧 · 更新至 ${film.total} 集`}
              {h && ` · 看到第 ${h.episodeIndex + 1} 集`}
            </span>
            {film.total > film.seenTotal && <span className="text-xs text-accent">新增 {film.total - film.seenTotal} 集</span>}
            <span className="mt-2 block text-xs font-medium text-accent">{film.total > 1 ? `看第 ${index + 1} 集` : '播放'}</span>
          </Link>
          <button aria-label={`从片单移除《${film.title}》`} className="btn min-h-10 text-xs text-muted hover:bg-hover"
            onClick={() => useAppStore.getState().removeFilm(film.id)}>移除</button>
        </li>;
      })}
    </ul>
  </section>;
}
