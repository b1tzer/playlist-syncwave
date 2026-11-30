import { useCallback, useRef, useState } from 'react';
import type { MatchQuery } from '@core/models/match';
import type {
  SyncItemResult,
  SyncMatchedResource,
  SyncReport,
  SyncTaskRecord,
} from '@core/models/sync';
import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import { userFacingErrorMessage } from '../utils/ipcError';
import { syncFailedText } from './helpers';
import { deriveTaskCounts, markTaskDetailFailed } from '@core/sync/taskStats';
import { useAppStore } from '../stores/appStore';

const log = createRendererLogger('renderer.sync-runner');

export interface SyncRunnerProgress {
  ratio: number;
  stage: 'matching' | 'adding';
}

interface RunSyncArgs {
  targetPlatform: string;
  queries: MatchQuery[];
  /** 歌单名（空串由主进程自动命名） */
  name: string;
  source: string;
  /** 来源本地歌单 id：同步建单成功后登记反向关联（本地列表点亮平台 logo） */
  sourceLocalPlaylistId?: string;
  /** 重新执行时复用上次已匹配结果（dupKey -> songId），命中后跳过搜索 */
  reuseMatches?: Array<{ key: string; songId: string; matchedSong?: SyncMatchedResource }>;
}

/**
 * 同步执行流程（建任务 → 进度/明细订阅 → 四种结果收敛与通知）。
 * 文本导入与歌单导入共用：调用方只负责准备 queries。
 * 任务表与待确认会话经 appStore 写入（单一写入源），不再经回调上传。
 */
