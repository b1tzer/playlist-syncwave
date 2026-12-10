import { vi } from 'vitest';
import type { ElectronAPI } from '../../../src/preload/index';

/**
 * 渲染层测试统一 mock：挂载到 window.electronAPI。
 * 提供常用 API 的默认 vi.fn（resolve 空值/undefined），各测试可自行
 * mockResolvedValue/mockImplementation 覆盖；断言的调用点经返回值引用。
 */
export function installMockElectronAPI(
  opts: {
    initialSettings?: { language: string; theme?: string };
    platform?: string;
  } = {},
): ElectronAPI {
  const api = {
    platform: opts.platform ?? 'darwin',
    initialSettings: opts.initialSettings ?? { language: 'zh-CN', theme: 'dark' },
    log: vi.fn(),
    onNavigate: vi.fn(() => () => {}),
    platforms: {
      stopSync: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([]),
      loginStatus: vi.fn().mockResolvedValue(null),
      hasCredential: vi.fn().mockResolvedValue(false),
      listPendingConfirms: vi.fn().mockResolvedValue([]),
      syncPlaylist: vi.fn().mockResolvedValue(undefined),
      userPlaylistsPage: vi
        .fn()
        .mockResolvedValue({ items: [], total: 0, fromCache: false }),
      playlistSongsPage: vi
        .fn()
        .mockResolvedValue({ items: [], total: 0, fromCache: false }),
      playlistSongs: vi.fn().mockResolvedValue({ data: [], fromCache: false }),
      searchSongs: vi.fn().mockResolvedValue([]),
      onSyncProgress: vi.fn(() => () => {}),
      onSyncStep: vi.fn(() => () => {}),
      onServerImportPoll: vi.fn(() => () => {}),
      onAccountsChanged: vi.fn(() => () => {}),
      onPlaylistsRefreshed: vi.fn(() => () => {}),
      onSongsRefreshed: vi.fn(() => () => {}),
    },
    syncHistory: {
      list: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
      onTaskUpdated: vi.fn(() => () => {}),
    },
    localPlaylists: {
      list: vi.fn().mockResolvedValue([]),
      onChanged: vi.fn(() => () => {}),
    },
    settings: {
      get: vi.fn().mockResolvedValue(undefined),
      getAll: vi.fn().mockResolvedValue({}),
      set: vi.fn().mockResolvedValue(undefined),
    },
    updater: {
      onStatus: vi.fn(() => () => {}),
      onCheckRequested: vi.fn(() => () => {}),
    },
  } as unknown as ElectronAPI;

  (window as unknown as { electronAPI: unknown }).electronAPI = api;
  return api;
}
