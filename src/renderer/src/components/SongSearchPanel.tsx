import { useRef, useState } from 'react';
import type { PlatformSong } from '@core/models/platform';
import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import { notifyError } from '../utils/notifyError';
import SongSearchResults from './SongSearchResults';

const log = createRendererLogger('renderer.song-search');

/** 平台搜索单页大小：QQ 音乐单页上限 20，统一按 20 分页（各平台均支持） */
const SEARCH_PAGE_SIZE = 20;

interface SongSearchPanelProps {
  /** 搜索目标平台（固定为当前打开歌单所属平台） */
  platform: string;
  /** 当前打开的平台歌单 id（null 时禁用添加） */
  playlistId: string | null;
  /** 歌单已有歌曲 id 集（结果行「已添加」标记合并展示） */
  existingSongIds: Set<string>;
  encyclopediaSupported: boolean;
  platformName?: string;
  /** 添加成功后回调：父组件更新歌曲列表与歌单计数 */
  onAdded: (song: PlatformSong) => void;
}

/**
 * 平台歌单「添加歌曲」搜索面板（从 PlaylistSection 抽出）：
 * 搜索当前平台歌曲 → 分页候选 → 三态添加按钮；父组件以 key={playlistId} 挂载，
 * 切换歌单时自动重挂载重置搜索会话。
 */
export default function SongSearchPanel({
  platform,
  playlistId,
  existingSongIds,
  encyclopediaSupported,
  platformName,
  onAdded,
}: SongSearchPanelProps) {
  const { t } = useI18n();
  const [searchInput, setSearchInput] = useState('');
  /** 搜索面板展开（聚焦输入框展开，点击面板外收起） */
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<PlatformSong[] | null>(null);
  /** 搜索结果是否还有下一页（返回条数达到单页上限即视为有） */
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [addingIds, setAddingIds] = useState<Set<string>>(new Set());
  /** 本次会话中已添加成功的搜索歌曲（连同歌单已有歌曲标记「已添加」） */
  const [addedSongIds, setAddedSongIds] = useState<Set<string>>(new Set());
  const searchPageRef = useRef(1);
  const searchLoadingMoreRef = useRef(false);

  const handleSearch = async (page = 1) => {
    const kw = searchInput.trim();
    if (!kw) return;
    const isFirstPage = page === 1;
    if (isFirstPage) {
      log.info('playlist.search-songs', '搜索歌曲', { platform, keyword: kw });
      setSearching(true);
    } else {
      setSearchLoadingMore(true);
    }
    try {
      const results = await window.electronAPI.platforms.searchSongs(
        platform,
        kw,
        SEARCH_PAGE_SIZE,
        page,
      );
      searchPageRef.current = page;
      setSearchResults((prev) => (isFirstPage ? results : [...(prev ?? []), ...results]));
      // 返回达到单页上限即视为可能还有下一页（滚动到底继续加载，多余一次空请求无害）
      setSearchHasMore(results.length === SEARCH_PAGE_SIZE);
      setSearchOpen(true);
    } catch (e) {
      log.error('playlist.search-failed', '搜索歌曲失败', e, { platform, keyword: kw });
      notifyError(e, t('playlist.searchFailedHint'));
    } finally {
      setSearching(false);
      setSearchLoadingMore(false);
    }
  };

  /** 滚动接近底部提前加载下一页搜索结果 */
  const loadMoreSearch = async () => {
    if (searchLoadingMoreRef.current || !searchHasMore) return;
    searchLoadingMoreRef.current = true;
    try {
      await handleSearch(searchPageRef.current + 1);
    } finally {
      searchLoadingMoreRef.current = false;
    }
  };

  const handleAddSong = async (song: PlatformSong) => {
    if (!playlistId) return;
    log.info('playlist.add-song', '添加歌曲到歌单', {
      platform,
      playlistId,
      songId: song.id,
    });
    setAddingIds((prev) => new Set(prev).add(song.id));
    try {
      await window.electronAPI.platforms.addSongsToPlaylist(platform, playlistId, [song.id]);
      // 添加成功：结果行保留并标记「已添加」，不再从结果里移除
      setAddedSongIds((prev) => new Set(prev).add(song.id));
      onAdded(song);
    } catch (e) {
      log.error('playlist.add-song-failed', '添加歌曲失败', e, {
        platform,
        playlistId,
        songId: song.id,
      });
      notifyError(e, t('playlist.addSongFailed'));
    } finally {
      setAddingIds((prev) => {
        const next = new Set(prev);
        next.delete(song.id);
        return next;
      });
    }
  };

  return (
    <div
      className="shrink-0 border-b border-outline-variant px-4 py-2"
      // 点击搜索面板外区域收起（relatedTarget 为焦点去向，仍在容器内则不收起）
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setSearchOpen(false);
        }
      }}
    >
      <div className="flex items-center gap-2">
        <span className="flex items-center gap-1 font-label-sm text-label-sm text-on-surface-variant">
          <span className="material-symbols-outlined text-sm text-primary">playlist_add</span>
          {t('playlist.addSongs')}
        </span>
        <input
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onFocus={() => setSearchOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSearch();
          }}
          placeholder={t('playlist.searchPlaceholder')}
          disabled={searching}
          className="min-w-0 flex-1 rounded-md border border-outline-variant bg-surface px-2 py-1 font-body-md text-body-md text-on-surface outline-none focus:border-primary disabled:opacity-50"
        />
        <button
          onClick={() => void handleSearch()}
          disabled={searching || !searchInput.trim()}
          className="flex shrink-0 items-center gap-1 rounded-md border border-outline-variant px-2 py-1 font-label-sm text-label-sm text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-primary disabled:opacity-50"
        >
          <span className={`material-symbols-outlined text-sm ${searching ? 'animate-spin' : ''}`}>
            {searching ? 'progress_activity' : 'search'}
          </span>
          {t('playlist.search')}
        </button>
      </div>
      {searchOpen && searchResults && (
        <div className="mt-2">
          <SongSearchResults
            songs={searchResults}
            hasMore={searchHasMore}
            loadingMore={searchLoadingMore}
            addingIds={addingIds}
            addedIds={new Set([...addedSongIds, ...existingSongIds])}
            onAdd={(s) => void handleAddSong(s)}
            onLoadMore={() => void loadMoreSearch()}
            emptyText={t('playlist.noSearchResult')}
            encyclopediaPlatform={platform}
            encyclopediaSupported={encyclopediaSupported}
            platformName={platformName}
          />
        </div>
      )}
    </div>
  );
}
