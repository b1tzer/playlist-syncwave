import { useCallback, useEffect, useRef, useState } from 'react';
import type { PlatformPlaylist, PlatformSong } from '@core/models/platform';
import { VISIBLE_REFRESH_CHECK_MS } from '@core/cachePolicy';
import { createRendererLogger } from '../logging/rendererLogger';
import type { TranslationKey, TranslateParams } from '../i18n/translations';
import { notifyError } from '../utils/notifyError';

/** i18n 翻译函数（与 useI18n 返回的 t 同型） */
export type TranslateFn = (key: TranslationKey, params?: TranslateParams) => string;

const log = createRendererLogger('renderer.playlist-data');

/** 歌单列表滚动分页大小 */
const PLAYLIST_PAGE_SIZE = 200;
/** 歌曲列表滚动分页大小 */
const SONG_PAGE_SIZE = 200;
/** 拉取超过该时长未完成：待显示区域提示网络延迟（loading 结束自动复位） */
const SLOW_FETCH_THRESHOLD_MS = 3_000;

export interface UsePlaylistDataArgs {
  /** 当前平台 id（'local' 时不拉取平台数据） */
  platform: string;
  loggedIn: boolean;
  /** 视图可见性（KeepAlive）：隐藏时暂停轮询与可见性刷新 */
  visible: boolean;
  /** 当前打开的歌单 id：歌曲后台刷新事件按此过滤 */
  activePlaylistId: string | null;
  t: TranslateFn;
  /** 数据刷新后剔除已不存在的选择（多选状态在组件持有） */
  onSelectionPrune?: (validIds: Set<string>) => void;
  /** 歌单列表加载完成后自动打开目标歌单（组件据此设置 activeId 等交互状态） */
  onAutoOpen?: (playlistId: string) => void;
}

/**
 * 平台歌单/歌曲数据加载层（原内联在 PlaylistSection 的 24 个 useState 的一部分）：
 * 分页拉取、缓存兜底、后台重新验证订阅、可见性驱动刷新、行级高亮与管理操作后的
 * 就地数据修补。组件只保留交互状态与渲染。
 */
