// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { MatchQuery } from '@core/models/match';
import type { SyncReport, SyncTaskRecord } from '@core/models/sync';
import { useSyncRunner } from '../../../src/renderer/src/sync/useSyncRunner';
import { useAppStore } from '../../../src/renderer/src/stores/appStore';
import { I18nProvider } from '../../../src/renderer/src/i18n';
import { installMockElectronAPI } from '../helpers/mockElectronAPI';
import { resetStores } from '../helpers/resetStores';

const wrapper = ({ children }: { children: ReactNode }) => <I18nProvider>{children}</I18nProvider>;

const queries: MatchQuery[] = [
  { title: '歌A', artist: '歌手A' },
  { title: '歌B', artist: '歌手B' },
];

const doneReport: SyncReport = {
  status: 'done',
  playlistName: '新歌单',
  playlistId: 'pl-1',
  total: 2,
  matched: 2,
  added: 2,
  failed: [],
  skippedExisting: 0,
  choices: [],
  items: queries.map((q, i) => ({
    index: i,
    query: q,
    status: 'matched' as const,
    songId: `song-${i}`,
  })),
};

const choiceReport: SyncReport = {
  ...doneReport,
  status: 'choice-needed',
  playlistName: '待确认歌单',
  choices: [
    {
      query: queries[0],
      candidates: [{ id: 'c-1', title: '歌A', artist: '歌手A' }],
    },
  ],
};

const stoppedReport: SyncReport = { ...doneReport, status: 'stopped', added: 1, matched: 1 };

type ProgressCb = (p: {
  platform: string;
  taskId: string;
  ratio: number;
  stage: 'matching' | 'adding';
}) => void;

const tasks = (): SyncTaskRecord[] => useAppStore.getState().tasks;

beforeEach(() => {
  resetStores();
  installMockElectronAPI();
});

