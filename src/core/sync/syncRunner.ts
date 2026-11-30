import type { MatchQuery } from '../models/match';
import type {
  PendingConfirmSession,
  SyncFailedItem,
  SyncItemResult,
  SyncReport,
  SyncTaskRecord,
} from '../models/sync';
import { deriveTaskCounts, markTaskDetailFailed } from './taskStats';

/**
 * 同步任务执行编排的纯函数（原寄生在渲染层 useSyncRunner hook 中）：
 * 任务骨架构造、四种结果收敛（choice-needed / stopped / done / failed / 整体异常）
 * 与并发在途计数门。UI 状态（running/progress/report/error）仍由 hook 持有，
 * 收敛决策在此为可独立测试的纯逻辑。
 */

export interface SyncRunnerTaskInit {
  taskId: string;
  /** 歌单名（空串由主进程自动命名） */
  name: string;
  /** 渲染层按当前语言格式化的今日日期：歌单名留空时的兜底名 */
  autoNameDate: string;
  /** 创建时间可读字符串（渲染层 i18n 格式化） */
  createdAt: string;
  /** 创建时间绝对时间戳 */
  createdAtMs: number;
  targetPlatform: string;
  source: string;
  queries: MatchQuery[];
  /** 来源本地歌单 id：同步建单成功后登记反向关联（本地列表点亮平台 logo） */
  sourceLocalPlaylistId?: string;
}

/** 构造「执行中」初始任务记录（逐首明细为空，进度 0） */
export function buildBaseTask(init: SyncRunnerTaskInit): SyncTaskRecord {
  return {
    id: init.taskId,
    name: init.name || init.autoNameDate,
    targetPlatform: init.targetPlatform,
    source: init.source,
    status: 'running',
    total: init.queries.length,
    added: 0,
    failed: 0,
    createdAt: init.createdAt,
    createdAtMs: init.createdAtMs,
    progress: 0,
    failedDetail: [],
    detail: [],
    // 原始输入随任务持久化：重新执行时直接复用
    rawInput: init.queries,
    sourceLocalPlaylistId: init.sourceLocalPlaylistId,
  };
}

export interface FinalizeReportResult {
  /** 收敛后的任务记录（choice-needed 保持 running） */
  task: SyncTaskRecord;
  /** choice-needed 时返回待确认会话（由调用方决定排队策略） */
  pendingSession?: PendingConfirmSession;
}

/**
 * 按报告收敛任务终态：
 * - choice-needed：任务保持 running，返回待确认会话（歌单冲突优先于逐首候选）
 * - stopped：保留已建歌单 id，重启后可续写
 * - done/failed：歌单已建即为成功；终态计数以最终明细为权威口径
 */
export function finalizeTaskOnReport(
  baseTask: SyncTaskRecord,
  syncTaskId: string,
  target: string,
  report: SyncReport,
  detail: SyncItemResult[],
  failedText: (f: SyncFailedItem) => string,
): FinalizeReportResult {
  if (report.status === 'choice-needed') {
    const task: SyncTaskRecord = {
      ...baseTask,
      name: report.playlistName,
      failed: report.failed.length,
      progress: 1,
      failedDetail: report.failed.map(failedText),
      detail,
      // 先建单流程：等待确认时歌单已创建，中断恢复可直接续写
      playlistId: report.playlistId || undefined,
    };
    return {
      task,
      pendingSession: {
        syncTaskId,
        task,
        target,
        kind: report.playlistConflict ? 'playlist-conflict' : 'songs',
        choices: report.choices,
        ...(report.playlistConflict ? { playlistConflict: report.playlistConflict } : {}),
      },
    };
  }

  if (report.status === 'stopped') {
    return {
      task: {
        ...baseTask,
        name: report.playlistName,
        status: 'stopped',
        added: report.added,
        failed: report.failed.length,
        progress: 1,
        failedDetail: report.failed.map(failedText),
        detail,
        // 停止时可能已建单并写入部分批次：保留歌单 ID，重启后可续写
        playlistId: report.playlistId || undefined,
      },
    };
  }

  // 先建单流程：歌单已创建即为成功；空歌单（0 写入）如实呈现
  const ok = report.playlistId !== '';
  // 终态计数以最终明细为权威口径：行摘要与展开明细永远一致
  const counts = deriveTaskCounts(detail, {
    added: report.added,
    failed: report.failed.length,
  });
  return {
    task: {
      ...baseTask,
      name: report.playlistName,
      status: ok ? 'done' : 'failed',
      added: counts.added,
      failed: counts.failed,
      progress: 1,
      failedDetail: report.failed.map(failedText),
      detail,
      playlistId: report.playlistId || undefined,
    },
  };
}

/**
 * 整体异常收敛：明细收敛为全失败（与 failed=total 标量自洽，保留 query 供重新执行），
 * 任务归为 failed。
 */
export function finalizeTaskOnError(
  baseTask: SyncTaskRecord,
  detail: SyncItemResult[],
  queries: MatchQuery[],
  message: string,
): SyncTaskRecord {
  const failedDetail = markTaskDetailFailed([...detail], queries, message);
  return {
    ...baseTask,
    status: 'failed',
    added: 0,
    failed: queries.length,
    progress: 1,
    failedDetail: [message],
    detail: failedDetail,
  };
}

/** 并发在途计数门：多选并发发起多个任务时，所有任务结束后才触发 onIdle 一次 */
export interface ConcurrencyGate {
  enter(): void;
  leave(onIdle: () => void): void;
}

export function createConcurrencyGate(): ConcurrencyGate {
  let active = 0;
  return {
    enter: () => {
      active += 1;
    },
    leave: (onIdle) => {
      active -= 1;
      if (active <= 0) {
        active = 0;
        onIdle();
      }
    },
  };
}
