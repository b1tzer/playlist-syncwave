import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { PlatformPlaylist } from '@core/models/platform';
import type { LocalPlaylist } from '@core/models/localPlaylist';
import { toM3u } from '@core/export/toM3u';
import { toCsv } from '@core/export/toCsv';
import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import { useSyncRunner } from '../sync/useSyncRunner';
import { usePlaylistSync } from '../hooks/usePlaylistSync';
import SongList from './SongList';
import SongSearchPanel from './SongSearchPanel';
import PlatformLogo from './PlatformLogo';
import LocalPlaylistPanel from './LocalPlaylistPanel';
import ProgressBar from './ProgressBar';
import LoadMoreSentinel from './LoadMoreSentinel';
import ContextMenu, { type ContextMenuEntry } from './ContextMenu';
import Tooltip from './Tooltip';
import PlaylistList from './PlaylistList';
import PlaylistSelectionStatus from './PlaylistSelectionStatus';
import PlaylistDeleteDialog from './PlaylistDeleteDialog';
import { buildPlaylistMenuEntries } from './buildPlaylistMenu';
import { usePlaylistMultiSelect } from '../hooks/usePlaylistMultiSelect';
import { usePlaylistData } from '../hooks/usePlaylistData';
import { selectConfiguredPlatforms, useAppStore } from '../stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { useKeepAliveActive } from './KeepAlive';
import { notify } from './toast';
import { notifyError } from '../utils/notifyError';
import { operationAllowed, operationReason } from '../utils/platformCapabilities';
import CoverImage from './CoverImage';

const log = createRendererLogger('renderer.playlist');

