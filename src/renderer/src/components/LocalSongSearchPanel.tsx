import { useRef, useState } from 'react';
import type { PlatformMeta, PlatformSong } from '@core/models/platform';
import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import { notify } from './toast';
import PlatformLogo from './PlatformLogo';
import SongSearchResults from './SongSearchResults';

const log = createRendererLogger('renderer.local-song-search');

/** 平台搜索单页大小：QQ 音乐单页上限 20，统一按 20 分页（各平台均支持） */
const SEARCH_PAGE_SIZE = 20;

interface LocalSongSearchPanelProps {
  /** 已连接平台子集（搜索目标选择按钮） */
  platforms: PlatformMeta[];
  /** 当前打开的本地歌单 id（null 时禁用添加） */
  playlistId: string | null;
  /** 添加成功后回调：父组件刷新歌曲与歌单列表（含歌曲计数） */
  onSongsChanged: () => Promise<void>;
}

/**
 * 本地歌单「添加歌曲」搜索面板（从 LocalPlaylistPanel 抽出）：
 * 平台选择 → 搜索 → 分页候选 → 三态添加按钮；父组件以 key={playlistId} 挂载，
 * 切换歌单时自动重挂载重置搜索会话。
 */
export default function LocalSongSearchPanel({
  platforms,
  playlistId,
  onSongsChanged,
}: LocalSongSearchPanelProps) {
  const { t } = useI18n();
  const [searchPlatform, setSearchPlatform] = useState('');
  const [searchInput, setSearchInput] = useState('');
  /** 搜索面板展开（聚焦输入框展开，点击面板外收起） */
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<PlatformSong[] | null>(null);
  /** 搜索结果是否还有下一页（返回条数达到单页上限即视为有） */
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [addingIds, setAddingIds] = useState<Set<string>>(new Set());
  /** 本次会话中已添加成功的搜索歌曲 */
  const [addedSongIds, setAddedSongIds] = useState<Set<string>>(new Set());
  const searchPageRef = useRef(1);
  const searchLoadingMoreRef = useRef(false);

  const handleSearch = async (page = 1) => {
    const keyword = searchInput.trim();
    if (!keyword || !searchPlatform) return;
    const isFirstPage = page === 1;
    if (isFirstPage) {
      setSearching(true);
      setSearchResults(null);
    } else {
      setSearchLoadingMore(true);
    }
    try {
      const results = await window.electronAPI.platforms.searchSongs(
        searchPlatform,
        keyword,
        SEARCH_PAGE_SIZE,
        page,
      );
      searchPageRef.current = page;
      setSearchResults((prev) => (isFirstPage ? results : [...(prev ?? []), ...results]));
      // 返回达到单页上限即视为可能还有下一页（滚动到底继续加载，多余一次空请求无害）
      setSearchHasMore(results.length === SEARCH_PAGE_SIZE);
      setSearchOpen(true);
    } catch (e) {
      log.error('local-playlist.search-failed', '搜索平台歌曲失败', e, {
        platform: searchPlatform,
      });
      notify('error', t('localPlaylist.searchFailed'));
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
    if (!playlistId || addingIds.has(song.id) || addedSongIds.has(song.id)) return;
    setAddingIds((prev) => new Set(prev).add(song.id));
    try {
      await window.electronAPI.localPlaylists.addSongs(playlistId, [
        {
          title: song.title,
          artist: song.artist ?? '',
          album: song.album,
          durationMs: song.durationMs,
          coverUrl: song.coverUrl,
        },
      ]);
      // 添加成功：结果行保留并标记「已添加」，不再从结果里移除
      setAddedSongIds((prev) => new Set(prev).add(song.id));
      await onSongsChanged();
      log.info('local-playlist.song-added', '已添加歌曲到本地歌单', {
        id: playlistId,
        songId: song.id,
      });
    } catch (e) {
      log.error('local-playlist.song-add-failed', '添加歌曲失败', e);
      notify('error', t('localPlaylist.addFailed'));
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
      className="flex shrink-0 flex-col border-b border-outline-variant px-3 py-2"
      // 点击搜索面板外区域收起（relatedTarget 为焦点去向，仍在容器内则不收起）
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setSearchOpen(false);
        }
      }}
    >
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1">
          {platforms.map((p) => (
            <button
              key={p.id}
              onClick={() => {
                setSearchPlatform(p.id);
                setSearchResults(null);
                setSearchInput('');
                setSearchHasMore(false);
                setAddedSongIds(new Set());
                searchPageRef.current = 1;
              }}
              title={p.name}
              className={`rounded-md p-1 transition-colors ${
                searchPlatform === p.id
                  ? 'bg-primary/15 text-primary'
                  : 'text-outline hover:text-on-surface'
              }`}
            >
              <PlatformLogo platform={p.id} name={p.name} icon={p.icon} />
            </button>
          ))}
        </div>
        <input
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onFocus={() => setSearchOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSearch();
          }}
          placeholder={t('localPlaylist.searchPlaceholder')}
          disabled={!searchPlatform}
          className="min-w-0 flex-1 rounded-md border border-outline-variant bg-surface px-2 py-1 font-body-md text-body-md text-on-surface outline-none placeholder:text-outline focus:border-primary disabled:opacity-50"
        />
        <button
          onClick={() => void handleSearch()}
          disabled={!searchPlatform || !searchInput.trim() || searching}
          className="rounded-md border border-outline-variant px-2.5 py-1 font-label-md text-label-md text-on-surface transition-colors hover:bg-surface-container-high disabled:opacity-40"
        >
          {searching ? t('common.loading') : t('localPlaylist.search')}
        </button>
      </div>

      {/* 搜索结果候选区：与歌单歌曲清单复用 SongList（行号/分页/三态添加按钮） */}
      {searchOpen && searchResults !== null && (
        <div className="mt-2">
          <SongSearchResults
            songs={searchResults}
            hasMore={searchHasMore}
            loadingMore={searchLoadingMore}
            addingIds={addingIds}
            addedIds={addedSongIds}
            onAdd={(s) => void handleAddSong(s)}
            onLoadMore={() => void loadMoreSearch()}
            emptyText={t('localPlaylist.noResults')}
            maxHeightClass="max-h-52"
            encyclopediaPlatform={searchPlatform || undefined}
            encyclopediaSupported={
              platforms.find((p) => p.id === searchPlatform)?.capabilities.encyclopedia === true
            }
            platformName={platforms.find((p) => p.id === searchPlatform)?.name}
          />
        </div>
      )}
    </div>
  );
}
