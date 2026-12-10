import { contextBridge, ipcRenderer } from 'electron';
import { normalizeIpcError } from '@core/ipcError';
import type {
  PlatformAccount,
  PlatformMeta,
  PlatformPlaylist,
  PlatformSong,
  PlatformSongIdentifiers,
  QrLoginResult,
  QrLoginTicket,
} from '@core/models/platform';
import type { MatchQuery } from '@core/models/match';
import type {
  EncyclopediaConfirmRequest,
  EncyclopediaLookupResult,
  EncyclopediaQuery,
} from '@core/models/encyclopedia';
import type { SongDetailData, SongDetailRequest } from '@core/models/songDetail';
import type {
  PlaylistConflict,
  PlaylistConflictDecision,
  SyncChoice,
  SyncItemResult,
  SyncMatchedResource,
  SyncReport,
  SyncSelection,
  SyncTaskRecord,
} from '@core/models/sync';
import type {
  LocalPlaylist,
  LocalPlaylistSong,
  LocalPlaylistSyncResult,
} from '@core/models/localPlaylist';
import type { LogEntry } from '@core/logging';

export interface SyncProgress {
  platform: string;
  taskId: string;
  ratio: number;
  stage: 'matching' | 'adding';
}

/** 自动更新状态（与主进程 updater.UpdateStatus 同构） */
export type UpdateStatus =
  | { state: 'checking' }
  | { state: 'available'; version: string }
  | { state: 'not-available'; version: string }
  | { state: 'downloading'; percent: number }
  | { state: 'downloaded'; version: string }
  | { state: 'error'; message: string };

export interface SyncStep {
  taskId: string;
  item: SyncItemResult;
}

/** 服务端导入轮询进度（只报已等待时间与上游原样文本，不含百分比） */
export interface ServerImportPoll {
  taskId: string;
  /** 自建任务起的已等待毫秒数 */
  elapsedMs: number;
  /** 上游返回的进度文本（如“1个歌单导入成功！”） */
  taskProcess?: string;
  /** 上游返回的状态词（如 COMPLETE / PROCESSING） */
  status?: string;
}

/** 主进程待确认同步会话概要（渲染进程刷新后恢复确认窗口） */
export interface PendingConfirmInfo {
  taskId: string;
  platform: string;
  playlistName: string;
  /** 会话类型：songs 逐首候选选择；playlist-conflict 同名歌单处理方式 */
  kind?: 'songs' | 'playlist-conflict';
  choices: SyncChoice[];
  /** kind 为 playlist-conflict 时的冲突信息 */
  conflict?: PlaylistConflict;
}

/** 歌单数据拉取结果：缓存兜底优先（stale 表示已返回缓存、后台正在重新验证） */
export interface PlaylistFetchResult<T> {
  data: T;
  fromCache: boolean;
  stale?: boolean;
}

/** 分页拉取结果：items 为当前页切片，total 为全量数量 */
export interface PagedFetchResult<T> {
  items: T[];
  total: number;
  fromCache: boolean;
  stale?: boolean;
}

/** 后台重新验证结果：渲染层据 changedIds/addedIds/removedIds 做行级更新动画 */
export interface PlaylistRefreshEvent<T> {
  platform: string;
  /** 歌曲刷新时标识所属歌单 */
  playlistId?: string;
  status: 'updated' | 'unchanged' | 'failed';
  /** status=updated 时携带最新全量数据 */
  data?: T;
  changedIds?: string[];
  addedIds?: string[];
  removedIds?: string[];
}

/**
 * 统一 IPC 调用入口（第一层错误兜底）：
 * Electron 会把主进程 reject 的错误包装成 "Error invoking remote method 'xxx': Error: …"，
 * 在 preload 层统一剥离包装后重新抛出，任何渲染层调用点拿到的错误消息
 * 都不再暴露内部通道名，即使调用点漏了错误处理也不会把包装原文展示给用户。
 */
function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args).catch((e: unknown) => {
    throw new Error(normalizeIpcError(e) || '操作失败，请稍后重试');
  });
}