export default function PlaylistSection() {
  const { t } = useI18n();
  // 视图可见性经 KeepAlive context 下发：隐藏时暂停轮询与可见性刷新，避免后台重复 IPC
  const visible = useKeepAliveActive();
  // 共享状态经 appStore 订阅：已连接平台、全局搜索词、待确认会话
  const platforms = useAppStore(useShallow(selectConfiguredPlatforms));
  const searchQuery = useAppStore((s) => s.search);
  const pendingConfirm = useAppStore((s) => s.pendingConfirm);
  const [active, setActive] = useState<string>('');
  const [activeId, setActiveId] = useState<string | null>(null);

  // 平台列表动态变化时，校正当前选中的平台（'local' 为本地歌单标签，不参与校正）
  useEffect(() => {
    if (active !== 'local' && !platforms.some((p) => p.id === active)) {
      setActive(platforms[0]?.id ?? '');
    }
  }, [platforms, active]);

  const {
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
    handleRefresh: refreshPlaylists,
    patchPlaylistName,
    removePlaylistLocally,
    removeSongsLocally,
    addSongLocally,
  } = usePlaylistData({
    platform: active,
    loggedIn: active !== '' && active !== 'local' && platforms.some((p) => p.id === active),
    visible,
    activePlaylistId: activeId,
    t,
    onSelectionPrune: (validIds) => {
      setSelectedIds((prev) => {
        const next = new Set([...prev].filter((id) => validIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
    },
    onAutoOpen: (id) => {
      setActiveId(id);
      setRenamingId(null);
    },
  });

  // --- 右键菜单 ---
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    entries: ContextMenuEntry[];
  } | null>(null);

  // --- 跨平台歌单同步（编排在 hooks/usePlaylistSync） ---
  const { run, running: syncRunning, progress: syncProgress } = useSyncRunner();
  const { gathering, handleSyncTo } = usePlaylistSync({
    sourcePlatform: active,
    playlists,
    platforms,
    locked: syncRunning || pendingConfirm !== null,
    run,
    t,
  });

  // --- 歌单管理操作状态 ---
  const [renameDraft, setRenameDraft] = useState('');
  /** 行内重命名：正在列表中原地编辑的歌单 id（右键重命名 / 双击行触发） */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const renameSubmittingRef = useRef(false);
  /** 右键新建歌单的内联表单 */
  const [creating, setCreating] = useState(false);
  const [createDraft, setCreateDraft] = useState('');
  const createSubmittingRef = useRef(false);

  /** 删除确认弹层目标歌单 */
  const [deleteTarget, setDeleteTarget] = useState<PlatformPlaylist | null>(null);
  /** 「保存到本地」选择弹层：待保存的平台歌单与可选本地歌单 */
  const [saveTarget, setSaveTarget] = useState<PlatformPlaylist | null>(null);
  const [localTargets, setLocalTargets] = useState<LocalPlaylist[]>([]);

  // 保存到本地选择弹层：Escape 关闭
  useEffect(() => {
    if (!saveTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSaveTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveTarget]);
  const [managing, setManaging] = useState(false);
  const [removingIds, setRemovingIds] = useState<Set<string>>(new Set());
  /** 移除按钮悬浮即时提示（锚点 = 按钮底边中心，Tooltip 挂 body 显示） */
  const [removeTip, setRemoveTip] = useState<{ x: number; y: number; text: string } | null>(null);

  // platforms 为已连接子集：选中平台 id 在列表中即视为已登录
  const loggedIn = active !== '' && active !== 'local' && platforms.some((p) => p.id === active);
  const keyword = searchQuery.trim().toLowerCase();

  const activeMeta = platforms.find((p) => p.id === active);
  /** 当前平台是否声明写能力（歌单管理操作仅写平台可用） */
  const canManage = activeMeta?.capabilities.write === true;
  /** 当前平台是否支持百科查询（歌手/专辑名可点性；AM 不支持则纯文本） */
  const encyclopediaSupported = activeMeta?.capabilities.encyclopedia === true;
  /** 操作级能力：不支持的操作置灰，悬浮显示原因（能力清单由平台适配器声明） */
  const canRename = operationAllowed(activeMeta, 'renamePlaylist');
  const canDelete = operationAllowed(activeMeta, 'deletePlaylist');
  const canCreatePlaylist = operationAllowed(activeMeta, 'createPlaylist');
  const canAddSongs = operationAllowed(activeMeta, 'addSongs');
  const canRemoveSong = operationAllowed(activeMeta, 'removeSongs');
  const removeSongReason = operationReason(activeMeta, 'removeSongs');

  const visiblePlaylists = keyword
    ? playlists.filter((p) => p.name.toLowerCase().includes(keyword))
    : playlists;
  const {
    selectedIds,
    setSelectedIds,
    toggleSelect,
    clearSelection,
    handleRowMouseDown,
    handleRowMouseEnter,
    consumeSuppressedClick,
  } = usePlaylistMultiSelect(visiblePlaylists.map((p) => p.id));

  const sourceName = platforms.find((p) => p.id === active)?.name ?? active;
  /** 右键可同步到的目标平台：非源平台 + 具备建单/加曲能力（platforms 已为已连接子集） */
  const syncTargets = platforms.filter(
    (p) =>
      p.id !== active && operationAllowed(p, 'createPlaylist') && operationAllowed(p, 'addSongs'),
  );

  // 平台切换：重置交互状态（数据与刷新由 usePlaylistData 内部随 platform 变化处理）
  useEffect(() => {
    setActiveId(null);
    setSelectedIds(new Set());
    setMenu(null);
    setRenamingId(null);
    setCreating(false);
    setCreateDraft('');
  }, [active]);

  // 手动强制刷新：主进程等待真实请求完成才返回，期间按钮置灰，完成后恢复可点
  const handleRefresh = async () => {
    if (refreshing || syncRunning) return;
    log.info('playlist.list.refresh', '手动强制刷新歌单列表', { platform: active });
    await refreshPlaylists();
  };

  const openPlaylist = useCallback(
    (id: string) => {
      setActiveId(id);
      // 切换歌单时重置管理操作状态；搜索会话由 SongSearchPanel 的 key={id} 重挂载重置
      setRenamingId(null);
      // 打开即静默强制重新验证一次（令牌桶约束，桶允许才请求接口）：先缓存兜底展示，
      // 后台验证完成后经事件推送行级更新；数据拉取与 loading 语义由 usePlaylistData 处理
      void fetchSongs(id, true, true);
    },
    [fetchSongs],
  );

  const menuLabels = {
    create: t('playlist.create'),
    rename: t('playlist.rename'),
    syncToPlatform: (platform: string) => t('playlist.syncToPlatform', { platform }),
    exportM3u: t('playlist.exportM3u'),
    exportCsv: t('playlist.exportCsv'),
    delete: t('playlist.delete'),
  };
  const openCreateForm = () => {
    setCreating(true);
    setCreateDraft('');
  };

  /** 右键新建歌单：调用平台适配器建单并刷新列表 */
  const handleCreatePlaylist = async () => {
    const name = createDraft.trim();
    if (!name || createSubmittingRef.current) return;
    createSubmittingRef.current = true;
    try {
      const playlistId = await window.electronAPI.platforms.createPlaylist(active, name);
      setCreating(false);
      setCreateDraft('');
      await fetchPlaylists(true);
      log.info('playlist.create', '新建歌单完成', { platform: active, playlistId });
      notify('success', t('playlist.created'), t('playlist.createdDetail', { name }));
    } catch (e) {
      log.error('playlist.create-failed', '新建歌单失败', e, { platform: active });
      notifyError(e, t('playlist.createFailed'));
    } finally {
      createSubmittingRef.current = false;
    }
  };

  /** 右键行：未选中则单选该行，构建菜单条目后在鼠标位置弹出（无可选操作则不弹） */
  const handleRowContextMenu = (e: ReactMouseEvent, playlist: PlatformPlaylist) => {
    e.preventDefault();
    e.stopPropagation();
    log.debug('playlist.context-menu', '打开歌单右键菜单', { playlistId: playlist.id });
    const alreadySelected = selectedIds.has(playlist.id);
    if (!alreadySelected) {
      setSelectedIds(new Set([playlist.id]));
    }
    // 右键后该行是否单选：未选中将单选；已选中时保持当前选择规模
    const single = !alreadySelected || selectedIds.size === 1 ? playlist : null;
    // 同步范围在菜单构建时固化：右键未选中行时该行即将变为唯一选中，但 setSelectedIds
    // 是异步的，点击菜单项时闭包里的 selectedIds 仍是旧值（空集），同步会静默落空。
    // 必须把范围直接闭包进 onSelect，不能等到 handleSyncTo 里再读 state。
    const syncSelection = alreadySelected ? new Set(selectedIds) : new Set([playlist.id]);

    const extraItems: ContextMenuEntry[] = [];
    if (single?.appUrl) {
      const url = single.appUrl;
      extraItems.push({
        type: 'item',
        id: 'open-app',
        label: t('playlist.openInApp', { platform: sourceName }),
        icon: 'open_in_new',
        onSelect: () => void handleOpenUrl(url),
      });
    }
    if (single?.webUrl) {
      const url = single.webUrl;
      extraItems.push({
        type: 'item',
        id: 'open-web',
        label: t('playlist.openInBrowser'),
        icon: 'public',
        onSelect: () => void handleOpenUrl(url),
      });
    }
    // 「同步到本地」：单选与多选均显示，位置在所有平台目标之前（应用 logo）。
    // 单选弹出目标选择（新建/合并到已有），多选逐个保存为新的本地歌单。
    const saveSelection = playlists.filter((p) => syncSelection.has(p.id));
    const localSync: ContextMenuEntry = {
      type: 'item',
      id: 'save-local',
      label: t('playlist.syncToLocal'),
      iconNode: (
        <PlatformLogo
          platform="local"
          name={t('playlist.syncToLocal')}
          icon="save"
          size="h-4 w-4"
          iconSize="text-sm"
        />
      ),
      disabled: managing,
      onSelect: () => {
        if (saveSelection.length <= 1) {
          const target = saveSelection[0] ?? null;
          if (!target) return;
          setSaveTarget(target);
          void window.electronAPI.localPlaylists
            .list()
            .then(setLocalTargets)
            .catch((e: unknown) => {
              log.error('playlist.save-local-list-failed', '读取本地歌单列表失败', e);
              setLocalTargets([]);
            });
        } else {
          void handleSaveToLocalMany(saveSelection);
        }
      },
    };
    const entries = buildPlaylistMenuEntries({
      playlist,
      single: single !== null,
      canRename,
      canDelete,
      syncTargets,
      syncSelection,
      createDisabled: !canCreatePlaylist || !loggedIn,
      labels: menuLabels,
      onCreate: openCreateForm,
      onRename: handleMenuRename,
      onSync: (targetId, selection) => void handleSyncTo(targetId, selection),
      onExport: (target, format) => void handleMenuExport(target, format),
      onDelete: (target) => setDeleteTarget(target),
      localSync,
      extraItems,
    });
    if (!entries.some((entry) => entry.type === 'item')) return;
    setMenu({ x: e.clientX, y: e.clientY, entries });
  };

  /** 列表空白区右键：只提供新建歌单 */
  const handleBlankContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    log.debug('playlist.context-menu-blank', '打开列表空白区右键菜单', { platform: active });
    const entries = buildPlaylistMenuEntries({
      playlist: { id: '', name: '' },
      single: false,
      canRename: false,
      canDelete: false,
      syncTargets: [],
      syncSelection: new Set(),
      showCreate: true,
      createDisabled: !canCreatePlaylist || !loggedIn,
      labels: menuLabels,
      onCreate: openCreateForm,
    });
    if (!entries.some((entry) => entry.type === 'item')) return;
    setMenu({ x: e.clientX, y: e.clientY, entries });
  };

  /** 双击歌单行进入内联重命名 */
  const handlePlaylistDoubleClick = (id: string) => {
    if (!canRename) return;
    const playlist = visiblePlaylists.find((p) => p.id === id);
    if (!playlist) return;
    log.info('playlist.rename-inline', '行内重命名歌单', {
      platform: active,
      playlistId: id,
    });
    setRenameDraft(playlist.name);
    setRenamingId(id);
  };

  /** 右键重命名：直接在歌单列表该行原地进入内联编辑 */
  const handleMenuRename = (playlist: PlatformPlaylist) => {
    if (!canRename) return;
    log.info('playlist.rename-inline', '行内重命名歌单', {
      platform: active,
      playlistId: playlist.id,
    });
    setRenameDraft(playlist.name);
    setRenamingId(playlist.id);
  };

  const handleOpenUrl = async (url: string) => {
    try {
      await window.electronAPI.openExternal(url);
    } catch (e) {
      log.error('playlist.open-external-failed', '打开外部链接失败', e, {
        platform: active,
      });
      notifyError(e, t('playlist.openFailed'));
    }
  };

  // --- 歌单管理操作 ---

  /** 平台歌单保存到本地：新建或增量合并到已有本地歌单 */
  const handleSaveToLocal = async (playlist: PlatformPlaylist, targetId?: string) => {
    log.info('playlist.save-local', '导出平台歌单到本地', {
      platform: active,
      playlistId: playlist.id,
      targetId,
    });
    setManaging(true);
    try {
      const result = await window.electronAPI.localPlaylists.importPlatformPlaylist(
        active,
        playlist,
        targetId,
      );
      if (!result) return;
      setSaveTarget(null);
      log.info('playlist.saved-local', '平台歌单已保存到本地', {
        id: result.playlist.id,
        created: result.created,
        added: result.added,
        updated: result.updated,
      });
      if (result.created) {
        notify('success', t('playlist.savedToLocal'), result.playlist.name);
      } else {
        notify(
          'success',
          t('playlist.savedToLocalIncremental', {
            added: result.added,
            updated: result.updated,
          }),
          result.playlist.name,
        );
      }
    } catch (e) {
      log.error('playlist.save-local-failed', '保存到本地失败', e, { platform: active });
      notifyError(e, t('playlist.saveToLocalFailed'));
    } finally {
      setManaging(false);
    }
  };

  /** 多选歌单批量保存到本地：逐个保存为新的本地歌单，完成后统一提示 */
  const handleSaveToLocalMany = async (playlists: PlatformPlaylist[]) => {
    if (managing || playlists.length === 0) return;
    log.info('playlist.save-local-many', '批量保存平台歌单到本地', {
      platform: active,
      count: playlists.length,
    });
    setManaging(true);
    try {
      let saved = 0;
      let added = 0;
      let updated = 0;
      for (const p of playlists) {
        const result = await window.electronAPI.localPlaylists.importPlatformPlaylist(
          active,
          p,
          undefined,
        );
        if (result) {
          saved++;
          added += result.added;
          updated += result.updated;
        }
      }
      log.info('playlist.saved-local-many', '批量保存到本地完成', {
        platform: active,
        saved,
        total: playlists.length,
        added,
        updated,
      });
      notify('success', t('playlist.savedToLocalMany', { count: saved, added, updated }));
    } catch (e) {
      log.error('playlist.save-local-many-failed', '批量保存到本地失败', e, { platform: active });
      notifyError(e, t('playlist.saveToLocalFailed'));
    } finally {
      setManaging(false);
    }
  };

  /** 右键导出歌单为 m3u/csv 文件（按需拉取该歌单歌曲） */
  const handleMenuExport = async (playlist: PlatformPlaylist, format: 'm3u' | 'csv') => {
    log.info('playlist.export', '右键导出歌单', {
      platform: active,
      playlistId: playlist.id,
      format,
    });
    setManaging(true);
    try {
      const res = await window.electronAPI.platforms.playlistSongs(active, playlist.id);
      const exportSongs = res.data.map((s) => ({
        title: s.title,
        artist: s.artist || undefined,
        album: s.album,
        durationMs: s.durationMs,
      }));
      if (exportSongs.length === 0) {
        notify('warning', t('playlist.emptySyncSource'));
        return;
      }
      const content = format === 'm3u' ? toM3u(exportSongs) : toCsv(exportSongs);
      const saved = await window.electronAPI.saveTextFile(playlist.name, content, format);
      log.info('playlist.exported', '歌单已导出', { platform: active, format, saved });
      if (saved) notify('success', t('playlist.exported'), saved);
    } catch (e) {
      log.error('playlist.export-failed', '导出失败', e, { platform: active });
      notify('error', t('playlist.exportFailed'));
    } finally {
      setManaging(false);
    }
  };

  /** 提交重命名：头部编辑与行内编辑共用 */
  const submitRename = async (id: string | null): Promise<boolean> => {
    const name = renameDraft.trim();
    if (!name || !id || renameSubmittingRef.current) return false;
    renameSubmittingRef.current = true;
    log.info('playlist.rename', '重命名歌单', { platform: active, playlistId: id });
    setManaging(true);
    try {
      await window.electronAPI.platforms.renamePlaylist(active, id, name);
      patchPlaylistName(id, name);
      return true;
    } catch (e) {
      log.error('playlist.rename-failed', '重命名失败', e, { platform: active, playlistId: id });
      notifyError(e, t('playlist.renameFailed'));
      return false;
    } finally {
      setManaging(false);
      renameSubmittingRef.current = false;
    }
  };

  /** 行内编辑提交：成功后退出该行编辑态 */
  const handleInlineRename = async () => {
    if (await submitRename(renamingId)) setRenamingId(null);
  };

  /** 行内编辑失焦：有效新名字则提交，空名/未改名则退出编辑态 */
  const handleInlineBlur = () => {
    if (!renamingId) return;
    const target = playlists.find((p) => p.id === renamingId);
    const name = renameDraft.trim();
    if (!name || (target && name === target.name)) {
      setRenamingId(null);
      return;
    }
    void handleInlineRename();
  };

  /** 右键删除歌单：确认弹层通过后执行 */
  const handleMenuDelete = async () => {
    const playlist = deleteTarget;
    if (!playlist || !canDelete) return;
    log.info('playlist.delete', '删除歌单', { platform: active, playlistId: playlist.id });
    setManaging(true);
    try {
      await window.electronAPI.platforms.deletePlaylist(active, playlist.id);
      removePlaylistLocally(playlist.id);
      // 删除的是当前打开的歌单时清空右侧歌曲区（搜索面板随 activeId 置空自动卸载）
      if (activeId === playlist.id) {
        setActiveId(null);
      }
      setDeleteTarget(null);
    } catch (e) {
      log.error('playlist.delete-failed', '删除歌单失败', e, {
        platform: active,
        playlistId: playlist.id,
      });
      notifyError(e, t('playlist.deleteFailed'));
    } finally {
      setManaging(false);
    }
  };

  /** 批量移除歌曲（行内单曲删除与列表多选删除共用） */
  const handleRemoveSongs = async (songIds: string[]): Promise<boolean> => {
    if (!activeId || songIds.length === 0) return false;
    log.info('playlist.remove-song', '从歌单移除歌曲', {
      platform: active,
      playlistId: activeId,
      songIds,
    });
    setRemovingIds((prev) => new Set([...prev, ...songIds]));
    try {
      await window.electronAPI.platforms.removeSongsFromPlaylist(active, activeId, songIds);
      removeSongsLocally(songIds);
      return true;
    } catch (e) {
      log.error('playlist.remove-song-failed', '移除歌曲失败', e, {
        platform: active,
        playlistId: activeId,
        songIds,
      });
      // 行内操作失败用右上角 toast 提示，代码性报错不展示给用户
      notifyError(e, t('playlist.removeSongFailed'));
      return false;
    } finally {
      setRemovingIds((prev) => {
        const next = new Set(prev);
        for (const id of songIds) next.delete(id);
        return next;
      });
    }
  };

  // --- 跨平台歌单同步（编排见 hooks/usePlaylistSync，此处仅透传 useSyncRunner 任务发起） ---

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0">
        <div className="flex w-fit gap-1 rounded-lg border border-outline-variant bg-surface-container-low p-1">
          {platforms.map((p) => (
            <button
              key={p.id}
              title={p.name}
              onClick={() => {
                log.info('playlist.platform-switch', '切换歌单平台', { platform: p.id });
                setActive(p.id);
              }}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-label-md text-label-md transition-colors ${
                active === p.id
                  ? 'bg-surface-container-highest text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              <PlatformLogo
                platform={p.id}
                name={p.name}
                icon={p.icon}
                size="h-4 w-4"
                iconSize="text-sm"
              />
            </button>
          ))}
          <button
            onClick={() => {
              log.info('playlist.platform-switch', '切换到本地歌单', { platform: 'local' });
              setActive('local');
            }}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-label-md text-label-md transition-colors ${
              active === 'local'
                ? 'bg-surface-container-highest text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            {/* 与各平台标签统一用品牌 logo：本地 = 应用自身 logo（save 图标仅作无资源兜底） */}
            <PlatformLogo
              platform="local"
              name={t('playlist.localTab')}
              icon="save"
              size="h-4 w-4"
              iconSize="text-sm"
            />
            {t('playlist.localTab')}
          </button>
        </div>
      </div>

      {active === 'local' ? (
        <LocalPlaylistPanel />
      ) : !loggedIn ? (
        <div className="mt-6 flex flex-col items-center rounded-lg border border-dashed border-outline-variant bg-surface-container-low px-6 py-14 text-center">
          <span className="material-symbols-outlined text-5xl text-outline">queue_music</span>
          <p className="mt-3 font-body-md text-body-md text-on-surface-variant">
            {platforms.length === 0
              ? t('playlist.loginFirst')
              : t('playlist.loginHint', {
                  platform: platforms.find((p) => p.id === active)?.name ?? active,
                })}
          </p>
        </div>
      ) : (
        <div className="mt-6 flex min-h-0 flex-1 gap-4">
          <div className="flex w-72 min-h-0 shrink-0 flex-col">
            <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-outline-variant bg-surface-container-low">
              <div className="flex shrink-0 items-center justify-between border-b border-outline-variant px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="font-label-sm text-label-sm text-on-surface-variant">
                    {t('playlist.listTitle')}
                  </span>
                  <button
                    onClick={() => void handleRefresh()}
                    disabled={refreshing || loading}
                    title={t('playlist.refresh')}
                    className="flex items-center rounded-md p-1 text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-primary disabled:opacity-50"
                  >
                    <span
                      className={`material-symbols-outlined text-base ${refreshing ? 'animate-spin' : ''}`}
                    >
                      refresh
                    </span>
                  </button>
                </div>
                <PlaylistSelectionStatus
                  count={selectedIds.size}
                  total={playlists.length}
                  onClear={clearSelection}
                />
              </div>
              <PlaylistList
                key={active}
                items={visiblePlaylists}
                activeId={activeId}
                selectedIds={selectedIds}
                renamingId={renamingId}
                renameDraft={renameDraft}
                renamePlaceholder={t('playlist.renamePlaceholder')}
                emptyText={keyword ? t('playlist.noMatch') : t('playlist.empty')}
                loading={loading && playlists.length === 0}
                loadingText={slowLoading ? t('playlist.slowFetch') : t('common.loading')}
                renameDisabled={managing}
                flashIds={listFlashIds}
                onFlashEnd={clearListFlash}
                onOpen={(id) => {
                  setSelectedIds(new Set());
                  void openPlaylist(id);
                }}
                onToggleSelect={toggleSelect}
                onDoubleClick={handlePlaylistDoubleClick}
                onMouseDown={handleRowMouseDown}
                onMouseEnter={handleRowMouseEnter}
                onContextMenu={handleRowContextMenu}
                onBlankContextMenu={handleBlankContextMenu}
                onRenameChange={setRenameDraft}
                onRenameKeyDown={(e) => {
                  if (e.key === 'Enter') void handleInlineRename();
                  if (e.key === 'Escape') setRenamingId(null);
                }}
                onRenameBlur={handleInlineBlur}
                creating={creating}
                createDraft={createDraft}
                createPlaceholder={t('playlist.createPlaceholder')}
                createLabel={t('playlist.create')}
                cancelLabel={t('playlist.cancel')}
                onCreateChange={setCreateDraft}
                onCreateSubmit={() => void handleCreatePlaylist()}
                onCreateCancel={() => {
                  setCreating(false);
                  setCreateDraft('');
                }}
                consumeSuppressedClick={consumeSuppressedClick}
                renderFooter={
                  playlists.length < playlistTotal
                    ? () => (
                        <li className="list-none">
                          <LoadMoreSentinel onVisible={() => void loadMorePlaylists()} />
                        </li>
                      )
                    : undefined
                }
              />
            </div>

            {(gathering || syncRunning) && (
              <div className="mt-2 shrink-0 rounded-lg border border-outline-variant bg-surface-container-low p-2">
                {syncProgress ? (
                  <ProgressBar
                    ratio={syncProgress.ratio}
                    label={
                      <>
                        {syncProgress.stage === 'matching'
                          ? t('textCreator.matching')
                          : t('textCreator.adding')}{' '}
                        {Math.round(syncProgress.ratio * 100)}%
                      </>
                    }
                  />
                ) : (
                  <p className="flex items-center gap-1.5 font-label-sm text-label-sm text-on-surface-variant">
                    <span className="material-symbols-outlined animate-spin text-sm">
                      progress_activity
                    </span>
                    {t('playlist.syncGathering')}
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border border-outline-variant bg-surface-container-low">
            {loading && (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 font-label-md text-label-md text-outline">
                <span className="material-symbols-outlined animate-spin text-xl">
                  progress_activity
                </span>
                {slowLoading ? t('playlist.slowFetch') : t('common.loading')}
              </div>
            )}
            {!loading && activeId && canAddSongs && (
              <SongSearchPanel
                // key 需与下方 SongList 的 key={activeId} 区分（同父兄弟 key 必须唯一），
                // 否则 React 复用冲突导致面板被复制/叠加
                key={`search-${activeId}`}
                platform={active}
                playlistId={activeId}
                existingSongIds={new Set(songs.map((s) => s.id))}
                encyclopediaSupported={encyclopediaSupported}
                platformName={activeMeta?.name}
                onAdded={(song) => {
                  // 歌单歌曲与计数就地更新（主进程已标记缓存失效，后台重新验证后以平台数据为准）
                  addSongLocally(song);
                }}
              />
            )}
            {!loading && activeId && (
              <SongList
                key={activeId}
                songs={songs}
                showHeader
                flashIds={songFlashIds}
                onFlashEnd={clearSongFlash}
                selectable={canManage}
                onRemoveSelected={handleRemoveSongs}
                removeDisabled={!canRemoveSong}
                removeDisabledReason={removeSongReason ?? t('playlist.removeSong')}
                className="min-h-0 flex-1"
                encyclopediaPlatform={active === 'local' ? undefined : active}
                encyclopediaSupported={encyclopediaSupported}
                platformName={activeMeta?.name}
                renderFooter={
                  songs.length < songTotal
                    ? () => <LoadMoreSentinel onVisible={() => void loadMoreSongs()} />
                    : undefined
                }
                renderAction={(s) =>
                  canManage ? (
                    // disabled 按钮不响应鼠标事件：悬浮事件挂在外层 span 上，
                    // 原生 title 延迟过久改用即时 Tooltip，按钮自身置灰
                    <span
                      className="flex shrink-0 items-center"
                      onClick={(e) => e.stopPropagation()}
                      onMouseEnter={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setRemoveTip({
                          x: rect.left + rect.width / 2,
                          y: rect.bottom,
                          text: canRemoveSong
                            ? t('playlist.removeSong')
                            : (removeSongReason ?? t('playlist.removeSong')),
                        });
                      }}
                      onMouseLeave={() => setRemoveTip(null)}
                    >
                      <button
                        onClick={() => void handleRemoveSongs([s.id])}
                        disabled={!canRemoveSong || removingIds.has(s.id)}
                        aria-disabled={!canRemoveSong}
                        className="flex items-center rounded-md p-1 text-on-surface-variant opacity-0 transition-all group-hover:opacity-100 hover:bg-error/10 hover:text-error disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-on-surface-variant"
                      >
                        <span
                          className={`material-symbols-outlined text-base ${removingIds.has(s.id) ? 'animate-spin' : ''}`}
                        >
                          {removingIds.has(s.id) ? 'progress_activity' : 'playlist_remove'}
                        </span>
                      </button>
                    </span>
                  ) : null
                }
              />
            )}
          </div>
        </div>
      )}

      {menu && (
        <ContextMenu
          open
          x={menu.x}
          y={menu.y}
          ariaLabel={t('playlist.menuLabel')}
          entries={menu.entries}
          onClose={() => setMenu(null)}
        />
      )}

      {removeTip && <Tooltip x={removeTip.x} y={removeTip.y} text={removeTip.text} />}

      {saveTarget && (
        <div
          className="dialog-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setSaveTarget(null)}
        >
          <div
            className="dialog-panel-enter flex w-[28rem] max-w-full flex-col gap-3 rounded-lg border border-outline-variant bg-surface-container p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="font-headline-sm text-headline-sm font-semibold text-on-surface">
              {t('playlist.saveToLocalTitle')}
            </h3>
            <p className="font-body-sm text-body-sm text-on-surface-variant">
              {t('playlist.saveToLocalHint')}
            </p>
            <button
              onClick={() => void handleSaveToLocal(saveTarget)}
              disabled={managing}
              className="flex items-center gap-2 rounded-lg border border-primary px-3 py-2 text-left font-label-md text-label-md text-primary transition-colors hover:bg-primary/10 disabled:opacity-40"
            >
              <span className="material-symbols-outlined text-base">add</span>
              {t('playlist.saveToLocalNew')}
            </button>
            <p className="font-label-md text-label-md text-on-surface-variant">
              {t('playlist.saveToLocalExisting')}
            </p>
            <div className="max-h-72 overflow-y-auto rounded-lg border border-outline-variant">
              {localTargets.length === 0 ? (
                <p className="px-3 py-4 text-center font-label-md text-label-md text-outline">
                  {t('localPlaylist.empty')}
                </p>
              ) : (
                localTargets.map((p) => {
                  const sources = p.sources ?? [];
                  return (
                    <button
                      key={p.id}
                      onClick={() => void handleSaveToLocal(saveTarget, p.id)}
                      disabled={managing}
                      className="flex w-full items-center gap-2 border-b border-outline-variant px-3 py-2 text-left transition-colors last:border-b-0 hover:bg-surface-container-high disabled:opacity-40"
                    >
                      <CoverImage
                        src={p.coverUrl}
                        alt={p.name}
                        size="sm"
                        fallbackIcon="queue_music"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-label-md text-label-md text-on-surface">
                          {p.name}
                        </span>
                        <span className="flex items-center gap-1 font-label-sm text-label-sm text-on-surface-variant">
                          {sources.length > 0 ? (
                            sources.map((s) => {
                              const meta = platforms.find((m) => m.id === s.platform);
                              return (
                                <span
                                  key={`${s.platform}:${s.playlistId}`}
                                  title={`${t('playlist.saveToLocalSources')}: ${meta?.name ?? s.platform}`}
                                >
                                  <PlatformLogo
                                    platform={s.platform}
                                    name={meta?.name ?? s.platform}
                                    icon={meta?.icon ?? 'cloud'}
                                    size="h-4 w-4"
                                    iconSize="text-sm"
                                  />
                                </span>
                              );
                            })
                          ) : (
                            <span className="material-symbols-outlined text-sm">library_music</span>
                          )}
                          <span>{p.songCount}</span>
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            <div className="flex justify-end">
              <button
                onClick={() => setSaveTarget(null)}
                disabled={managing}
                className="rounded-lg border border-outline-variant px-3 py-1.5 font-label-md text-label-md text-on-surface-variant transition-colors hover:bg-surface-container-high disabled:opacity-40"
              >
                {t('playlist.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      <PlaylistDeleteDialog
        name={deleteTarget?.name ?? null}
        busy={managing}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleMenuDelete()}
      />
    </div>
  );
}