export function useSyncRunner() {
  const { t, formatDateTime, formatDate } = useI18n();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<SyncRunnerProgress | null>(null);
  const [report, setReport] = useState<SyncReport | null>(null);
  const [error, setError] = useState('');
  /** 在途任务计数：多选并发发起多个任务时，running 在所有任务结束后才复位（进度/互斥语义正确） */
  const activeCountRef = useRef(0);

  const reset = useCallback(() => {
    setReport(null);
    setError('');
  }, []);

  const run = useCallback(
    async ({
      targetPlatform,
      queries,
      name,
      source,
      sourceLocalPlaylistId,
      reuseMatches,
    }: RunSyncArgs) => {
      const store = useAppStore.getState();
      activeCountRef.current += 1;
      setRunning(true);
      setError('');
      setReport(null);
      setProgress({ ratio: 0, stage: 'matching' });

      const taskId = `task-${crypto.randomUUID()}`;
      const now = new Date();
      const createdAt = formatDateTime(now);
      const autoNameDate = formatDate(now);
      const baseTask: SyncTaskRecord = {
        id: taskId,
        name: name || autoNameDate,
        targetPlatform,
        source,
        status: 'running',
        total: queries.length,
        added: 0,
        failed: 0,
        createdAt,
        // 绝对时间戳：排序与展示的权威依据（展示层按当前时区实时格式化，改时区自动换算）
        createdAtMs: now.getTime(),
        progress: 0,
        failedDetail: [],
        detail: [],
        // 原始输入随任务持久化：重新执行时直接复用
        rawInput: queries,
        // 来源本地歌单 id 随任务持久化：中断恢复完成后同样登记反向关联
        sourceLocalPlaylistId,
      };
      store.upsertTask(baseTask);

      // 逐首明细实时累积（主进程 sync:step 广播），供同步历史详情清单展示
      const detailRef: SyncItemResult[] = [];
      const offProgress = window.electronAPI.platforms.onSyncProgress((p) => {
        if (p.taskId !== taskId) return;
        setProgress(p);
        // 字段级合并：progress/detail 单独 patch，不覆盖主进程中途更新的字段（如改名）
        useAppStore.getState().patchTask(taskId, { progress: p.ratio, detail: [...detailRef] });
      });
      const offStep = window.electronAPI.platforms.onSyncStep((step) => {
        if (step.taskId !== taskId) return;
        // 同 index 明细覆盖（失败项重试后可能转为成功）
        const idx = detailRef.findIndex((d) => d.index === step.item.index);
        if (idx === -1) detailRef.push(step.item);
        else detailRef[idx] = step.item;
        useAppStore.getState().patchTask(taskId, { detail: [...detailRef] });
      });

      try {
        const { taskId: syncTaskId, report: rep } = await window.electronAPI.platforms.syncPlaylist(
          targetPlatform,
          {
            taskId,
            queries,
            playlistName: name,
            autoNameDate,
            reuseMatches,
            sourceLocalPlaylistId,
          },
        );
        const finalDetail = rep.items ?? [...detailRef];

        if (rep.status === 'choice-needed') {
          log.info('runner.choice-needed', '同步需要手动选择', {
            targetPlatform,
            choices: rep.choices.length,
            playlistConflict: rep.playlistConflict ? rep.playlistConflict.existingPlaylistId : '',
          });
          const runningTask: SyncTaskRecord = {
            ...baseTask,
            name: rep.playlistName,
            failed: rep.failed.length,
            progress: 1,
            failedDetail: rep.failed.map((f) => syncFailedText(t, f)),
            detail: finalDetail,
            // 先建单流程：等待确认时歌单已创建，中断恢复可直接续写
            playlistId: rep.playlistId || undefined,
          };
          useAppStore.getState().upsertTask(runningTask);
          // 会话进入 appStore：同名歌单冲突弹窗优先，逐首候选选择弹窗随后。
          // 并发多任务（多选同步）时确认弹窗排队：已有会话不覆盖，先到先弹，
          // 其余任务保持 running，可从同步历史「去确认」恢复
          if (useAppStore.getState().pendingConfirm === null) {
            useAppStore.getState().setPendingConfirm({
              syncTaskId,
              task: runningTask,
              target: targetPlatform,
              kind: rep.playlistConflict ? 'playlist-conflict' : 'songs',
              choices: rep.choices,
              ...(rep.playlistConflict ? { playlistConflict: rep.playlistConflict } : {}),
            });
          } else {
            log.info('runner.confirm-queued', '已有待确认会话，任务挂起等待「去确认」', {
              targetPlatform,
              taskId,
            });
          }
          return;
        }

        if (rep.status === 'stopped') {
          log.info('runner.stopped', '同步被用户停止', {
            targetPlatform,
            added: rep.added,
          });
          useAppStore.getState().upsertTask({
            ...baseTask,
            name: rep.playlistName,
            status: 'stopped',
            added: rep.added,
            failed: rep.failed.length,
            progress: 1,
            failedDetail: rep.failed.map((f) => syncFailedText(t, f)),
            detail: finalDetail,
            // 停止时可能已建单并写入部分批次：保留歌单 ID，重启后可续写
            playlistId: rep.playlistId || undefined,
          });
          // 结果由任务中心在任务卡上原地更新呈现，执行方不再弹 toast
          return;
        }

        setReport(rep);
        // 先建单流程：歌单已创建即为成功；空歌单（0 写入）如实提示，不再虚报失败
        const ok = rep.playlistId !== '';
        log.info('runner.done', '同步结束', {
          targetPlatform,
          playlistId: rep.playlistId,
          added: rep.added,
          failed: rep.failed.length,
        });
        // 终态计数以最终明细为权威口径：行摘要与展开明细永远一致
        const counts = deriveTaskCounts(finalDetail, {
          added: rep.added,
          failed: rep.failed.length,
        });
        useAppStore.getState().upsertTask({
          ...baseTask,
          name: rep.playlistName,
          status: ok ? 'done' : 'failed',
          added: counts.added,
          failed: counts.failed,
          progress: 1,
          failedDetail: rep.failed.map((f) => syncFailedText(t, f)),
          detail: finalDetail,
          playlistId: rep.playlistId || undefined,
        });
      } catch (e) {
        // 错误文案源头友好化：剥离 IPC 包装，技术性报错回退通用文案。
        // 此后 msg 进入任务记录（failedDetail/明细/落库）与 toast，展示侧不再出现原始异常。
        const msg = userFacingErrorMessage(e, t('sync.failedGeneric'));
        log.error('runner.failed', '同步失败', e, { targetPlatform });
        setError(msg);
        // 失败结果由任务中心在任务卡上原地更新呈现，执行方不再弹 toast
        // 整体异常：明细收敛为全失败，与 failed=total 标量自洽（保留 query 供重新执行）
        const failedDetail = markTaskDetailFailed([...detailRef], queries, msg);
        useAppStore.getState().upsertTask({
          ...baseTask,
          status: 'failed',
          added: 0,
          failed: queries.length,
          progress: 1,
          failedDetail: [msg],
          detail: failedDetail,
        });
      } finally {
        offProgress();
        offStep();
        // 并发多任务：所有任务结束后才复位 running/进度（互斥与进度区语义正确）
        activeCountRef.current -= 1;
        if (activeCountRef.current <= 0) {
          activeCountRef.current = 0;
          setRunning(false);
          setProgress(null);
        }
      }
    },
    [t, formatDateTime, formatDate],
  );

  return { run, running, progress, report, error, reset };
}
