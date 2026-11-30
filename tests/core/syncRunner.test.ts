import { describe, it, expect, vi } from 'vitest';
import {
  buildBaseTask,
  createConcurrencyGate,
  finalizeTaskOnError,
  finalizeTaskOnReport,
  type SyncRunnerTaskInit,
} from '../../src/core/sync/syncRunner';
import type { MatchQuery } from '../../src/core/models/match';
import type { SyncFailedItem, SyncItemResult, SyncReport } from '../../src/core/models/sync';

const queries: MatchQuery[] = [
  { title: '晴天', artist: '周杰伦' },
  { title: '稻香', artist: '周杰伦' },
];

function init(overrides: Partial<SyncRunnerTaskInit> = {}): SyncRunnerTaskInit {
  return {
    taskId: 'task-1',
    name: '测试歌单',
    autoNameDate: '2026-11-30',
    createdAt: '2026-11-30 10:00',
    createdAtMs: 1764468000000,
    targetPlatform: 'netease',
    source: 'text-import',
    queries,
    ...overrides,
  };
}

function report(overrides: Partial<SyncReport> = {}): SyncReport {
  return {
    status: 'done',
    playlistName: '测试歌单',
    playlistId: 'p1',
    total: 2,
    matched: 2,
    added: 2,
    failed: [],
    skippedExisting: 0,
    choices: [],
    items: [],
    ...overrides,
  };
}

const failedText = (f: SyncFailedItem): string => `FAIL:${f.query?.title ?? ''}`;

describe('syncRunner — 同步编排纯函数', () => {
  describe('buildBaseTask', () => {
    it('构造 running 初始任务：名称为空时回退日期', () => {
      const task = buildBaseTask(init({ name: '' }));
      expect(task).toMatchObject({
        id: 'task-1',
        name: '2026-11-30',
        status: 'running',
        total: 2,
        added: 0,
        failed: 0,
        progress: 0,
        detail: [],
        rawInput: queries,
      });
    });

    it('名称非空时保留原名并持久化原始输入', () => {
      const task = buildBaseTask(init({ name: '我的歌单', sourceLocalPlaylistId: 'L1' }));
      expect(task.name).toBe('我的歌单');
      expect(task.sourceLocalPlaylistId).toBe('L1');
      expect(task.rawInput).toEqual(queries);
    });
  });

  describe('finalizeTaskOnReport', () => {
    it('choice-needed：任务保持 running，返回歌单冲突优先的待确认会话', () => {
      const base = buildBaseTask(init());
      const { task, pendingSession } = finalizeTaskOnReport(
        base,
        'sync-1',
        'netease',
        report({
          status: 'choice-needed',
          playlistId: 'p1',
          choices: [{ query: queries[0], candidates: [] }],
          playlistConflict: {
            existingPlaylistId: 'old-1',
            existingPlaylistName: '测试歌单',
            suggestedName: '测试歌单(2)',
          },
        }),
        [],
        failedText,
      );
      expect(task.status).toBe('running');
      expect(task.playlistId).toBe('p1');
      expect(task.progress).toBe(1);
      expect(pendingSession).toMatchObject({
        syncTaskId: 'sync-1',
        target: 'netease',
        kind: 'playlist-conflict',
      });
    });

    it('choice-needed 无歌单冲突时 kind 为 songs', () => {
      const { pendingSession } = finalizeTaskOnReport(
        buildBaseTask(init()),
        'sync-1',
        'netease',
        report({
          status: 'choice-needed',
          choices: [{ query: queries[0], candidates: [] }],
        }),
        [],
        failedText,
      );
      expect(pendingSession?.kind).toBe('songs');
      expect(pendingSession?.playlistConflict).toBeUndefined();
    });

    it('stopped：保留已建歌单 id 供重启续写', () => {
      const { task } = finalizeTaskOnReport(
        buildBaseTask(init()),
        'sync-1',
        'netease',
        report({ status: 'stopped', playlistId: 'p1', added: 1 }),
        [],
        failedText,
      );
      expect(task.status).toBe('stopped');
      expect(task.playlistId).toBe('p1');
      expect(task.added).toBe(1);
    });

    it('done：终态计数以明细为权威口径（deriveTaskCounts）', () => {
      const detail: SyncItemResult[] = [
        { index: 0, status: 'matched', query: queries[0] },
        { index: 1, status: 'failed', query: queries[1] },
      ];
      const { task } = finalizeTaskOnReport(
        buildBaseTask(init()),
        'sync-1',
        'netease',
        report({
          playlistId: 'p1',
          added: 2,
          failed: [{ query: queries[1], reason: 'no-match', message: '' }],
        }),
        detail,
        failedText,
      );
      expect(task.status).toBe('done');
      // 明细权威：added 2（标量）但明细只有 1 条 added → 以明细为准
      expect(task.added).toBe(1);
      expect(task.failed).toBe(1);
      expect(task.failedDetail).toEqual(['FAIL:稻香']);
    });

    it('空歌单（playlistId 为空）：如实归为 failed 而非虚报成功', () => {
      const { task } = finalizeTaskOnReport(
        buildBaseTask(init()),
        'sync-1',
        'netease',
        report({ playlistId: '' }),
        [],
        failedText,
      );
      expect(task.status).toBe('failed');
    });
  });

  describe('finalizeTaskOnError', () => {
    it('整体异常：明细收敛为全失败并与 failed=total 自洽', () => {
      const task = finalizeTaskOnError(
        buildBaseTask(init()),
        [{ index: 0, status: 'matched', query: queries[0] }],
        queries,
        '网络错误',
      );
      expect(task.status).toBe('failed');
      expect(task.failed).toBe(2);
      expect(task.failedDetail).toEqual(['网络错误']);
      // 已成功的明细也被改写为失败（整体异常收敛）
      expect(task.detail.every((d) => d.status === 'failed')).toBe(true);
    });
  });

  describe('createConcurrencyGate', () => {
    it('并发多任务：所有任务结束后才触发 onIdle 一次', () => {
      const gate = createConcurrencyGate();
      const onIdle = vi.fn();
      gate.enter();
      gate.enter();
      gate.leave(onIdle);
      expect(onIdle).not.toHaveBeenCalled();
      gate.leave(onIdle);
      expect(onIdle).toHaveBeenCalledTimes(1);
      // 复位后再次完整一轮
      gate.enter();
      gate.leave(onIdle);
      expect(onIdle).toHaveBeenCalledTimes(2);
    });
  });
});
