import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  credential: 'token' as string | null,
  songs: [] as Array<Record<string, unknown>>,
  store: null as unknown,
}));

vi.mock('../../src/main/appDatabase', () => ({
  getDatabase: () => ({
    localPlaylists: state.store,
    playlistCache: {
      listPlaylists: () => ({ list: [], updatedAt: 0 }),
      listSongs: () => ({ songs: [], updatedAt: 0 }),
    },
  }),
}));

vi.mock('../../src/main/platformRegistry', () => ({
  getPlatform: vi.fn(() => ({ getCredential: () => state.credential })),
  resolveAdapter: vi.fn(async () => ({
    getPlaylistSongs: async () => state.songs,
  })),
}));

import { createLocalPlaylistStore } from '../../src/main/localPlaylistStore';
import { importPlatformPlaylistToLocal } from '../../src/main/localPlaylistImportService';

const db = new Database(':memory:');
const store = createLocalPlaylistStore(db);
state.store = store;

describe('importPlatformPlaylistToLocal — 真实落库端到端', () => {
  beforeEach(() => {
    db.exec('DELETE FROM local_playlist_songs; DELETE FROM local_playlists; DELETE FROM local_playlist_sources');
    state.credential = 'token';
    state.songs = [];
  });

  it('多首定序歌曲导出后顺序与数量与平台一致', async () => {
    state.songs = [
      { id: 's1', title: '歌一', artist: '歌手 A', identifiers: { albumId: 'a1' } },
      { id: 's2', title: '歌二', artist: '歌手 B' },
      { id: 's3', title: '歌三', artist: '歌手 C', coverUrl: 'https://p1.example/s3.jpg' },
    ];
    const result = await importPlatformPlaylistToLocal('netease', {
      id: 'p-1',
      name: '我的歌单',
      coverUrl: 'https://p1.example/cover.jpg',
    });
    expect(result.created).toBe(true);
    expect(result.added).toBe(3);
    const songs = store.songs(result.playlist.id);
    expect(songs.map((s) => s.title)).toEqual(['歌一', '歌二', '歌三']);
    expect(songs.map((s) => s.sourceSongId)).toEqual(['s1', 's2', 's3']);
    expect(songs[0].identifiers).toEqual({ albumId: 'a1' });
    expect(result.playlist.coverUrl).toBe('https://p1.example/cover.jpg');
  });

  it('无登录凭证时抛错且不建单', async () => {
    state.credential = null;
    await expect(
      importPlatformPlaylistToLocal('netease', { id: 'p-1', name: '我的歌单' }),
    ).rejects.toThrow('未登录');
    expect(store.list()).toHaveLength(0);
  });
});