const api = {
  /** 运行平台（darwin/win32/linux），渲染层用于红绿灯避让等平台差异布局 */
  platform: process.platform,
  /** 主进程启动快照：首帧同步取回语言/主题，避免异步 IPC 造成文案与配色闪烁 */
  initialSettings: ipcRenderer.sendSync('settings:initial') as {
    language: string;
    theme: string;
  },
  getVersion: (): Promise<string> => invoke('app:get-version'),
  encrypt: (plain: string): Promise<string> => invoke('crypto:encrypt', plain),
  /** 在系统浏览器/平台应用中打开链接（http/https/平台深链白名单） */
  openExternal: (url: string): Promise<void> => invoke('app:open-external', url),
  /** 打开文件选择器导入歌单文本文件（m3u/m3u8/csv/txt/lrc/json），取消返回 null */
  openTextFile: (): Promise<{ name: string; content: string } | null> =>
    invoke('app:open-text-file'),
  /** 导出文本文件：选择保存位置后写入，返回保存路径（取消返回 null） */
  saveTextFile: (defaultName: string, content: string, extension: string): Promise<string | null> =>
    invoke('app:save-text-file', defaultName, content, extension),

  /** 网络代理：读取/设置（空串清除）/连通性测试 */
  proxy: {
    get: (): Promise<string> => invoke('proxy:get'),
    set: (url: string): Promise<void> => invoke('proxy:set', url),
    test: (url: string): Promise<{ ok: boolean; latencyMs?: number; error?: string }> =>
      invoke('proxy:test', url),
  },
  /** 渲染进程日志投递：主进程校验后写入统一日志管线 */
  log: (entry: LogEntry): void => {
    ipcRenderer.send('log:write', entry);
  },
  /** 应用菜单导航请求（菜单快捷键触发，主进程广播视图切换） */
  onNavigate: (callback: (view: string) => void): (() => void) => {
    const listener = (_event: unknown, view: string) => callback(view);
    ipcRenderer.on('app:navigate', listener);
    return () => ipcRenderer.removeListener('app:navigate', listener);
  },
  /** 开机启动：读取系统登录项真实状态 / 应用设置 */
  getAutoLaunch: (): Promise<boolean> => invoke('app:get-auto-launch'),
  setAutoLaunch: (enabled: boolean): Promise<void> => invoke('app:set-auto-launch', enabled),

  /** 自动更新：状态流转（与主进程 updater.UpdateStatus 保持同构） */
  updater: {
    check: (): Promise<void> => invoke('update:check'),
    openInstaller: (): Promise<void> => invoke('update:open-installer'),
    onStatus: (callback: (status: UpdateStatus) => void): (() => void) => {
      const listener = (_event: unknown, status: UpdateStatus) => callback(status);
      ipcRenderer.on('update:status', listener);
      return () => ipcRenderer.removeListener('update:status', listener);
    },
    /** 菜单「检查更新」触发（导航到设置页后由设置页响应） */
    onCheckRequested: (callback: () => void): (() => void) => {
      const listener = () => callback();
      ipcRenderer.on('update:check-requested', listener);
      return () => ipcRenderer.removeListener('update:check-requested', listener);
    },
  },

  platforms: {
    list: (): Promise<PlatformMeta[]> => invoke('platform:list'),
    createQr: (platform: string, channel?: string): Promise<QrLoginTicket> =>
      invoke('platform:create-qr', platform, channel),
    checkQr: (platform: string, key: string): Promise<QrLoginResult> =>
      invoke('platform:check-qr', platform, key),
    /** 网页登录：主进程打开登录窗口，成功后返回账号；用户取消返回 null */
    beginWebLogin: (platform: string): Promise<PlatformAccount | null> =>
      invoke('platform:begin-web-login', platform),
    /** 发送短信验证码（手机号短信登录平台） */
    sendSmsCode: (platform: string, phone: string): Promise<void> =>
      invoke('platform:send-sms-code', platform, phone),
    /** 手机号 + 短信验证码登录：成功后返回账号 */
    smsLogin: (platform: string, phone: string, code: string): Promise<PlatformAccount | null> =>
      invoke('platform:sms-login', platform, phone, code),
    loginStatus: (platform: string): Promise<PlatformAccount | null> =>
      invoke('platform:login-status', platform),
    /** 是否存有凭证（不校验有效性）：区分「从未登录」与「曾登录但凭证失效」 */
    hasCredential: (platform: string): Promise<boolean> =>
      invoke('platform:has-credential', platform),
    logout: (platform: string): Promise<void> => invoke('platform:logout', platform),
    /** 歌单列表（force=true 手动强制刷新，受限流阈值约束） */
    userPlaylists: (
      platform: string,
      force?: boolean,
    ): Promise<PlaylistFetchResult<PlatformPlaylist[]>> =>
      invoke('platform:user-playlists', platform, force === true),
    /** 歌单列表分页（滚动加载：offset 从 0 起，limit ≤200；force 强制重新验证，silent 限流时静默） */
    userPlaylistsPage: (
      platform: string,
      offset: number,
      limit: number,
      force?: boolean,
      silent?: boolean,
    ): Promise<PagedFetchResult<PlatformPlaylist>> =>
      invoke(
        'platform:user-playlists-page',
        platform,
        offset,
        limit,
        force === true,
        silent === true,
      ),
    /** 歌单歌曲（force=true 手动强制刷新） */
    playlistSongs: (
      platform: string,
      playlistId: string,
      force?: boolean,
    ): Promise<PlaylistFetchResult<PlatformSong[]>> =>
      invoke('platform:playlist-songs', platform, playlistId, force === true),
    /** 歌单歌曲分页（滚动加载：offset 从 0 起，limit ≤200；force 强制重新验证，silent 限流时静默） */
    playlistSongsPage: (
      platform: string,
      playlistId: string,
      offset: number,
      limit: number,
      force?: boolean,
      silent?: boolean,
    ): Promise<PagedFetchResult<PlatformSong>> =>
      invoke(
        'platform:playlist-songs-page',
        platform,
        playlistId,
        offset,
        limit,
        force === true,
        silent === true,
      ),
    /** 歌单列表后台重新验证完成（缓存兜底后逐行 diff 更新，按 platform 过滤） */
    onPlaylistsRefreshed: (
      callback: (event: PlaylistRefreshEvent<PlatformPlaylist[]>) => void,
    ): (() => void) => {
      const listener = (_event: unknown, event: PlaylistRefreshEvent<PlatformPlaylist[]>) =>
        callback(event);
      ipcRenderer.on('playlist:list-refreshed', listener);
      return () => ipcRenderer.removeListener('playlist:list-refreshed', listener);
    },
    /** 歌单歌曲后台重新验证完成（按 platform + playlistId 过滤） */
    onSongsRefreshed: (
      callback: (event: PlaylistRefreshEvent<PlatformSong[]>) => void,
    ): (() => void) => {
      const listener = (_event: unknown, event: PlaylistRefreshEvent<PlatformSong[]>) =>
        callback(event);
      ipcRenderer.on('playlist:songs-refreshed', listener);
      return () => ipcRenderer.removeListener('playlist:songs-refreshed', listener);
    },
    /** 平台歌曲搜索（limit 单页条数；page 从 1 起，滚动分页加载下一页） */
    searchSongs: (
      platform: string,
      keyword: string,
      limit?: number,
      page?: number,
    ): Promise<PlatformSong[]> => invoke('platform:search-songs', platform, keyword, limit, page),
    renamePlaylist: (platform: string, playlistId: string, name: string): Promise<void> =>
      invoke('platform:playlist-rename', platform, playlistId, name),
    createPlaylist: (platform: string, name: string): Promise<string> =>
      invoke('platform:playlist-create', platform, name),
    deletePlaylist: (platform: string, playlistId: string): Promise<void> =>
      invoke('platform:playlist-delete', platform, playlistId),
    addSongsToPlaylist: (platform: string, playlistId: string, songIds: string[]): Promise<void> =>
      invoke('platform:playlist-add-songs', platform, playlistId, songIds),
    removeSongsFromPlaylist: (
      platform: string,
      playlistId: string,
      songIds: string[],
    ): Promise<void> => invoke('platform:playlist-remove-songs', platform, playlistId, songIds),
    syncPlaylist: (
      platform: string,
      req: {
        taskId: string;
        queries: MatchQuery[];
        playlistName: string;
        autoNameDate?: string;
        batchSize?: number;
        /** 重新执行时复用上次已匹配结果（dupKey -> songId），命中后跳过搜索 */
        reuseMatches?: Array<{ key: string; songId: string; matchedSong?: SyncMatchedResource }>;
        /** 来源本地歌单 id：同步建单成功后登记反向关联（本地列表点亮平台 logo） */
        sourceLocalPlaylistId?: string;
        /** 优先尝试服务端导入（仅目标平台支持时生效）：失败自动回落本地匹配 */
        serverImport?: boolean;
        /** 来源歌单分享链接：目标支持链接导入（如酷狗）时优先走链接导入 */
        sourcePlaylistUrl?: string;
      },
    ): Promise<{ taskId: string; report: SyncReport }> =>
      invoke('platform:sync-playlist', platform, req),
    confirmSync: (
      platform: string,
      taskId: string,
      selections: SyncSelection[],
    ): Promise<SyncReport> => invoke('platform:confirm-sync', platform, taskId, selections),
    /** 同名歌单冲突决策：reuse 增量更新到已有歌单 / new 按建议名新建 */
    confirmPlaylistConflict: (
      platform: string,
      taskId: string,
      decision: PlaylistConflictDecision,
    ): Promise<SyncReport> =>
      invoke('platform:confirm-playlist-conflict', platform, taskId, decision),
    cancelSync: (taskId: string): Promise<void> => invoke('platform:cancel-sync', taskId),
    /** 查询主进程当前待确认的同步会话（刷新后恢复确认窗口用） */
    listPendingConfirms: (): Promise<PendingConfirmInfo[]> => invoke('platform:pending-confirm'),
    /** 停止运行中的同步任务（已完成部分保留） */
    stopSync: (taskId: string): Promise<void> => invoke('platform:stop-sync', taskId),
    /** 请求跳过当前正在处理的歌曲，从下一首继续 */
    skipSync: (taskId: string): Promise<void> => invoke('platform:skip-sync', taskId),
    onSyncProgress: (callback: (progress: SyncProgress) => void): (() => void) => {
      const listener = (_event: unknown, progress: SyncProgress) => callback(progress);
      ipcRenderer.on('sync:progress', listener);
      return () => ipcRenderer.removeListener('sync:progress', listener);
    },
    /** 逐首处理明细（任务详情清单实时更新） */
    onSyncStep: (callback: (step: SyncStep) => void): (() => void) => {
      const listener = (_event: unknown, step: SyncStep) => callback(step);
      ipcRenderer.on('sync:step', listener);
      return () => ipcRenderer.removeListener('sync:step', listener);
    },
    /** 服务端导入轮询进度（已等待时间 + 上游原样进度文本） */
    onServerImportPoll: (callback: (poll: ServerImportPoll) => void): (() => void) => {
      const listener = (_event: unknown, poll: ServerImportPoll) => callback(poll);
      ipcRenderer.on('sync:server-import-poll', listener);
      return () => ipcRenderer.removeListener('sync:server-import-poll', listener);
    },
    /** 账号状态变化（凭证保活续期/失效清除）时由主进程广播，渲染层重新查询该平台 */
    onAccountsChanged: (callback: (platform: string) => void): (() => void) => {
      const listener = (_event: unknown, platform: string) => callback(platform);
      ipcRenderer.on('accounts:changed', listener);
      return () => ipcRenderer.removeListener('accounts:changed', listener);
    },
  },

  syncHistory: {
    list: (): Promise<SyncTaskRecord[]> => invoke('sync-history:list'),
    upsert: (task: SyncTaskRecord): Promise<void> => invoke('sync-history:upsert', task),
    remove: (id: string): Promise<void> => invoke('sync-history:remove', id),
    clear: (): Promise<void> => invoke('sync-history:clear'),
    /** 主进程执行中定期落库后广播任务快照（含恢复执行），渲染层据此实时刷新界面 */
    onTaskUpdated: (callback: (task: SyncTaskRecord) => void): (() => void) => {
      const listener = (_event: unknown, task: SyncTaskRecord) => callback(task);
      ipcRenderer.on('sync-history:task-updated', listener);
      return () => ipcRenderer.removeListener('sync-history:task-updated', listener);
    },
  },

  settings: {
    getAll: (): Promise<Record<string, string | number | boolean>> => invoke('settings:get-all'),
    get: (key: string, fallback: string | number | boolean): Promise<string | number | boolean> =>
      invoke('settings:get', key, fallback),
    set: (key: string, value: string | number | boolean): Promise<void> =>
      invoke('settings:set', key, value),
  },

  mappings: {
    stats: (): Promise<Array<{ platform: string; count: number; confirmed: number }>> =>
      invoke('mappings:stats'),
    clear: (platform: string): Promise<void> => invoke('mappings:clear', platform),
  },

  /** 百科查询：点击歌手/专辑名弹出百科面板 */
  encyclopedia: {
    lookup: (query: EncyclopediaQuery): Promise<EncyclopediaLookupResult> =>
      invoke('encyclopedia:lookup', query),
    confirm: (req: EncyclopediaConfirmRequest): Promise<void> =>
      invoke('encyclopedia:confirm', req),
  },

  /** 歌曲详情补充：歌词/发行时间/平台跳转（失败静默返回 null，详情卡保持本地信息） */
  songDetail: {
    lookup: (request: SongDetailRequest): Promise<SongDetailData | null> =>
      invoke('song-detail:lookup', request),
  },

  /** 清空歌单/歌曲本地缓存（危险区操作，返回删除行数） */
  cache: {
    clear: (): Promise<{ playlists: number; songs: number }> => invoke('cache:clear'),
  },

  localPlaylists: {
    list: (): Promise<LocalPlaylist[]> => invoke('local-playlist:list'),
    create: (
      name: string,
      songs: Array<{
        title: string;
        artist: string;
        album?: string;
        durationMs?: number;
        coverUrl?: string;
      }>,
    ): Promise<LocalPlaylist | null> => invoke('local-playlist:create', name, songs),
    rename: (id: string, name: string): Promise<void> => invoke('local-playlist:rename', id, name),
    delete: (id: string): Promise<void> => invoke('local-playlist:delete', id),
    songs: (id: string): Promise<LocalPlaylistSong[]> => invoke('local-playlist:songs', id),
    addSongs: (
      id: string,
      songs: Array<{
        title: string;
        artist: string;
        album?: string;
        durationMs?: number;
        coverUrl?: string;
      }>,
    ): Promise<void> => invoke('local-playlist:add-songs', id, songs),
    removeSongs: (id: string, positions: number[]): Promise<void> =>
      invoke('local-playlist:remove-songs', id, positions),
    /** 百科纠偏回写：把确认的歌手/专辑 id 合并后的完整次级标识覆盖写回 */
    updateSongIdentifiers: (
      id: string,
      songId: number,
      identifiers: PlatformSongIdentifiers,
    ): Promise<void> => invoke('local-playlist:update-song-identifiers', id, songId, identifiers),
    /** 平台歌单整单导出为本地歌单（保留平台 id 与次级唯一标识） */
    importPlatformPlaylist: (
      platform: string,
      playlist: PlatformPlaylist,
      targetId?: string,
    ): Promise<LocalPlaylistSyncResult | null> =>
      invoke('local-playlist:import-platform', platform, playlist, targetId),
    /** 主进程写入本地歌单后广播，渲染层据此刷新列表 */
    onChanged: (callback: () => void): (() => void) => {
      const listener = () => callback();
      ipcRenderer.on('local-playlist:changed', listener);
      return () => ipcRenderer.removeListener('local-playlist:changed', listener);
    },
  },
};

contextBridge.exposeInMainWorld('electronAPI', api);

export type ElectronAPI = typeof api;
