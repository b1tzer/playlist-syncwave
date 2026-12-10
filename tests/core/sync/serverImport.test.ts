import { describe, it, expect, vi } from 'vitest';
import {
  reconcileServerImport,
  runServerImport,
  syncWithOptionalServerImport,
} from '@core/sync/syncPlaylist';
import {
  SyncAbortedError,
  type ServerImportResult,
  type SyncOptions,
  type SyncReport,
  type SyncTarget,
} from '@core/models/sync';
import type { MatchQuery } from '@core/models/match';
import type { PlatformSong } from '@core/models/platform';

const song = (id: string, title: string, artist: string): PlatformSong => ({ id, title, artist });

const queries: MatchQuery[] = [
  { title: '晴天', artist: '周杰伦' },
  { title: '稻香', artist: '周杰伦' },
];

function makeTarget(overrides: Partial<SyncTarget> = {}): SyncTarget {
  return {
    searchSongs: vi.fn(async () => []),
    createPlaylist: vi.fn(async (name: string) => `pl-${name}`),
    addSongs: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('reconcileServerImport — 服务端导入逐首对账', () => {
  it('标题+歌手归一化命中（大小写/空白差异不敏感）', () => {
    const { items, failed } = reconcileServerImport(queries, [
      song('1', ' 晴天 ', '周杰伦'),
      song('2', '稻香', '周杰伦'),
    ]);
    expect(failed).toEqual([]);
    expect(items.map((i) => i.status)).toEqual(['matched', 'matched']);
    expect(items.map((i) => i.songId)).toEqual(['1', '2']);
  });

  it('歌手缺失时按标题命中', () => {
    const { items, failed } = reconcileServerImport([{ title: '晴天' }], [
      song('1', '晴天', '周杰伦'),
    ]);
    expect(failed).toEqual([]);
    expect(items[0].status).toBe('matched');
  });

  it('同一平台歌曲只消费一次：重复输入第二首记 skipped，不进 failed', () => {
    const { items, failed, skippedDuplicate, leftoverSongIds } = reconcileServerImport(
      [
        { title: '晴天', artist: '周杰伦' },
        { title: '晴天', artist: '周杰伦' },
      ],
      [song('1', '晴天', '周杰伦')],
    );
    expect(items.map((i) => i.status)).toEqual(['matched', 'skipped']);
    expect(failed).toEqual([]);
    expect(skippedDuplicate).toBe(1);
    expect(leftoverSongIds).toEqual([]);
    expect(items[1].message).toContain('重复');
  });

  it('歌单里未被任何输入命中的歌曲记为 leftover，供清理错配用', () => {
    const { items, failed, leftoverSongIds } = reconcileServerImport(queries, [
      song('1', '晴天', '周杰伦'),
      song('2', '稻香', '周杰伦'),
      song('9', '不存在的存在', 'G.E.M.邓紫棋'),
    ]);
    expect(items.map((i) => i.status)).toEqual(['matched', 'matched']);
    expect(failed).toEqual([]);
    expect(leftoverSongIds).toEqual(['9']);
  });

  it('重复与真实缺失分开记：重复记 skipped，缺失记 no-match', () => {
    const { items, failed, skippedDuplicate } = reconcileServerImport(
      [
        { title: '晴天', artist: '周杰伦' },
        { title: '晴天', artist: '周杰伦' },
        { title: '稻香', artist: '周杰伦' },
      ],
      [song('1', '晴天', '周杰伦')],
    );
    expect(items.map((i) => i.status)).toEqual(['matched', 'skipped', 'failed']);
    expect(failed).toHaveLength(1);
    expect(failed[0].query.title).toBe('稻香');
    expect(skippedDuplicate).toBe(1);
  });

  it('未命中记 no-match，明细如实呈现', () => {
    const { items, failed } = reconcileServerImport(queries, [song('1', '晴天', '周杰伦')]);
    expect(items.map((i) => i.status)).toEqual(['matched', 'failed']);
    expect(failed[0].query.title).toBe('稻香');
    expect(failed[0].message).toContain('服务端未匹配');
  });
});

describe('runServerImport — 服务端导入执行', () => {
  it('成功：对账落库、映射缓存、检查点与进度回调齐全', async () => {
    const saveMapping = vi.fn();
    const onStep = vi.fn();
    const onProgress = vi.fn();
    const onCheckpoint = vi.fn();
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 2,
        songs: [song('1', '晴天', '周杰伦'), song('2', '稻香', '周杰伦')],
      })),
      saveMapping,
    });
    const options: SyncOptions = { onStep, onProgress, onCheckpoint };
    const report = await runServerImport(queries, '我的歌单', target, options);
    expect(report.status).toBe('done');
    expect(report.serverImport).toBe('server');
    expect(report.playlistId).toBe('p1');
    expect(report.added).toBe(2);
    expect(report.failed).toEqual([]);
    expect(report.items.map((i) => i.songId)).toEqual(['1', '2']);
    expect(saveMapping).toHaveBeenCalledTimes(2);
    expect(saveMapping).toHaveBeenCalledWith({ title: '晴天', artist: '周杰伦' }, '1');
    expect(onStep).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenCalledWith(1, 'adding');
    expect(onCheckpoint).toHaveBeenCalledWith({ stage: 'created', playlistId: 'p1', added: 0 });
    expect(onCheckpoint).toHaveBeenCalledWith({ stage: 'adding', playlistId: 'p1', added: 2 });
  });

  it('无服务端清单时拉取目标歌单对账', async () => {
    const listPlaylistSongs = vi.fn(async () => [song('1', '晴天', '周杰伦')]);
    const target = makeTarget({
      serverImport: vi.fn(async () => ({ playlistId: 'p1' })),
      listPlaylistSongs,
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(listPlaylistSongs).toHaveBeenCalledWith('p1');
    expect(report.added).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].query.title).toBe('稻香');
  });

  it('无清单无拉取能力：按全部成功计，明细标注未确认', async () => {
    const target = makeTarget({
      serverImport: vi.fn(async () => ({ playlistId: 'p1' })),
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(report.added).toBe(2);
    expect(report.items.every((i) => i.status === 'matched')).toBe(true);
    expect(report.items[0].message).toContain('未返回逐首明细');
  });

  it('服务端导入失败直接抛错（由编排层回落）', async () => {
    const target = makeTarget({
      serverImport: vi.fn(async () => {
        throw new Error('网易云：服务端导入超时');
      }),
    });
    await expect(runServerImport(queries, '我的歌单', target)).rejects.toThrow('服务端导入超时');
  });

  it('轮询进度回调透传给目标平台，改名成功记入报告', async () => {
    const onServerImportPoll = vi.fn();
    const serverImport = vi.fn(
      async (
        _name: string,
        _queries: MatchQuery[],
        onPoll?: (info: { elapsedMs: number; taskProcess?: string; status?: string }) => void,
      ): Promise<ServerImportResult> => {
        onPoll?.({ elapsedMs: 1234, taskProcess: '1个歌单导入成功！', status: 'COMPLETE' });
        return {
          playlistId: 'p1',
          matchedCount: 2,
          renamed: true,
          songs: [song('1', '晴天', '周杰伦'), song('2', '稻香', '周杰伦')],
        };
      },
    );
    const target = makeTarget({ serverImport });
    const report = await runServerImport(queries, '我的歌单', target, { onServerImportPoll });
    expect(serverImport).toHaveBeenCalledWith(
      '我的歌单',
      queries,
      expect.any(Function),
    );
    expect(onServerImportPoll).toHaveBeenCalledWith({
      elapsedMs: 1234,
      taskProcess: '1个歌单导入成功！',
      status: 'COMPLETE',
    });
    expect(report.serverImport).toBe('server');
    expect(report.serverImportRenamed).toBe(true);
  });

  it('改名失败记入报告（歌单仍建成，renamed 为 false）', async () => {
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 2,
        renamed: false,
        songs: [song('1', '晴天', '周杰伦'), song('2', '稻香', '周杰伦')],
      })),
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(report.serverImport).toBe('server');
    expect(report.serverImportRenamed).toBe(false);
    expect(report.playlistId).toBe('p1');
  });

  it('重复输入：报告记 skippedDuplicate，failed 只含真实缺失', async () => {
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦')],
      })),
    });
    const report = await runServerImport(
      [
        { title: '晴天', artist: '周杰伦' },
        { title: '晴天', artist: '周杰伦' },
        { title: '稻香', artist: '周杰伦' },
      ],
      '我的歌单',
      target,
    );
    expect(report.added).toBe(1);
    expect(report.skippedDuplicate).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].query.title).toBe('稻香');
    expect(report.items.map((i) => i.status)).toEqual(['matched', 'skipped', 'failed']);
  });

  it('服务端错配歌曲：对账后自动删掉，报告记 removed 数量', async () => {
    const removeSongs = vi.fn(async () => {});
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 2,
        songs: [
          song('1', '晴天', '周杰伦'),
          song('2', '稻香', '周杰伦'),
          song('9', '不存在的存在', 'G.E.M.邓紫棋'),
        ],
      })),
      removeSongs,
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(removeSongs).toHaveBeenCalledWith('p1', ['9']);
    expect(report.serverImportRemovedMismatch).toBe(1);
    expect(report.serverImportRemoveFailed).toBeUndefined();
    expect(report.failed).toEqual([]);
  });

  it('删错配歌曲失败：只记 warn，任务仍完成并标记 removeFailed', async () => {
    const removeSongs = vi.fn(async () => {
      throw new Error('删除失败');
    });
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦'), song('9', '不存在的存在', 'G.E.M.邓紫棋')],
      })),
      removeSongs,
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(report.status).toBe('done');
    expect(report.serverImportRemovedMismatch).toBeUndefined();
    expect(report.serverImportRemoveFailed).toBe(true);
  });

  it('目标平台不支持移除：错配歌曲留歌单，标记 removeFailed', async () => {
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦'), song('9', '不存在的存在', 'G.E.M.邓紫棋')],
      })),
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(report.status).toBe('done');
    expect(report.serverImportRemoveFailed).toBe(true);
  });

  it('本地搜索补齐：服务端漏掉的真歌被搜回并写入，失败清单随之缩小', async () => {
    const addSongs = vi.fn(async () => {});
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦')],
      })),
      searchSongs: vi.fn(async (keyword: string) =>
        keyword.includes('稻香') ? [song('2', '稻香', '周杰伦')] : [],
      ),
      addSongs,
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(addSongs).toHaveBeenCalledWith('p1', ['2']);
    expect(report.added).toBe(2);
    expect(report.failed).toEqual([]);
    expect(report.serverImportSupplemented).toBe(1);
    expect(report.items.map((i) => i.status)).toEqual(['matched', 'matched']);
    expect(report.items[1].message).toBe('本地搜索补齐');
  });

  it('本地搜索补齐：编造的歌搜不到，仍留在失败清单，不多写歌', async () => {
    const addSongs = vi.fn(async () => {});
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦')],
      })),
      searchSongs: vi.fn(async () => []),
      addSongs,
    });
    const report = await runServerImport(
      [{ title: '晴天', artist: '周杰伦' }, { title: '根本不存在的歌名', artist: '虚构艺人' }],
      '我的歌单',
      target,
    );
    expect(addSongs).not.toHaveBeenCalled();
    expect(report.added).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.serverImportSupplemented).toBeUndefined();
  });

  it('本地搜索补齐：补到的歌已在歌单里，不再重复写入，记 skipped', async () => {
    const addSongs = vi.fn(async () => {});
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦')],
      })),
      searchSongs: vi.fn(async (keyword: string) =>
        keyword.includes('晴天') ? [song('1', '晴天', '周杰伦')] : [],
      ),
      addSongs,
    });
    const report = await runServerImport(
      [{ title: '晴天', artist: '周杰伦' }, { title: '晴天', artist: '周杰伦（翻唱）' }],
      '我的歌单',
      target,
    );
    expect(addSongs).not.toHaveBeenCalled();
    expect(report.added).toBe(1);
    expect(report.failed).toEqual([]);
    expect(report.skippedDuplicate).toBe(1);
    expect(report.items.map((i) => i.status)).toEqual(['matched', 'skipped']);
  });

  it('本地搜索补齐写入失败：补到的歌恢复成失败，不影响已建成歌单', async () => {
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦')],
      })),
      searchSongs: vi.fn(async (keyword: string) =>
        keyword.includes('稻香') ? [song('2', '稻香', '周杰伦')] : [],
      ),
      addSongs: vi.fn(async () => {
        throw new Error('写入失败');
      }),
    });
    const report = await runServerImport(queries, '我的歌单', target);
    expect(report.status).toBe('done');
    expect(report.added).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].query.title).toBe('稻香');
    expect(report.serverImportSupplemented).toBeUndefined();
  });

  it('补齐阶段用户停止：以服务端导入已完成的部分上报停止', async () => {
    const controller = new AbortController();
    controller.abort();
    const target = makeTarget({
      serverImport: vi.fn(async () => ({
        playlistId: 'p1',
        matchedCount: 1,
        songs: [song('1', '晴天', '周杰伦')],
      })),
      searchSongs: vi.fn(async () => []),
    });
    let caught: unknown;
    try {
      await runServerImport(queries, '我的歌单', target, { signal: controller.signal });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SyncAbortedError);
    const aborted = caught as SyncAbortedError;
    expect(aborted.partial.playlistId).toBe('p1');
    expect(aborted.partial.items.map((i) => i.status)).toEqual(['matched', 'failed']);
  });
});

