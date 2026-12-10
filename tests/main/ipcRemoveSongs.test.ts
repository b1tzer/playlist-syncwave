import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// electron 与数据库依赖在 IPC 模块加载前替换，避免真实 Electron 环境
const electronMock = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => electronMock.userData,
    getVersion: () => '0.1.0-test',
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      electronMock.handlers.set(channel, fn);
    },
  },
  BrowserWindow: class {},
  Notification: class {},
  session: {},
}));

const state = vi.hoisted(() => ({
  store: null as unknown,
  credential: 'cred-1' as string | null,
  adapter: null as unknown,
  markStaleSongs: null as unknown,
  markStalePlaylists: null as unknown,
}));

vi.mock('../../src/main/appDatabase', () => ({
  getDatabase: () => ({
    localPlaylists: state.store,
    playlistCache: {
      listPlaylists: () => ({ list: [], updatedAt: 0 }),
      listSongs: () => ({ songs: [], updatedAt: 0 }),
      markStaleSongs: state.markStaleSongs,
      markStalePlaylists: state.markStalePlaylists,
    },
    settings: { get: (_key: string, fallback: unknown) => fallback },
  }),
}));

vi.mock('../../src/main/syncHistoryService', () => ({
  clearSyncTasks: vi.fn(),
  listSyncTasks: vi.fn(() => []),
  reconcileStaleRunningTasks: vi.fn(() => 0),
  removeSyncTask: vi.fn(),
  upsertSyncTask: vi.fn(),
}));

vi.mock('../../src/main/broadcast', () => ({
  broadcastPlaylistRefresh: vi.fn(),
}));

vi.mock('../../src/main/localPlaylistImportService', () => ({
  importPlatformPlaylistToLocal: vi.fn(),
}));

vi.mock('../../src/main/platformRegistry', () => ({
  getPlatform: vi.fn(() => ({ getCredential: () => state.credential })),
  resolveAdapter: vi.fn(async () => state.adapter),
  listPlatforms: vi.fn(() => []),
}));

vi.mock('../../src/main/services', () => ({
  playlistCache: {},
  playlistCacheStore: {
    markStaleSongs: (...args: unknown[]) =>
      (state.markStaleSongs as (...a: unknown[]) => unknown)(...args),
    markStalePlaylists: (...args: unknown[]) =>
      (state.markStalePlaylists as (...a: unknown[]) => unknown)(...args),
  },
}));

vi.mock('../../src/main/keepAliveService', () => ({
  broadcastAccountsChanged: vi.fn(),
}));

vi.mock('../../src/main/webLoginService', () => ({
  beginOAuthLogin: vi.fn(),
  beginWebLogin: vi.fn(),
}));

vi.mock('../../src/main/loginStatusCache', () => ({
  clearCachedLoginStatus: vi.fn(),
  getCachedLoginStatus: vi.fn(() => null),
  setCachedLoginStatus: vi.fn(),
}));

import { createLocalPlaylistStore } from '../../src/main/localPlaylistStore';
import { registerDataIpc } from '../../src/main/ipc/dataIpc';
import { registerPlatformIpc } from '../../src/main/ipc/platformIpc';
import { logCenter } from '../../src/main/logging/logCenter';

const userData = mkdtempSync(join(tmpdir(), 'ipc-remove-songs-'));
const db = new Database(':memory:');
const store = createLocalPlaylistStore(db);
state.store = store;
state.markStaleSongs = vi.fn();
state.markStalePlaylists = vi.fn();
state.adapter = { removeSongsFromPlaylist: vi.fn().mockResolvedValue(undefined) };

const handler = (channel: string) => {
  const fn = electronMock.handlers.get(channel);
  if (!fn) throw new Error(`未注册 IPC 通道：${channel}`);
  return fn;
};

beforeAll(() => {
  electronMock.userData = userData;
  logCenter.init();
  registerDataIpc();
  registerPlatformIpc();
});

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

beforeEach(() => {
  db.exec('DELETE FROM local_playlist_songs; DELETE FROM local_playlists; DELETE FROM local_playlist_sources');
  vi.clearAllMocks();
  state.credential = 'cred-1';
});

describe('IPC — 批量删除歌曲', () => {
  it('local-playlist:remove-songs：按序号删除并重排剩余歌曲', async () => {
    const id = 'pl-1';
    store.create(id, '歌单', '2026-01-01T00:00:00.000Z');
    store.upsertSongs(
      id,
      [
        { title: '歌一', artist: '歌手', sourceSongId: 's1' },
        { title: '歌二', artist: '歌手', sourceSongId: 's2' },
        { title: '歌三', artist: '歌手', sourceSongId: 's3' },
      ],
      'netease',
      '2026-01-01T00:00:00.000Z',
    );
    await handler('local-playlist:remove-songs')({}, id, [1]);
    const songs = store.songs(id);
    expect(songs.map((s) => s.title)).toEqual(['歌一', '歌三']);
    expect(songs.map((s) => s.id)).toEqual([0, 1]);
  });

  it('local-playlist:remove-songs：非法序号列表抛错', async () => {
    await expect(handler('local-playlist:remove-songs')({}, 'pl-1', ['a'])).rejects.toThrow(
      '无效的歌曲序号列表',
    );
    await expect(handler('local-playlist:remove-songs')({}, 'pl-1', [])).rejects.toThrow(
      '无效的歌曲序号列表',
    );
  });

  it('platform:playlist-remove-songs：调适配器删除并标记缓存过期', async () => {
    const adapter = state.adapter as { removeSongsFromPlaylist: ReturnType<typeof vi.fn> };
    await handler('platform:playlist-remove-songs')({}, 'spotify', 'pl-1', ['t1', 't2']);
    expect(adapter.removeSongsFromPlaylist).toHaveBeenCalledWith('cred-1', 'pl-1', ['t1', 't2']);
    expect(state.markStaleSongs).toHaveBeenCalledWith('spotify', 'pl-1');
    expect(state.markStalePlaylists).toHaveBeenCalledWith('spotify');
  });

  it('platform:playlist-remove-songs：非数组 songIds 抛错，未登录抛错', async () => {
    await expect(
      handler('platform:playlist-remove-songs')({}, 'spotify', 'pl-1', 't1'),
    ).rejects.toThrow('无效的歌曲列表');
    state.credential = null;
    await expect(
      handler('platform:playlist-remove-songs')({}, 'spotify', 'pl-1', ['t1']),
    ).rejects.toThrow('尚未登录');
  });
});
