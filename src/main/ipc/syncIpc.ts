import { ipcMain } from 'electron';
import { logCenter } from '../logging/logCenter';
import {
  pendingSyncs,
  createTaskCheckpoint,
  runSyncPipeline,
  beginRunningSync,
  abortRunningSync,
  skipRunningSync,
  registerLocalPlaylistSyncTarget,
  continueAfterPlaylistConflict,
  stoppedReport,
} from '../syncPipeline';
import { executeSync } from '@core/sync/syncPlaylist';
import {
  SyncAbortedError,
  type PlaylistConflictDecision,
  type SyncMatchedResource,
  type SyncSelection,
} from '@core/models/sync';
import type { MatchQuery } from '@core/models/match';
import { saveConfirmedMapping } from '../mappingService';
import { syncTuning } from '../settingsService';
import { notifySyncResult, notifySyncStopped } from '../notifications';
import { playlistCacheStore } from '../services';

/** 同步编排 IPC：发起、停止/跳过、逐首确认、同名歌单冲突决策、待确认会话查询 */
export function registerSyncIpc(): void {
  const ipcLog = logCenter.logger('ipc');

  ipcMain.handle(
    'platform:sync-playlist',
    (
      event,
      platform: string,
      payload: {
        taskId: string;
        queries: MatchQuery[];
        playlistName: string;
        /** 渲染层按当前语言格式化的今日日期：歌单名留空时与第一首歌风格拼成默认名 */
        autoNameDate?: string;
        batchSize?: number;
        /** 重新执行时复用上次已匹配结果：dupKey -> songId，命中后跳过搜索 */
        reuseMatches?: Array<{ key: string; songId: string; matchedSong?: SyncMatchedResource }>;
        /** 来源本地歌单 id：同步建单成功后登记反向关联（本地列表点亮平台 logo） */
        sourceLocalPlaylistId?: string;
        /** 优先尝试服务端导入（仅目标平台支持时生效）：失败自动回落本地匹配 */
        serverImport?: boolean;
        /** 来源歌单分享链接：目标支持链接导入（如酷狗）时优先走链接导入 */
        sourcePlaylistUrl?: string;
      },
    ) =>
      ipcLog.time(
        'platform.sync-playlist',
        async () => {
          const taskId =
            payload.taskId || `sync-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          // 主进程侧检查点持久化：执行中定期落库，应对渲染进程崩溃/应用突然中断
          const checkpoint = createTaskCheckpoint(taskId);
          const notify = (ratio: number, stage: 'matching' | 'adding') => {
            checkpoint.onProgress(ratio);
            if (!event.sender.isDestroyed()) {
              event.sender.send('sync:progress', { platform, taskId, ratio, stage });
            }
          };
          const control = beginRunningSync(taskId);
          try {
            const report = await runSyncPipeline({
              platform,
              taskId,
              queries: payload.queries,
              playlistName: payload.playlistName,
              autoNameDate: payload.autoNameDate,
              batchSize: payload.batchSize,
              reuseMatches: payload.reuseMatches,
              sourceLocalPlaylistId: payload.sourceLocalPlaylistId,
              serverImport: payload.serverImport,
              sourcePlaylistUrl: payload.sourcePlaylistUrl,
              signal: control.signal,
              skipCheck: control.skipCheck,
              onStep: (item) => {
                if (!event.sender.isDestroyed()) {
                  event.sender.send('sync:step', { taskId, item });
                }
                checkpoint.onStep(item);
              },
              onProgress: notify,
              onCheckpoint: checkpoint.onCheckpoint,
              onServerImportPoll: (info) => {
                if (!event.sender.isDestroyed()) {
                  event.sender.send('sync:server-import-poll', { taskId, ...info });
                }
              },
              onChoiceNeeded: (
                plan,
                finalName,
                target,
                batchSize,
                playlistId,
                skipExistingSongIds,
              ) => {
                pendingSyncs.set(taskId, {
                  kind: 'choices',
                  platform,
                  plan,
                  target,
                  playlistName: finalName,
                  playlistId,
                  batchSize,
                  sourceLocalPlaylistId: payload.sourceLocalPlaylistId,
                  skipExistingSongIds,
                });
              },
              onPlaylistConflict: (session) => {
                pendingSyncs.set(taskId, {
                  kind: 'playlist-conflict',
                  platform,
                  ...session,
                  sourceLocalPlaylistId: payload.sourceLocalPlaylistId,
                });
              },
            });
            // 终态兜底落库：渲染层写回丢失/失败时，DB 不再残留 running（同步历史不卡「进行中」）。
            // choice-needed 保持 running 等待用户确认；渲染层随后以完整字段（文案/计数）覆盖。
            const finalStatus =
              report.status === 'choice-needed'
                ? null
                : report.status === 'stopped'
                  ? 'stopped'
                  : report.playlistId !== ''
                    ? 'done'
                    : 'failed';
            if (finalStatus) {
              checkpoint.persistFinal({ status: finalStatus, progress: 1 });
            }
            return { taskId, report };
          } catch (e) {
            // 整体异常：主进程侧兜底归为失败，渲染层 catch 后再以完整字段覆盖
            checkpoint.persistFinal({
              status: 'failed',
              progress: 1,
              failedDetail: [e instanceof Error ? e.message : String(e)],
            });
            throw e;
          } finally {
            control.done();
          }
        },
        {
          platform,
          taskId: payload.taskId,
          playlistName: payload.playlistName,
          total: payload.queries.length,
        },
      ),
  );

  /** 停止运行中的同步任务：引擎在下一个检查点中止，已完成部分保留 */
  ipcMain.handle('platform:stop-sync', (_event, taskId: string) =>
    ipcLog.time(
      'platform.stop-sync',
      async () => {
        if (abortRunningSync(taskId)) {
          ipcLog.info('platform.stop-sync', '已请求停止同步任务', { taskId });
        }
        // 待确认会话也允许停止（等同放弃选择）
        if (pendingSyncs.delete(taskId)) {
          ipcLog.info('platform.stop-sync', '待确认同步会话已放弃', { taskId });
        }
      },
      { taskId },
    ),
  );

  /** 跳过当前歌曲：引擎在该曲处理结束后放弃当前曲，从下一首继续 */
  ipcMain.handle('platform:skip-sync', (_event, taskId: string) =>
    ipcLog.time(
      'platform.skip-sync',
      async () => {
        if (skipRunningSync(taskId)) {
          ipcLog.info('platform.skip-sync', '已请求跳过当前歌曲', { taskId });
        }
      },
      { taskId },
    ),
  );

  /**
   * 查询当前待确认的同步会话：渲染进程刷新/重新加载后据此恢复确认窗口。
   * 单窗口应用同一时刻至多一个待确认会话，返回数组以便后续扩展。
   */
  ipcMain.handle('platform:pending-confirm', () =>
    ipcLog.time(
      'platform.pending-confirm',
      async () =>
        Array.from(pendingSyncs.entries()).map(([taskId, p]) => ({
          taskId,
          platform: p.platform,
          playlistName: p.playlistName,
          kind: p.kind,
          choices: p.kind === 'choices' ? p.plan.choices : [],
          conflict: p.kind === 'playlist-conflict' ? p.conflict : undefined,
        })),
      undefined,
      'debug',
    ),
  );

  ipcMain.handle('platform:cancel-sync', (_event, taskId: string) =>
    ipcLog.time(
      'platform.cancel-sync',
      async () => {
        // 幂等：会话不存在（已完成/已过期）也视为取消成功
        if (pendingSyncs.delete(taskId)) {
          ipcLog.info('platform.cancel-sync', '待确认同步会话已放弃', { taskId });
        }
      },
      { taskId },
    ),
  );

  ipcMain.handle(
    'platform:confirm-sync',
    (event, platform: string, taskId: string, selections: SyncSelection[]) =>
      ipcLog.time(
        'platform.confirm-sync',
        async () => {
          const pending = pendingSyncs.get(taskId);
          if (!pending) throw new Error('同步会话已过期，请重新解析');
          if (pending.kind !== 'choices') {
            throw new Error('同步会话类型不匹配，请重新解析');
          }
          pendingSyncs.delete(taskId);
          ipcLog.info('platform.confirm-sync', '用户确认选择，开始写入', {
            platform,
            taskId,
            selections: selections.length,
          });
          // 用户人工选择写入映射缓存（后续同步直接命中，无需再选）；显式跳过的不写入
          for (const selection of selections) {
            if (selection.skipped) continue;
            const choice = pending.plan.choices[selection.choiceIndex];
            if (choice) {
              saveConfirmedMapping(platform, choice, selection.songId);
            }
          }
          // 主进程侧检查点持久化：写入阶段定期落库（playlistId/added），中断后可续写
          const checkpoint = createTaskCheckpoint(taskId);
          const notify = (ratio: number, stage: 'matching' | 'adding') => {
            checkpoint.onProgress(ratio);
            if (!event.sender.isDestroyed()) {
              event.sender.send('sync:progress', { platform, taskId, ratio, stage });
            }
          };
          const control = beginRunningSync(taskId);
          try {
            // 先建单流程：确认阶段不再建单，直接向已创建的歌单写入；
            // 增量 diff 结果随会话透传（复用歌单路径），确认写入时继续跳过已有歌曲
            const report = await executeSync(
              pending.plan,
              selections,
              pending.playlistName,
              pending.target,
              {
                batchSize: pending.batchSize,
                ...syncTuning(),
                signal: control.signal,
                skipCheck: control.skipCheck,
                existingPlaylistId: pending.playlistId,
                skipExistingSongIds:
                  pending.skipExistingSongIds && pending.skipExistingSongIds.length > 0
                    ? new Set(pending.skipExistingSongIds)
                    : undefined,
                onProgress: notify,
                onStep: (item) => {
                  if (!event.sender.isDestroyed()) {
                    event.sender.send('sync:step', { taskId, item });
                  }
                  checkpoint.onStep(item);
                },
                onCheckpoint: checkpoint.onCheckpoint,
              },
            );
            if (report.playlistId !== '') {
              playlistCacheStore.markStalePlaylists(platform);
            }
            registerLocalPlaylistSyncTarget(
              pending.sourceLocalPlaylistId,
              platform,
              report.playlistId,
            );
            notifySyncResult(report.playlistName, report.added, report.failed.length);
            // 终态兜底落库：确认路径同样不依赖渲染层写回
            checkpoint.persistFinal({
              status: report.playlistId !== '' ? 'done' : 'failed',
              progress: 1,
            });
            return report;
          } catch (e) {
            if (e instanceof SyncAbortedError) {
              ipcLog.info('platform.confirm-sync', '写入被用户停止', { platform, taskId });
              notifySyncStopped(pending.playlistName);
              registerLocalPlaylistSyncTarget(
                pending.sourceLocalPlaylistId,
                platform,
                e.partial.playlistId ?? '',
              );
              checkpoint.persistFinal({ status: 'stopped', progress: 1 });
              return stoppedReport(e.partial, pending.playlistName);
            }
            // 整体异常：主进程侧兜底归为失败（会话已删除，任务不得停留在 running）
            checkpoint.persistFinal({
              status: 'failed',
              progress: 1,
              failedDetail: [e instanceof Error ? e.message : String(e)],
            });
            throw e;
          } finally {
            control.done();
          }
        },
        { platform, taskId, selections: selections.length },
      ),
  );

  ipcMain.handle(
    'platform:confirm-playlist-conflict',
    (event, platform: string, taskId: string, decision: PlaylistConflictDecision) =>
      ipcLog.time(
        'platform.confirm-playlist-conflict',
        async () => {
          const pending = pendingSyncs.get(taskId);
          if (!pending) throw new Error('同步会话已过期，请重新解析');
          if (pending.kind !== 'playlist-conflict') {
            throw new Error('同步会话类型不匹配，请重新解析');
          }
          if (decision !== 'reuse' && decision !== 'new') {
            throw new Error('无效的同名歌单处理方式');
          }
          pendingSyncs.delete(taskId);
          ipcLog.info('platform.confirm-playlist-conflict', '用户确认同名歌单处理方式，继续同步', {
            platform,
            taskId,
            decision,
            existingPlaylistId: pending.conflict.existingPlaylistId,
          });
          // 主进程侧检查点持久化：写入阶段定期落库（playlistId/added），中断后可续写
          const checkpoint = createTaskCheckpoint(taskId);
          const notify = (ratio: number, stage: 'matching' | 'adding') => {
            checkpoint.onProgress(ratio);
            if (!event.sender.isDestroyed()) {
              event.sender.send('sync:progress', { platform, taskId, ratio, stage });
            }
          };
          const control = beginRunningSync(taskId);
          try {
            // 决策后继续：复用已有歌单（增量更新）或按建议名新建；匹配产生候选时再次挂起逐首选择
            // 原会话挂起期间控制句柄已注销：传入新的 signal/进度/明细/检查点回调
            const report = await continueAfterPlaylistConflict(
              pending,
              decision,
              (plan, finalName, target, batchSize, playlistId, skipExistingSongIds) => {
                pendingSyncs.set(taskId, {
                  kind: 'choices',
                  platform,
                  plan,
                  target,
                  playlistName: finalName,
                  playlistId,
                  batchSize,
                  sourceLocalPlaylistId: pending.sourceLocalPlaylistId,
                  skipExistingSongIds,
                });
              },
              {
                signal: control.signal,
                skipCheck: control.skipCheck,
                onProgress: notify,
                onStep: (item) => {
                  if (!event.sender.isDestroyed()) {
                    event.sender.send('sync:step', { taskId, item });
                  }
                  checkpoint.onStep(item);
                },
                onCheckpoint: checkpoint.onCheckpoint,
              },
            );
            if (report.status === 'choice-needed') {
              // 决策后仍有逐首候选待选择：任务保持 running，会话由渲染层确认弹窗接管
              checkpoint.persistFinal({ status: 'running', progress: 1 });
              return report;
            }
            if (report.playlistId !== '') {
              playlistCacheStore.markStalePlaylists(platform);
            }
            registerLocalPlaylistSyncTarget(
              pending.sourceLocalPlaylistId,
              platform,
              report.playlistId,
            );
            notifySyncResult(report.playlistName, report.added, report.failed.length);
            // 终态兜底落库：确认路径同样不依赖渲染层写回
            checkpoint.persistFinal({
              status: report.playlistId !== '' ? 'done' : 'failed',
              progress: 1,
            });
            return report;
          } catch (e) {
            if (e instanceof SyncAbortedError) {
              ipcLog.info('platform.confirm-playlist-conflict', '写入被用户停止', {
                platform,
                taskId,
              });
              notifySyncStopped(pending.playlistName);
              registerLocalPlaylistSyncTarget(
                pending.sourceLocalPlaylistId,
                platform,
                e.partial.playlistId ?? '',
              );
              checkpoint.persistFinal({ status: 'stopped', progress: 1 });
              return stoppedReport(e.partial, pending.playlistName);
            }
            // 整体异常：主进程侧兜底归为失败（会话已删除，任务不得停留在 running）
            checkpoint.persistFinal({
              status: 'failed',
              progress: 1,
              failedDetail: [e instanceof Error ? e.message : String(e)],
            });
            throw e;
          } finally {
            control.done();
          }
        },
        { platform, taskId, decision },
      ),
  );
}
