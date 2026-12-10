import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { createLocalPlaylistStore } from '../../src/main/localPlaylistStore';

const song = (title: string, artist = '') => ({ title, artist });

describe('localPlaylistStore — 本地歌单存储', () => {
  let store: ReturnType<typeof createLocalPlaylistStore>;

  beforeEach(() => {
    store = createLocalPlaylistStore(new Database(':memory:'));
  });

  it('创建后可列出（按更新时间倒序），songCount 正确', () => {
    store.create('a', 'A 歌单', '2024-01-01T00:00:00.000Z');
    store.create('b', 'B 歌单', '2024-01-02T00:00:00.000Z');
    store.replaceSongs(
      'a',
      [song('晴天', '周杰伦'), song('稻香', '周杰伦')],
      '2024-01-03T00:00:00.000Z',
    );
    const list = store.list();
    expect(list.map((p) => p.id)).toEqual(['a', 'b']);
    expect(list[0].songCount).toBe(2);
    expect(list[1].songCount).toBe(0);
  });

  it('整单替换写入：旧歌曲被覆盖，位置重排', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.replaceSongs('a', [song('1'), song('2'), song('3')], '2024-01-02T00:00:00.000Z');
    store.replaceSongs('a', [song('4')], '2024-01-03T00:00:00.000Z');
    const songs = store.songs('a');
    expect(songs.map((s) => s.title)).toEqual(['4']);
    expect(store.get('a')?.songCount).toBe(1);
  });

  it('追加歌曲：追加在末尾且位置连续', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.replaceSongs('a', [song('1'), song('2')], '2024-01-02T00:00:00.000Z');
    store.addSongs('a', [song('3'), song('4')], '2024-01-03T00:00:00.000Z');
    expect(store.songs('a').map((s) => s.title)).toEqual(['1', '2', '3', '4']);
  });

  it('移除歌曲：按位置删除后剩余歌曲重排连续', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.replaceSongs(
      'a',
      [song('1'), song('2'), song('3'), song('4')],
      '2024-01-02T00:00:00.000Z',
    );
    store.removeSongs('a', [1], '2024-01-03T00:00:00.000Z');
    expect(store.songs('a').map((s) => s.title)).toEqual(['1', '3', '4']);
    store.removeSongs('a', [0, 2], '2024-01-04T00:00:00.000Z');
    expect(store.songs('a').map((s) => s.title)).toEqual(['3']);
  });

  it('删除歌单：歌单与歌曲一并清除', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.replaceSongs('a', [song('1')], '2024-01-02T00:00:00.000Z');
    store.remove('a');
    expect(store.list()).toHaveLength(0);
    expect(store.songs('a')).toHaveLength(0);
  });

  it('重命名生效且更新时间刷新', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.rename('a', '新名字', '2024-01-05T00:00:00.000Z');
    const p = store.get('a');
    expect(p?.name).toBe('新名字');
    expect(p?.updatedAt).toBe('2024-01-05T00:00:00.000Z');
  });

  it('歌曲可选字段（歌手/专辑/时长）往返保持', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.replaceSongs(
      'a',
      [{ title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000 }],
      '2024-01-02T00:00:00.000Z',
    );
    const s = store.songs('a')[0];
    expect(s.title).toBe('晴天');
    expect(s.artist).toBe('周杰伦');
    expect(s.album).toBe('叶惠美');
    expect(s.durationMs).toBe(269000);
  });

  it('平台导出歌单：来源定位与歌曲唯一标识完整往返', () => {
    store.create('x', '网易云歌单', '2024-01-01T00:00:00.000Z', {
      platform: 'netease',
      playlistId: '12345',
      webUrl: 'https://music.163.com/#/playlist?id=12345',
      ownerId: 'u-1',
      extraIds: { sourceType: 'created' },
    });
    store.replaceSongs(
      'x',
      [
        {
          title: '晴天',
          artist: '周杰伦',
          sourcePlatform: 'netease',
          sourceSongId: '186016',
          identifiers: { albumId: '14415', aliases: ['晴天（Live）'] },
        },
      ],
      '2024-01-02T00:00:00.000Z',
    );
    expect(store.get('x')?.origin).toEqual({
      platform: 'netease',
      playlistId: '12345',
      webUrl: 'https://music.163.com/#/playlist?id=12345',
      appUrl: undefined,
      ownerId: 'u-1',
      extraIds: { sourceType: 'created' },
    });
    expect(store.songs('x')[0]).toMatchObject({
      sourcePlatform: 'netease',
      sourceSongId: '186016',
      identifiers: { albumId: '14415', aliases: ['晴天（Live）'] },
    });
  });

  it('封面：歌单与歌曲封面往返保持，setCoverIfEmpty 不覆盖已有封面', () => {
    store.create('x', '有封面的歌单', '2024-01-01T00:00:00.000Z', {
      platform: 'netease',
      playlistId: '123',
      coverUrl: 'https://p1.example/cover.jpg',
    });
    store.replaceSongs(
      'x',
      [
        {
          title: '晴天',
          artist: '周杰伦',
          coverUrl: 'https://p1.example/song.jpg',
        },
      ],
      '2024-01-02T00:00:00.000Z',
    );
    expect(store.get('x')?.coverUrl).toBe('https://p1.example/cover.jpg');
    expect(store.get('x')?.coverSource).toBe('platform');
    expect(store.songs('x')[0].coverUrl).toBe('https://p1.example/song.jpg');
    store.setCoverIfEmpty('x', 'https://p2.example/other.jpg', 'song', '2024-01-03T00:00:00.000Z');
    expect(store.get('x')?.coverUrl).toBe('https://p1.example/cover.jpg');

    store.create('y', '手工歌单', '2024-01-01T00:00:00.000Z');
    store.setCoverIfEmpty(
      'y',
      'https://p2.example/derived.jpg',
      'song',
      '2024-01-03T00:00:00.000Z',
    );
    expect(store.get('y')?.coverUrl).toBe('https://p2.example/derived.jpg');
    expect(store.get('y')?.coverSource).toBe('song');
  });

  it('多来源与幂等增量同步：同名来源不重复建单，重复歌曲原地更新，新歌追加', () => {
    store.create('x', '合并歌单', '2024-01-01T00:00:00.000Z');
    store.addOrUpdateSource(
      'x',
      { platform: 'netease', playlistId: 'p1', webUrl: 'https://music.163.com/#/playlist?id=p1' },
      '2024-01-01T00:00:00.000Z',
    );
    expect(store.findBySource('netease', 'p1')).toBe('x');
    expect(store.listSources('x')).toHaveLength(1);

    const first = store.upsertSongs(
      'x',
      [
        { title: '晴天', artist: '周杰伦', sourceSongId: 's1' },
        { title: '稻香', artist: '周杰伦', sourceSongId: 's2' },
      ],
      'netease',
      '2024-01-02T00:00:00.000Z',
    );
    expect(first).toEqual({ added: 2, updated: 0 });

    store.addOrUpdateSource(
      'x',
      { platform: 'qqmusic', playlistId: 'p2' },
      '2024-01-03T00:00:00.000Z',
    );
    const second = store.upsertSongs(
      'x',
      [
        { title: '晴天（修正）', artist: '周杰伦', sourceSongId: 's1' },
        { title: '青花瓷', artist: '周杰伦', sourceSongId: 's3' },
      ],
      'qqmusic',
      '2024-01-03T00:00:00.000Z',
    );
    expect(second).toEqual({ added: 2, updated: 0 });
    expect(store.findBySource('qqmusic', 'p2')).toBe('x');
    expect(
      store
        .get('x')
        ?.sources?.map((s) => s.platform)
        .sort(),
    ).toEqual(['netease', 'qqmusic']);

    const repeat = store.upsertSongs(
      'x',
      [
        { title: '晴天（再修正）', artist: '周杰伦', sourceSongId: 's1' },
        { title: '稻香', artist: '周杰伦', sourceSongId: 's2' },
      ],
      'netease',
      '2024-01-04T00:00:00.000Z',
    );
    expect(repeat).toEqual({ added: 0, updated: 1 });
    const songs = store.songs('x');
    expect(songs).toHaveLength(4);
    expect(songs.find((s) => s.sourceSongId === 's1')?.title).toBe('晴天（再修正）');
    expect(
      songs.find((s) => s.sourcePlatform === 'qqmusic' && s.sourceSongId === 's1')?.title,
    ).toBe('晴天（修正）');
  });

  it('增量写入：内容完全不变的重复歌曲不计 updated', () => {
    store.create('x', '歌单', '2024-01-01T00:00:00.000Z');
    store.upsertSongs(
      'x',
      [
        { title: '晴天', artist: '周杰伦', sourceSongId: 's1' },
        { title: '稻香', artist: '周杰伦', sourceSongId: 's2' },
      ],
      'netease',
      '2024-01-02T00:00:00.000Z',
    );
    const repeat = store.upsertSongs(
      'x',
      [
        { title: '晴天', artist: '周杰伦', sourceSongId: 's1' },
        { title: '稻香', artist: '周杰伦', sourceSongId: 's2' },
      ],
      'netease',
      '2024-01-03T00:00:00.000Z',
    );
    expect(repeat).toEqual({ added: 0, updated: 0 });
    expect(store.songs('x')).toHaveLength(2);
  });

  it('一个平台歌单只归属一个本地歌单：重复登记到别处视为改派', () => {
    store.create('a', 'A', '2024-01-01T00:00:00.000Z');
    store.create('b', 'B', '2024-01-01T00:00:00.000Z');
    store.addOrUpdateSource(
      'a',
      { platform: 'netease', playlistId: 'n1' },
      '2024-01-02T00:00:00.000Z',
    );
    expect(store.findBySource('netease', 'n1')).toBe('a');
    store.addOrUpdateSource(
      'b',
      { platform: 'netease', playlistId: 'n1' },
      '2024-01-03T00:00:00.000Z',
    );
    expect(store.findBySource('netease', 'n1')).toBe('b');
    expect(store.listSources('a')).toHaveLength(0);
    expect(store.listSources('b')).toHaveLength(1);
  });

  it('linkSyncTarget：同步到平台后登记反向关联，不改本地歌单的来源/封面列', () => {
    store.create('x', '手工歌单', '2024-01-01T00:00:00.000Z');
    store.setCoverIfEmpty('x', 'https://p1.example/song.jpg', 'song', '2024-01-01T00:00:00.000Z');
    store.linkSyncTarget('x', 'netease', 'n1', '2024-01-02T00:00:00.000Z');

    const p = store.get('x');
    // 反向关联可见：本地列表据此点亮平台 logo；v14 起带 role='target' 角色标记
    expect(p?.sources).toEqual([
      {
        platform: 'netease',
        playlistId: 'n1',
        lastSyncedAt: '2024-01-02T00:00:00.000Z',
        role: 'target',
      },
    ]);
    expect(store.listSources('x')).toHaveLength(1);
    expect(store.listSyncTargets('x')).toHaveLength(1);
    expect(store.listSyncTargets('x')[0].playlistId).toBe('n1');
    expect(store.findBySource('netease', 'n1')).toBe('x');
    // 本地歌单不是从平台导入：origin 与封面不受影响
    expect(p?.origin).toBeUndefined();
    expect(p?.coverUrl).toBe('https://p1.example/song.jpg');
    expect(p?.coverSource).toBe('song');

    // 同一本地歌单重复登记同一平台歌单：幂等覆盖时间戳，不产生重复行
    store.linkSyncTarget('x', 'netease', 'n1', '2024-01-03T00:00:00.000Z');
    expect(store.listSources('x')).toHaveLength(1);
    expect(store.get('x')?.sources?.[0].lastSyncedAt).toBe('2024-01-03T00:00:00.000Z');

    // 同一平台歌单改派到别的本地歌单：旧归属删除
    store.create('y', '另一个歌单', '2024-01-01T00:00:00.000Z');
    store.linkSyncTarget('y', 'netease', 'n1', '2024-01-04T00:00:00.000Z');
    expect(store.findBySource('netease', 'n1')).toBe('y');
    expect(store.listSources('x')).toHaveLength(0);
    expect(store.listSources('y')).toHaveLength(1);
  });

  it('removeSyncTarget：目标歌单在平台侧被删除后清理失效关系（不动来源行）', () => {
    store.create('z', '混合歌单', '2024-01-01T00:00:00.000Z');
    // 来源行：平台歌单导入（带富信息）
    store.addOrUpdateSource(
      'z',
      { platform: 'netease', playlistId: 'N1', webUrl: 'https://music.163.com/#/playlist?id=N1' },
      '2024-01-01T00:00:00.000Z',
    );
    // 目标行：同步到 QQ 建单
    store.linkSyncTarget('z', 'qqmusic', 'Q1', '2024-01-02T00:00:00.000Z');
    expect(store.listSyncTargets('z')).toHaveLength(1);

    store.removeSyncTarget('z', 'qqmusic', 'Q1');
    expect(store.listSyncTargets('z')).toHaveLength(0);
    // 来源行不受影响：本地歌单仍是平台导入副本
    expect(store.listSources('z')).toHaveLength(1);
    expect(store.listSources('z')[0]).toMatchObject({
      platform: 'netease',
      playlistId: 'N1',
      role: 'source',
    });
  });
});