describe('syncWithOptionalServerImport — 服务端优先、失败回落', () => {
  const fallbackReport = (overrides: Partial<SyncReport> = {}): SyncReport => ({
    status: 'done',
    playlistName: '我的歌单',
    playlistId: 'pl-local',
    total: 2,
    matched: 2,
    added: 2,
    failed: [],
    skippedExisting: 0,
    choices: [],
    items: [],
    ...overrides,
  });

  it('服务端成功：不走回落，报告标记 server', async () => {
    const fallback = vi.fn(async () => fallbackReport());
    const target = makeTarget({
      serverImport: vi.fn(async (): Promise<ServerImportResult> => ({
        playlistId: 'p1',
        songs: [song('1', '晴天', '周杰伦'), song('2', '稻香', '周杰伦')],
      })),
    });
    const report = await syncWithOptionalServerImport(queries, '我的歌单', target, {
      serverImport: true,
    }, fallback);
    expect(fallback).not.toHaveBeenCalled();
    expect(report.serverImport).toBe('server');
    expect(report.playlistId).toBe('p1');
  });

  it('服务端失败：回落本地链路，报告标记 fallback 并附原因', async () => {
    const fallback = vi.fn(async () => fallbackReport());
    const target = makeTarget({
      serverImport: vi.fn(async (): Promise<ServerImportResult> => {
        throw new Error('网易云：服务端导入超时（120s 未完成）');
      }),
    });
    const report = await syncWithOptionalServerImport(queries, '我的歌单', target, {
      serverImport: true,
    }, fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(report.serverImport).toBe('fallback');
    expect(report.serverImportError).toContain('服务端导入超时');
    expect(report.playlistId).toBe('pl-local');
  });

  it('未开启：直接走回落，报告不带标记', async () => {
    const fallback = vi.fn(async () => fallbackReport());
    const target = makeTarget({
      serverImport: vi.fn(async (): Promise<ServerImportResult> => ({ playlistId: 'p1' })),
    });
    const report = await syncWithOptionalServerImport(queries, '我的歌单', target, {}, fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(report.serverImport).toBeUndefined();
    expect(report.serverImportError).toBeUndefined();
  });

  it('目标不支持：直接走回落，报告不带标记', async () => {
    const fallback = vi.fn(async () => fallbackReport());
    const target = makeTarget();
    const report = await syncWithOptionalServerImport(queries, '我的歌单', target, {
      serverImport: true,
    }, fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(report.serverImport).toBeUndefined();
  });

  it('用户停止：直接上抛，不回落', async () => {
    const fallback = vi.fn(async () => fallbackReport());
    const aborted = new SyncAbortedError({ items: [], failed: [], total: 2 });
    const target = makeTarget({
      serverImport: vi.fn(async (): Promise<ServerImportResult> => {
        throw aborted;
      }),
    });
    await expect(
      syncWithOptionalServerImport(queries, '我的歌单', target, { serverImport: true }, fallback),
    ).rejects.toBe(aborted);
    expect(fallback).not.toHaveBeenCalled();
  });
});