describe('useSyncRunner — 同步流程收敛到 appStore（单一写入源）', () => {
  it('done：任务收敛为终态记录，计数与明细自洽', async () => {
    installMockElectronAPI();
    vi.mocked(window.electronAPI.platforms.syncPlaylist).mockResolvedValue({
      taskId: 'x',
      report: doneReport,
    });
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    await act(async () => {
      await result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '新歌单',
        source: 'text-import',
      });
    });
    const task = tasks()[0];
    expect(task.status).toBe('done');
    expect(task.name).toBe('新歌单');
    expect(task.playlistId).toBe('pl-1');
    expect(task.added).toBe(2);
    expect(task.failed).toBe(0);
    expect(window.electronAPI.syncHistory.upsert).toHaveBeenCalled();
  });

  it('choice-needed：待确认会话写入 store', async () => {
    vi.mocked(window.electronAPI.platforms.syncPlaylist).mockResolvedValue({
      taskId: 'x',
      report: choiceReport,
    });
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    await act(async () => {
      await result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '',
        source: 'text-import',
      });
    });
    expect(useAppStore.getState().pendingConfirm?.target).toBe('netease');
    expect(useAppStore.getState().pendingConfirm?.choices).toHaveLength(1);
  });

  it('stopped：任务归为 stopped，保留已写入部分', async () => {
    vi.mocked(window.electronAPI.platforms.syncPlaylist).mockResolvedValue({
      taskId: 'x',
      report: stoppedReport,
    });
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    await act(async () => {
      await result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '新歌单',
        source: 'text-import',
      });
    });
    expect(tasks()[0].status).toBe('stopped');
    expect(tasks()[0].added).toBe(1);
  });

  it('整体异常：任务收敛为 failed，明细全失败', async () => {
    vi.mocked(window.electronAPI.platforms.syncPlaylist).mockRejectedValue(new Error('服务不可用'));
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    await act(async () => {
      await result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '新歌单',
        source: 'text-import',
      });
    });
    const task = tasks()[0];
    expect(task.status).toBe('failed');
    expect(task.failed).toBe(2);
    expect(task.detail).toHaveLength(2);
  });

  it('进度事件字段级合并：patchTask 不覆盖主进程已改名字段（回归：快照覆盖丢字段）', async () => {
    const api = installMockElectronAPI();
    let progressCb: ProgressCb | null = null;
    let resolveReport: ((v: { taskId: string; report: SyncReport }) => void) | null = null;
    vi.mocked(api.platforms.onSyncProgress).mockImplementation((cb) => {
      progressCb = cb as never;
      return () => {};
    });
    // syncPlaylist 挂起：中途模拟「进度事件到达前主进程已广播改名」，再断言再收尾
    vi.mocked(api.platforms.syncPlaylist).mockImplementation(
      async (platform: string, req: { taskId: string }) => {
        const current = useAppStore.getState().tasks.find((t) => t.status === 'running');
        if (current) {
          useAppStore.getState().applyBroadcastTask({ ...current, name: '主进程改名' });
        }
        progressCb?.({ platform, taskId: req.taskId, ratio: 0.5, stage: 'matching' });
        return new Promise((resolve) => {
          resolveReport = resolve;
        });
      },
    );
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    let pending: Promise<unknown> | null = null;
    act(() => {
      pending = result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '原始名',
        source: 'text-import',
      });
    });
    // 进度事件只合并 progress 字段：主进程改名不被覆盖
    const mid = tasks()[0];
    expect(mid.progress).toBe(0.5);
    expect(mid.name).toBe('主进程改名');
    // 收尾：终态以主进程终态为准
    await act(async () => {
      resolveReport?.({ taskId: 'x', report: doneReport });
      await pending;
    });
    expect(tasks()[0].status).toBe('done');
  });

  it('服务端导入轮询进度：收到 poll 事件后展示已等待时间与上游文本，结束即清除', async () => {
    const api = installMockElectronAPI();
    type PollCb = (p: {
      taskId: string;
      elapsedMs: number;
      taskProcess?: string;
      status?: string;
    }) => void;
    let pollCb: PollCb | null = null;
    let resolveReport: ((v: { taskId: string; report: SyncReport }) => void) | null = null;
    vi.mocked(api.platforms.onServerImportPoll).mockImplementation((cb) => {
      pollCb = cb as never;
      return () => {};
    });
    vi.mocked(api.platforms.syncPlaylist).mockImplementation(
      async (_platform: string, req: { taskId: string }) =>
        new Promise((resolve) => {
          resolveReport = resolve;
          pollCb?.({
            taskId: req.taskId,
            elapsedMs: 4000,
            taskProcess: '1个歌单导入成功！',
            status: 'COMPLETE',
          });
        }),
    );
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    let pending: Promise<unknown> | null = null;
    act(() => {
      pending = result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '我的歌单',
        source: 'text-import',
        serverImport: true,
      });
    });
    expect(result.current.serverImportPoll).toEqual({
      elapsedMs: 4000,
      taskProcess: '1个歌单导入成功！',
      status: 'COMPLETE',
    });
    await act(async () => {
      resolveReport?.({ taskId: 'x', report: { ...doneReport, serverImport: 'server' } });
      await pending;
    });
    expect(result.current.serverImportPoll).toBeNull();
  });

  it('并发多任务：先完成的任务不复位 running（多选同步计数语义）', async () => {
    const api = installMockElectronAPI();
    let first = true;
    let resolveSecond: ((v: { taskId: string; report: SyncReport }) => void) | null = null;
    vi.mocked(api.platforms.syncPlaylist).mockImplementation(async (_platform, req) => {
      if (first) {
        first = false;
        return { taskId: req.taskId, report: doneReport };
      }
      // 第二个任务挂起（模拟长任务/待确认）
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    const p1 = result.current.run({
      targetPlatform: 'netease',
      queries,
      name: '歌单A',
      source: 'text-import',
    });
    const p2 = result.current.run({
      targetPlatform: 'netease',
      queries,
      name: '歌单B',
      source: 'text-import',
    });
    await act(async () => {
      await p1;
    });
    // 第一个已完成，第二个仍在途：running 不能复位（互斥/进度区语义）
    expect(result.current.running).toBe(true);
    expect(tasks().filter((t) => t.status === 'done')).toHaveLength(1);
    expect(tasks().filter((t) => t.status === 'running')).toHaveLength(1);
    await act(async () => {
      resolveSecond?.({ taskId: 'y', report: doneReport });
      await p2;
    });
    expect(result.current.running).toBe(false);
    expect(tasks().every((t) => t.status === 'done')).toBe(true);
  });

  it('并发待确认会话排队：已有会话不覆盖，先到先弹', async () => {
    const api = installMockElectronAPI();
    vi.mocked(api.platforms.syncPlaylist).mockImplementation(async (_platform, req) => ({
      taskId: req.taskId,
      report: choiceReport,
    }));
    const { result } = renderHook(() => useSyncRunner(), { wrapper });
    await act(async () => {
      await result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '歌单A',
        source: 'text-import',
      });
    });
    const firstSession = useAppStore.getState().pendingConfirm;
    expect(firstSession).not.toBeNull();
    await act(async () => {
      await result.current.run({
        targetPlatform: 'netease',
        queries,
        name: '歌单B',
        source: 'text-import',
      });
    });
    // 第二个任务的会话不覆盖第一个：先到先弹，其余可从同步历史「去确认」
    const current = useAppStore.getState().pendingConfirm;
    expect(current?.syncTaskId).toBe(firstSession?.syncTaskId);
    expect(tasks().filter((t) => t.status === 'running')).toHaveLength(2);
  });
});
