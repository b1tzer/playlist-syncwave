import { useCallback, useRef, useState } from 'react';
import type { MatchQuery } from '@core/models/match';
import type { SyncItemResult, SyncMatchedResource, SyncReport } from '@core/models/sync';
import type { ServerImportPoll } from '../../../preload/index';
import {
  buildBaseTask,
  createConcurrencyGate,
  finalizeTaskOnError,
  finalizeTaskOnReport,
} from '@core/sync/syncRunner';
import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import { userFacingErrorMessage } from '@core/ipcError';
import { syncFailedText } from './helpers';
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
  /** 优先尝试服务端导入（仅目标平台支持时生效）：失败自动回落本地匹配 */
  serverImport?: boolean;
  /** 来源歌单分享链接：目标支持链接导入（如酷狗）时优先走链接导入 */
  sourcePlaylistUrl?: string;
}

/**
 * 同步执行流程（建任务 → 进度/明细订阅 → 四种结果收敛与通知）。
 * 文本导入与歌单导入共用：调用方只负责准备 queries。
 * 编排收敛逻辑在 core/sync/syncRunner.ts（纯函数，独立测试）；本 hook 只负责
 * UI 状态（running/progress/report/error）与 IPC 接线。
 */
export function useSyncRunner() {
  const { t, formatDateTime, formatDate } = useI18n();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<SyncRunnerProgress | null>(null);
  /** 服务端导入轮询进度（只报已等待时间与上游原样文本，不含百分比） */
  const [serverImportPoll, setServerImportPoll] = useState<Omit<
    ServerImportPoll,
    'taskId'
  > | null>(null);
  const [report, setReport] = useState<SyncReport | null>(null);
  const [error, setError] = useState('');
  // 在途任务计数：多选并发发起多个任务时，running 在所有任务结束后才复位
  const gateRef = useRef(createConcurrencyGate());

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
      serverImport,
      sourcePlaylistUrl,
    }: RunSyncArgs) => {
      const store = useAppStore.getState();
      gateRef.current.enter();
      setRunning(true);
      setError('');
      setReport(null);
      setServerImportPoll(null);
      setProgress({ ratio: 0, stage: 'matching' });

      const taskId = `task-${crypto.randomUUID()}`;
      const now = new Date();
      const autoNameDate = formatDate(now);
      const baseTask = buildBaseTask({
        taskId,
        name,
        autoNameDate,
        createdAt: formatDateTime(now),
        createdAtMs: now.getTime(),
        targetPlatform,
        source,
        queries,
        sourceLocalPlaylistId,
      });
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
      // 服务端导入轮询进度（主进程 sync:server-import-poll 广播）：只显示
      // 已等待时间与上游原样进度文本，不参与进度条比例计算
      const offServerImportPoll = window.electronAPI.platforms.onServerImportPoll((poll) => {
        if (poll.taskId !== taskId) return;
        setServerImportPoll({
          elapsedMs: poll.elapsedMs,
          taskProcess: poll.taskProcess,
          status: poll.status,
        });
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
            serverImport,
            sourcePlaylistUrl,
          },
        );
        const finalDetail = rep.items ?? [...detailRef];

        if (rep.status === 'choice-needed') {
          log.info('runner.choice-needed', '同步需要手动选择', {
            targetPlatform,
            choices: rep.choices.length,
            playlistConflict: rep.playlistConflict ? rep.playlistConflict.existingPlaylistId : '',
          });
          const { task: runningTask, pendingSession } = finalizeTaskOnReport(
            baseTask,
            syncTaskId,
            targetPlatform,
            rep,
            finalDetail,
            (f) => syncFailedText(t, f),
          );
          useAppStore.getState().upsertTask(runningTask);
          // 会话进入 appStore：同名歌单冲突弹窗优先，逐首候选选择弹窗随后。
          // 并发多任务（多选同步）时确认弹窗排队：已有会话不覆盖，先到先弹，
          // 其余任务保持 running，可从同步历史「去确认」恢复
          if (pendingSession && useAppStore.getState().pendingConfirm === null) {
            useAppStore.getState().setPendingConfirm(pendingSession);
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
          useAppStore
            .getState()
            .upsertTask(
              finalizeTaskOnReport(baseTask, syncTaskId, targetPlatform, rep, finalDetail, (f) =>
                syncFailedText(t, f),
              ).task,
            );
          return;
        }

        setReport(rep);
        log.info('runner.done', '同步结束', {
          targetPlatform,
          playlistId: rep.playlistId,
          added: rep.added,
          failed: rep.failed.length,
        });
        useAppStore
          .getState()
          .upsertTask(
            finalizeTaskOnReport(baseTask, syncTaskId, targetPlatform, rep, finalDetail, (f) =>
              syncFailedText(t, f),
            ).task,
          );
      } catch (e) {
        // 错误文案源头友好化：剥离 IPC 包装，技术性报错回退通用文案。
        // 此后 msg 进入任务记录（failedDetail/明细/落库）与 toast，展示侧不再出现原始异常。
        const msg = userFacingErrorMessage(e, t('sync.failedGeneric'));
        log.error('runner.failed', '同步失败', e, { targetPlatform });
        setError(msg);
        useAppStore
          .getState()
          .upsertTask(finalizeTaskOnError(baseTask, [...detailRef], queries, msg));
      } finally {
        offProgress();
        offStep();
        offServerImportPoll();
        // 并发多任务：所有任务结束后才复位 running/进度（互斥与进度区语义正确）
        gateRef.current.leave(() => {
          setRunning(false);
          setProgress(null);
          setServerImportPoll(null);
        });
      }
    },
    [t, formatDateTime, formatDate],
  );

  return { run, running, progress, serverImportPoll, report, error, reset };
}