export function usePlaylistData(args: UsePlaylistDataArgs) {
  const { platform, loggedIn, visible, activePlaylistId, t } = args;

  const [playlists, setPlaylists] = useState<PlatformPlaylist[]>([]);
  const [playlistTotal, setPlaylistTotal] = useState(0);
  const [songs, setSongs] = useState<PlatformSong[]>([]);
  const [songTotal, setSongTotal] = useState(0);
  /** 当前歌曲列表镜像：addSongLocally 去重判断用（避免 updater 嵌套 setState） */
  const songsRef = useRef<PlatformSong[]>([]);
  useEffect(() => {
    songsRef.current = songs;
  }, [songs]);
  const [loading, setLoading] = useState(false);
  /** 拉取超过阈值仍未完成：待显示区域提示网络延迟（转圈动效常驻） */
  const [slowLoading, setSlowLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  /** 后台重新验证后有变化的歌单行 id（行级高亮动画，结束后移除） */
  const [listFlashIds, setListFlashIds] = useState<Set<string>>(new Set());
  /** 后台重新验证后有变化的歌曲行 id（行级高亮动画，结束后移除） */
  const [songFlashIds, setSongFlashIds] = useState<Set<string>>(new Set());

  /** 当前歌单列表所属平台：防止切换平台瞬间用旧列表误打开 */
  const [playlistsPlatform, setPlaylistsPlatform] = useState('');
  /** 当前歌单列表是否有数据：有缓存兜底时静默刷新，仅首次无数据时显示整区 loading */
  const playlistsRef = useRef<PlatformPlaylist[]>([]);
  useEffect(() => {
    playlistsRef.current = playlists;
  }, [playlists]);
  /** 当前歌曲数据所属歌单：同歌单重开有缓存兜底，跨歌单切换才显示整区 loading */
  const songsPlaylistIdRef = useRef<string | null>(null);
  /** activePlaylistId 镜像：可见性刷新回调里读取当前歌单，避免闭包 stale */
  const activeIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeIdRef.current = activePlaylistId;
  }, [activePlaylistId]);
  /** 各平台上次打开的歌单 id：切回平台时恢复上次选择 */
  const lastOpenedRef = useRef<Record<string, string>>({});
  /** 已执行自动打开的「平台 → 歌单 id」：防止列表分页/刷新时重复触发 */
  const autoOpenedRef = useRef<Record<string, string>>({});

  // 滚动分页加载防重入（歌单/歌曲共用）
  const loadingMoreRef = useRef(false);

  const clearListFlash = (id: string) => {
    setListFlashIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };
  const clearSongFlash = (id: string) => {
    setSongFlashIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const pruneSelection = (items: Array<{ id: string }>) => {
    if (!args.onSelectionPrune) return;
    args.onSelectionPrune(new Set(items.map((p) => p.id)));
  };

  const fetchPlaylists = useCallback(
    async (force = false, silent = false) => {
      if (!loggedIn) return;
      // 有缓存兜底时静默返回（不显示整区 loading），后台重新验证经事件推送行级更新
      if (playlistsRef.current.length === 0) setLoading(true);
      try {
        const res = await window.electronAPI.platforms.userPlaylistsPage(
          platform,
          0,
          PLAYLIST_PAGE_SIZE,
          force,
          silent,
        );
        log.info('playlist.list.fetch', '拉取歌单列表第一页', {
          platform,
          count: res.items.length,
          total: res.total,
          fromCache: res.fromCache,
          stale: res.stale === true,
          force,
        });
        setPlaylists(res.items);
        setPlaylistTotal(res.total);
        setPlaylistsPlatform(platform);
        // 刷新后剔除已不存在的选择
        pruneSelection(res.items);
      } catch (e) {
        log.error('playlist.list.fetch-failed', '拉取歌单列表失败', e, { platform });
        notifyError(e, t('playlist.fetchFailed'));
      } finally {
        setLoading(false);
      }
    },
    [platform, loggedIn, t],
  );

  // 歌单列表后台重新验证完成：整份数据替换 + 变化行行级高亮（不整区 loading、不动其他行）
  useEffect(() => {
    // preload 与渲染层版本不同步时（如 dev 下 preload 未重载）可选调用降级，避免白屏
    const off = window.electronAPI.platforms.onPlaylistsRefreshed?.((e) => {
      if (e.platform !== platform) return;
      // unchanged：主进程已刷新时间参数，无需动作；failed：保留缓存兜底，静默
      if (e.status !== 'updated' || !e.data) return;
      log.info('playlist.list.refreshed', '歌单列表后台重新验证完成', {
        platform: e.platform,
        changed: e.changedIds?.length ?? 0,
        added: e.addedIds?.length ?? 0,
        removed: e.removedIds?.length ?? 0,
      });
      setPlaylists(e.data);
      setPlaylistTotal(e.data.length);
      const flash = new Set([...(e.changedIds ?? []), ...(e.addedIds ?? [])]);
      if (flash.size > 0) setListFlashIds(flash);
      pruneSelection(e.data);
    });
    return off ?? (() => {});
    // 依赖仅 platform：onSelectionPrune 经 ref 语义由调用方保证稳定，避免每次渲染重订阅
  }, [platform]);

  // 歌单歌曲后台重新验证完成：仅当前打开歌单生效，整份替换 + 变化行行级高亮
  useEffect(() => {
    const off = window.electronAPI.platforms.onSongsRefreshed?.((e) => {
      if (e.platform !== platform || e.playlistId !== activePlaylistId) return;
      if (e.status !== 'updated' || !e.data) return;
      log.info('playlist.songs.refreshed', '歌单歌曲后台重新验证完成', {
        platform: e.platform,
        playlistId: e.playlistId,
        changed: e.changedIds?.length ?? 0,
        added: e.addedIds?.length ?? 0,
        removed: e.removedIds?.length ?? 0,
      });
      setSongs(e.data);
      setSongTotal(e.data.length);
      const flash = new Set([...(e.changedIds ?? []), ...(e.addedIds ?? [])]);
      if (flash.size > 0) setSongFlashIds(flash);
    });
    return off ?? (() => {});
  }, [platform, activePlaylistId]);

  /** 拉取歌单歌曲第一页（打开歌单时 force+silent：静默强制重新验证一次，先缓存兜底） */
  const fetchSongs = useCallback(
    async (id: string, force = false, silent = false) => {
      // 记录该平台最后打开的歌单，切回时恢复
      lastOpenedRef.current[platform] = id;
      // 跨歌单切换才显示整区 loading；同歌单重开有缓存兜底，静默返回后经事件行级更新
      if (songsPlaylistIdRef.current !== id) setLoading(true);
      try {
        const res = await window.electronAPI.platforms.playlistSongsPage(
          platform,
          id,
          0,
          SONG_PAGE_SIZE,
          force,
          silent,
        );
        log.info('playlist.songs.fetch', '拉取歌单歌曲第一页', {
          platform,
          playlistId: id,
          count: res.items.length,
          total: res.total,
          fromCache: res.fromCache,
          stale: res.stale === true,
        });
        songsPlaylistIdRef.current = id;
        setSongs(res.items);
        setSongTotal(res.total);
      } catch (e) {
        log.error('playlist.songs.fetch-failed', '拉取歌曲失败', e, {
          platform,
          playlistId: id,
        });
        notifyError(e, t('playlist.fetchSongsFailed'));
      } finally {
        setLoading(false);
      }
    },
    [platform, t],
  );

  // --- 可见性驱动刷新：只在用户看得到的时候更新，显示与更新两条线 ---
  // 进入歌单页（挂载）、窗口重新聚焦、切回前台 → 静默强制重新验证一次（令牌桶约束）；
  // 打开期间每 VISIBLE_REFRESH_CHECK_MS 检查一次缓存是否过期（过期才请求接口）。
  const refreshVisible = useCallback(() => {
    if (!loggedIn) return;
    log.debug('playlist.visible-refresh', '可见性驱动刷新', { platform });
    void fetchPlaylists(true, true);
    const playlistId = activeIdRef.current;
    if (playlistId) {
      void window.electronAPI.platforms.playlistSongsPage(
        platform,
        playlistId,
        0,
        SONG_PAGE_SIZE,
        true,
        true,
      );
    }
  }, [loggedIn, platform, fetchPlaylists]);

  const visibleRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!loggedIn || !visible) return;
    // 挂载/切回页面/聚焦等连续触发 300ms 去抖合并为一次刷新
    const schedule = () => {
      if (visibleRefreshTimerRef.current) clearTimeout(visibleRefreshTimerRef.current);
      visibleRefreshTimerRef.current = setTimeout(() => {
        visibleRefreshTimerRef.current = null;
        refreshVisible();
      }, 300);
    };
    schedule();
    // 打开期间定期检查：非强制，主进程按 TTL 判断（过期才请求接口，走令牌桶）
    const interval = setInterval(() => {
      void fetchPlaylists(false, true);
      const playlistId = activeIdRef.current;
      if (playlistId) {
        void window.electronAPI.platforms.playlistSongsPage(
          platform,
          playlistId,
          0,
          SONG_PAGE_SIZE,
          false,
          true,
        );
      }
    }, VISIBLE_REFRESH_CHECK_MS);
    const onFocus = () => schedule();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (visibleRefreshTimerRef.current) clearTimeout(visibleRefreshTimerRef.current);
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loggedIn, visible, refreshVisible, fetchPlaylists, platform]);

  // 拉取超过阈值仍未完成：待显示区域提示网络延迟并保持转圈动效，让用户明白还在获取中
  useEffect(() => {
    if (!loading) {
      setSlowLoading(false);
      return;
    }
    const timer = setTimeout(() => setSlowLoading(true), SLOW_FETCH_THRESHOLD_MS);
    return () => clearTimeout(timer);
  }, [loading]);

  // 平台切换时清空旧数据并重新拉取
  useEffect(() => {
    setPlaylists([]);
    setPlaylistTotal(0);
    setSongs([]);
    setSongTotal(0);
    setListFlashIds(new Set());
    setSongFlashIds(new Set());
    songsPlaylistIdRef.current = null;
    autoOpenedRef.current = {};
    void fetchPlaylists();
  }, [fetchPlaylists]);

  // 歌单列表加载完成后自动打开详情：该平台首次访问打开第一个，曾打开过则恢复上次选择
  useEffect(() => {
    if (loading || playlists.length === 0) return;
    if (playlistsPlatform !== platform) return;
    const remembered = lastOpenedRef.current[platform];
    const targetId =
      remembered && playlists.some((p) => p.id === remembered) ? remembered : playlists[0].id;
    if (autoOpenedRef.current[platform] === targetId) return;
    autoOpenedRef.current[platform] = targetId;
    args.onAutoOpen?.(targetId);
  }, [loading, playlists, platform, playlistsPlatform]);

  /** 手动强制刷新：主进程等待真实请求完成才返回，期间按钮置灰 */
  const handleRefresh = async () => {
    if (refreshing) return;
    log.info('playlist.list.refresh', '手动强制刷新歌单列表', { platform });
    setRefreshing(true);
    await fetchPlaylists(true);
    setRefreshing(false);
  };

  /** 滚动到底部时加载下一页歌单 */
  const loadMorePlaylists = async () => {
    if (!loggedIn || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    try {
      const res = await window.electronAPI.platforms.userPlaylistsPage(
        platform,
        playlists.length,
        PLAYLIST_PAGE_SIZE,
      );
      setPlaylists((prev) => {
        const known = new Set(prev.map((p) => p.id));
        return [...prev, ...res.items.filter((p) => !known.has(p.id))];
      });
      setPlaylistTotal(res.total);
      log.debug('playlist.list.load-more', '加载更多歌单', {
        platform,
        loaded: playlists.length + res.items.length,
        total: res.total,
      });
    } catch (e) {
      log.error('playlist.list.load-more-failed', '加载更多歌单失败', e, { platform });
    } finally {
      loadingMoreRef.current = false;
    }
  };

  /** 滚动到底部时加载下一页歌曲 */
  const loadMoreSongs = async () => {
    const id = activePlaylistId;
    if (!id || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    try {
      const res = await window.electronAPI.platforms.playlistSongsPage(
        platform,
        id,
        songs.length,
        SONG_PAGE_SIZE,
      );
      setSongs((prev) => {
        const known = new Set(prev.map((s) => s.id));
        return [...prev, ...res.items.filter((s) => !known.has(s.id))];
      });
      setSongTotal(res.total);
      log.debug('playlist.songs.load-more', '加载更多歌曲', {
        platform,
        playlistId: id,
        loaded: songs.length + res.items.length,
        total: res.total,
      });
    } catch (e) {
      log.error('playlist.songs.load-more-failed', '加载更多歌曲失败', e, {
        platform,
        playlistId: id,
      });
    } finally {
      loadingMoreRef.current = false;
    }
  };

  // --- 管理操作后的就地数据修补（后台重新验证最终以平台数据为准） ---

  /** 重命名成功后就地改名（不清缓存，避免旧名兜底闪回） */
  const patchPlaylistName = (id: string, name: string) => {
    setPlaylists((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p)));
  };

  /** 删除歌单后就地移除（含计数扣减） */
  const removePlaylistLocally = (id: string) => {
    setPlaylists((prev) => prev.filter((p) => p.id !== id));
    setPlaylistTotal((total) => Math.max(0, total - 1));
    // 删除的是当前打开的歌单时清空右侧歌曲区（搜索面板随 activeId 置空自动卸载）
    if (activePlaylistId === id) {
      setSongs([]);
      setSongTotal(0);
      songsPlaylistIdRef.current = null;
    }
  };

  /** 移除歌曲后就地过滤 + 歌单卡片数字即时扣减 */
  const removeSongsLocally = (ids: string[]) => {
    const removed = new Set(ids);
    setSongs((prev) => prev.filter((s) => !removed.has(s.id)));
    setSongTotal((total) => Math.max(0, total - ids.length));
    setPlaylists((prev) =>
      prev.map((p) =>
        p.id === activePlaylistId && p.songCount !== undefined
          ? { ...p, songCount: Math.max(0, p.songCount - ids.length) }
          : p,
      ),
    );
  };

  /** 添加歌曲后就地追加（不重复）+ 歌单卡片数字即时加一 */
  const addSongLocally = (song: PlatformSong) => {
    if (songsRef.current.some((s) => s.id === song.id)) return;
    songsRef.current = [...songsRef.current, song];
    setSongs(songsRef.current);
    setSongTotal((total) => total + 1);
    setPlaylists((list) =>
      list.map((p) =>
        p.id === activePlaylistId && p.songCount !== undefined
          ? { ...p, songCount: p.songCount + 1 }
          : p,
      ),
    );
  };

  return {
    playlists,
    playlistTotal,
    songs,
    songTotal,
    loading,
    slowLoading,
    refreshing,
    listFlashIds,
    songFlashIds,
    clearListFlash,
    clearSongFlash,
    fetchPlaylists,
    fetchSongs,
    loadMorePlaylists,
    loadMoreSongs,
    handleRefresh,
    patchPlaylistName,
    removePlaylistLocally,
    removeSongsLocally,
    addSongLocally,
  };
}
