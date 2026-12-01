import { useState, type ReactNode } from 'react';
import type { PlaylistConflict, PlaylistConflictDecision, SyncTaskRecord } from '@core/models/sync';
import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import { failedDetailLines, formatDuration } from '../sync/helpers';
import { deriveTaskCounts } from '@core/sync/taskStats';
import { userFacingErrorMessage } from '@core/ipcError';
import { useAppStore } from '../stores/appStore';
import CoverImage from './CoverImage';

const log = createRendererLogger('renderer.confirm-dialog');

/**
 * 候选版本展示模板：弹窗渲染所需的固定参数（字段缺省为空，模板不变）。
 * 数据来源为平台搜索结果的 PlatformSong，映射至此结构。
 */
export interface CandidateDisplayTemplate {
  /** 候选歌曲 ID */
  id: string;
  /** 候选歌名 */
  title: string;
  /** 候选歌手 */
  artist: string;
  /** 所属专辑（可为空） */
  album?: string;
  /** 封面图 URL（可为空，空则显示占位图标） */
  coverUrl?: string;
  /** 时长毫秒（可为空） */
  durationMs?: number;
}

/** 目标歌曲模板：用户歌单中的原始条目，用于与候选比对高亮 */
export interface TargetTrackTemplate {
  title: string;
  artist?: string;
}

/** 文本与目标一致处（忽略大小写的子串）高亮 */
function HighlightText({
  text,
  target,
  className,
}: {
  text: string;
  target?: string;
  className: string;
}): ReactNode {
  if (!target) return <>{text}</>;
  const idx = text.toLocaleLowerCase().indexOf(target.toLocaleLowerCase());
  if (idx === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <span className={className}>{text.slice(idx, idx + target.length)}</span>
      {text.slice(idx + target.length)}
    </>
  );
}

/** 歌手串切分符：与 core 匹配逻辑（artistParts）保持一致，不切斜杠（乐队名常见斜杠） */
const ARTIST_SPLIT = /feat\.?|ft\.?|featuring|&|,|;|、/i;

/**
 * 歌手串高亮：候选歌手与目标可能使用不同分隔符（& / , / feat 等），
 * 整体子串匹配不到时按人名单词逐段高亮（忽略大小写，重叠区间合并）。
 */
function HighlightArtist({
  text,
  target,
  className,
}: {
  text: string;
  target?: string;
  className: string;
}): ReactNode {
  if (!target) return <>{text}</>;
  const lower = text.toLocaleLowerCase();
  // 整体一致时优先高亮连续子串
  const whole = lower.indexOf(target.toLocaleLowerCase());
  const ranges: Array<[number, number]> =
    whole !== -1
      ? [[whole, whole + target.length]]
      : target
          .split(ARTIST_SPLIT)
          .map((p) => p.trim())
          .filter(Boolean)
          .map((part) => {
            const idx = lower.indexOf(part.toLocaleLowerCase());
            return idx === -1 ? null : ([idx, idx + part.length] as [number, number]);
          })
          .filter((r): r is [number, number] => r !== null);
  if (ranges.length === 0) return <>{text}</>;
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) nodes.push(text.slice(cursor, start));
    nodes.push(
      <span key={start} className={className}>
        {text.slice(start, end)}
      </span>,
    );
    cursor = end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return <>{nodes}</>;
}

/** 候选卡片：按固定模板参数渲染，歌名/歌手与目标一致处高亮 */
function CandidateCard({
  candidate,
  target,
  selected,
  onPick,
}: {
  candidate: CandidateDisplayTemplate;
  target: TargetTrackTemplate;
  selected: boolean;
  onPick: (songId: string) => void;
}) {
  return (
    <button
      onClick={() => onPick(candidate.id)}
      className={`flex w-full items-center gap-3 rounded-lg border p-2.5 text-left transition-colors ${
        selected
          ? 'border-primary bg-primary/10'
          : 'border-outline-variant bg-surface-container-lowest hover:border-primary'
      }`}
    >
      <CoverImage
        src={candidate.coverUrl}
        alt={candidate.album ?? candidate.title}
        size="lg"
        fallbackIcon="music_note"
        noReferrer
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-body-md text-body-md text-on-surface">
          <HighlightText
            text={candidate.title}
            target={target.title}
            className="font-medium text-primary"
          />
        </span>
        <span className="block truncate font-label-sm text-label-sm text-on-surface-variant">
          <HighlightArtist
            text={candidate.artist}
            target={target.artist}
            className="text-primary"
          />
        </span>
        {candidate.album && (
          <span className="block truncate font-label-sm text-label-sm text-outline">
            {candidate.album}
          </span>
        )}
      </span>
      {candidate.durationMs !== undefined && (
        <span className="shrink-0 font-label-mono text-label-mono text-outline">
          {formatDuration(candidate.durationMs)}
        </span>
      )}
      {selected && (
        <span className="material-symbols-outlined shrink-0 text-primary">check_circle</span>
      )}
    </button>
  );
}

/**
 * 同步待确认分步弹窗：一次展示一首同名歌曲的候选版本，
 * 选完自动进入下一首；全部选完才可确认创建歌单。
 * 挂载在 App 层，切换视图不丢失。
 * 布局：头部与底部固定，仅候选区域滚动（整体窗口不随内容撑开）。
 */
export default function ConfirmSyncDialog() {
  const { t } = useI18n();
  // 会话与选择状态在 appStore：切换视图不丢失，「稍后处理」收起后可从同步历史重新打开
  const session = useAppStore((s) => s.pendingConfirm);
  const selections = useAppStore((s) => s.confirmSelections);
  const skips = useAppStore((s) => s.confirmSkips);
  const confirming = useAppStore((s) => s.confirming);
  const selectChoice = useAppStore((s) => s.selectChoice);
  const skipChoice = useAppStore((s) => s.skipChoice);
  const dismissConfirm = useAppStore((s) => s.dismissConfirm);
  const setConfirming = useAppStore((s) => s.setConfirming);
  const upsertTask = useAppStore((s) => s.upsertTask);
  const resetConfirmSession = useAppStore((s) => s.resetConfirmSession);
  const setPendingConfirm = useAppStore((s) => s.setPendingConfirm);
  const [current, setCurrent] = useState(0);
  /** 「放弃选择」二次确认：首次点击进入待确认态 */
  const [abandonConfirm, setAbandonConfirm] = useState(false);

  // session 由 App 挂载条件保证非空（挂载即会话存在）
  const activeSession = session;
  if (!activeSession) return null;
  const { choices } = activeSession;
  const total = choices.length;
  const skippedThis = skips[current] === true;
  // 每首歌都已选定或已跳过时，才允许确认创建歌单
  const allDecided = choices.every((_, i) => selections[i] !== undefined || skips[i] === true);

  const handlePick = (songId: string) => {
    log.info('confirm.pick', '选择候选版本', {
      title: choice.query.title,
      songId,
    });
    selectChoice(current, songId);
    // 选完自动进入下一首（最后一首停留等待确认）
    if (current < total - 1) setCurrent((c) => Math.min(c + 1, total - 1));
  };

  /** 跳过当前这首：明确放弃该歌，不写入任何版本 */
  const handleSkip = () => {
    log.info('confirm.skip', '跳过当前歌曲', {
      title: choice.query.title,
      index: current,
    });
    skipChoice(current);
    if (current < total - 1) setCurrent((c) => Math.min(c + 1, total - 1));
  };

  const handlePrevious = () => {
    log.debug('confirm.previous', '回看上一首', { index: current });
    setCurrent((c) => Math.max(0, c - 1));
  };

  const handleAbandon = () => {
    if (abandonConfirm) {
      setAbandonConfirm(false);
      void handleCancelPending();
    } else {
      setAbandonConfirm(true);
    }
  };

  /** 弹窗确认：全部选择完成后调用主进程完成同步 */
  const handleConfirmSync = async () => {
    if (confirming) return;
    const { syncTaskId, target } = activeSession;
    // 每首歌要么选定一个版本、要么显式跳过；未决的 choice 阻止确认
    const sel = choices
      .map((_, i) => {
        if (skips[i]) return { choiceIndex: i, songId: '', skipped: true };
        const songId = selections[i];
        return typeof songId === 'string' ? { choiceIndex: i, songId } : null;
      })
      .filter((s): s is { choiceIndex: number; songId: string; skipped?: boolean } => s !== null);
    if (sel.length < choices.length) return;

    log.info('sync.confirm', '确认手动选择并继续同步', {
      targetPlatform: target,
      selections: sel.length,
    });
    setConfirming(true);
    try {
      const rep = await window.electronAPI.platforms.confirmSync(target, syncTaskId, sel);
      log.info('sync.confirm-done', '确认同步完成', {
        targetPlatform: target,
        playlistId: rep.playlistId,
        added: rep.added,
        failed: rep.failed.length,
      });

      if (rep.status === 'stopped') {
        // 确认后的写入被用户停止：任务归为 stopped，弹窗关闭（结果由任务中心原地更新任务卡）
        const { task } = activeSession;
        upsertTask({
          ...task,
          status: 'stopped',
          added: rep.added,
          failed: rep.failed.length,
          progress: 1,
          failedDetail: failedDetailLines(t, rep.failed),
          detail: rep.items,
          playlistId: rep.playlistId || undefined,
        });
        resetConfirmSession();
        return;
      }

      // 先建单流程：歌单已创建即为成功；空歌单（0 写入）如实提示，不再虚报失败
      const ok = rep.playlistId !== '';
      const { task } = activeSession;
      // 终态计数以最终明细为权威口径：行摘要与展开明细永远一致
      const counts = deriveTaskCounts(rep.items, {
        added: rep.added,
        failed: rep.failed.length,
      });
      upsertTask({
        ...task,
        name: rep.playlistName,
        status: ok ? 'done' : 'failed',
        total: rep.total,
        added: counts.added,
        failed: counts.failed,
        progress: 1,
        failedDetail: failedDetailLines(t, rep.failed),
        detail: rep.items,
        playlistId: rep.playlistId || undefined,
      });
      // 写入完成后直接关闭确认弹窗，结果由任务中心在任务卡上原地更新呈现
      resetConfirmSession();
    } catch (e) {
      log.error('sync.confirm-failed', '确认同步失败', e, { targetPlatform: target });
      // 主进程侧会话已失效：任务收敛为 failed（结果由任务中心原地更新任务卡呈现），
      // 同时关闭确认弹窗（会话无法再确认，重试可经同步历史重新执行）
      const { task } = activeSession;
      upsertTask({
        ...task,
        status: 'failed',
        progress: 1,
        failedDetail: [...task.failedDetail, userFacingErrorMessage(e, t('sync.failedGeneric'))],
      });
      resetConfirmSession();
    } finally {
      setConfirming(false);
    }
  };

  /** 弹窗取消：主进程放弃会话，任务归为已中断 */
  const handleCancelPending = async () => {
    log.info('sync.cancel-pending', '取消待确认同步', {
      taskId: activeSession.syncTaskId,
    });
    try {
      await window.electronAPI.platforms.cancelSync(activeSession.syncTaskId);
    } catch (e) {
      log.error('sync.cancel-pending-failed', '放弃同步会话失败', e, {
        taskId: activeSession.syncTaskId,
      });
    }
    const { task } = activeSession;
    upsertTask({
      ...task,
      status: 'interrupted',
      failedDetail: [...task.failedDetail, '任务已取消：用户放弃手动选择'],
    });
    resetConfirmSession();
  };

  /** 同名歌单冲突决策：增量更新（reuse）或新建（new），结果处理与逐首确认同构 */
  const handleResolveConflict = async (decision: PlaylistConflictDecision) => {
    if (confirming) return;
    const { syncTaskId, target } = activeSession;
    log.info('sync.resolve-conflict', '用户确认同名歌单处理方式', {
      targetPlatform: target,
      decision,
    });
    setConfirming(true);
    try {
      const rep = await window.electronAPI.platforms.confirmPlaylistConflict(
        target,
        syncTaskId,
        decision,
      );
      if (rep.status === 'choice-needed' && !rep.playlistConflict) {
        // 决策后匹配仍产生逐首候选：切换到候选选择弹窗（主进程已挂起新会话）
        const { task } = activeSession;
        const nextTask: SyncTaskRecord = {
          ...task,
          name: rep.playlistName,
          playlistId: rep.playlistId || undefined,
          progress: 1,
        };
        upsertTask(nextTask);
        setPendingConfirm({
          syncTaskId,
          task: nextTask,
          target,
          kind: 'songs',
          choices: rep.choices,
        });
        return;
      }

      if (rep.status === 'stopped') {
        const { task } = activeSession;
        upsertTask({
          ...task,
          status: 'stopped',
          added: rep.added,
          failed: rep.failed.length,
          progress: 1,
          failedDetail: failedDetailLines(t, rep.failed),
          detail: rep.items,
          playlistId: rep.playlistId || undefined,
        });
        resetConfirmSession();
        return;
      }

      const ok = rep.playlistId !== '';
      const { task } = activeSession;
      const counts = deriveTaskCounts(rep.items, {
        added: rep.added,
        failed: rep.failed.length,
      });
      upsertTask({
        ...task,
        name: rep.playlistName,
        status: ok ? 'done' : 'failed',
        total: rep.total,
        added: counts.added,
        failed: counts.failed,
        progress: 1,
        failedDetail: failedDetailLines(t, rep.failed),
        detail: rep.items,
        playlistId: rep.playlistId || undefined,
      });
      resetConfirmSession();
    } catch (e) {
      log.error('sync.resolve-conflict-failed', '确认同名歌单处理方式失败', e, {
        targetPlatform: target,
      });
      const { task } = activeSession;
      upsertTask({
        ...task,
        status: 'failed',
        progress: 1,
        failedDetail: [...task.failedDetail, userFacingErrorMessage(e, t('sync.failedGeneric'))],
      });
      resetConfirmSession();
    } finally {
      setConfirming(false);
    }
  };

  // 同名歌单冲突会话：决策弹窗（增量更新 / 新建），独立于逐首候选选择流程
  if (activeSession.kind === 'playlist-conflict' && activeSession.playlistConflict) {
    return (
      <PlaylistConflictDialog
        conflict={activeSession.playlistConflict}
        confirming={confirming}
        onResolve={handleResolveConflict}
        onCancel={handleCancelPending}
      />
    );
  }

  // songs 会话防御：候选为空（上游异常/会话恢复数据缺失）时直接不渲染，
  // 避免下方 choice 取到 undefined 崩溃；冲突决策弹窗不依赖 choices，不受影响。
  if (total === 0) return null;
  const choice = choices[Math.min(current, total - 1)];
  // 目标歌曲模板（固定参数，供高亮比对与展示）
  const target: TargetTrackTemplate = {
    title: choice.query.title,
    artist: choice.query.artist,
  };

  return (
    <div className="dialog-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="dialog-panel-enter flex h-[32rem] max-h-[85vh] w-[36rem] flex-col overflow-hidden rounded-lg border border-outline-variant bg-surface-container">
        {/* 选择态：头部与底部固定，仅候选区域滚动 */}
        <>
          <div className="flex items-center justify-between border-b border-outline-variant px-5 py-3">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-tertiary">playlist_add_check</span>
              <p className="font-body-md text-body-md font-medium">{t('confirmDialog.title')}</p>
            </div>
            <div className="flex items-center gap-3">
              <span className="font-label-sm text-label-sm text-on-surface-variant">
                {t('confirmDialog.step', { current: current + 1, total })}
              </span>
              {/* 稍后处理：仅收起弹窗，会话保留，可随时从同步历史重新打开 */}
              <button
                onClick={dismissConfirm}
                disabled={confirming}
                title={t('confirmDialog.dismiss')}
                className="flex items-center gap-1 rounded-md border border-outline-variant px-2 py-1 font-label-sm text-label-sm text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-40"
              >
                <span className="material-symbols-outlined text-sm">schedule</span>
                {t('confirmDialog.dismiss')}
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {/* 目标歌曲（用户歌单里的歌名与歌手） */}
            <div className="rounded-lg border border-outline-variant bg-surface-container-low p-3">
              <p className="font-label-mono text-label-mono text-outline">TARGET TRACK</p>
              <p className="mt-1 font-body-md text-body-md font-medium">{target.title}</p>
              {target.artist && (
                <p className="font-label-md text-label-md text-on-surface-variant">
                  {target.artist}
                </p>
              )}
            </div>

            {skippedThis && (
              <p className="mt-3 flex items-center gap-1.5 rounded-lg border border-secondary/40 bg-secondary/10 px-3 py-2 font-label-sm text-label-sm text-secondary">
                <span className="material-symbols-outlined text-sm">skip_next</span>
                {t('confirmDialog.skippedNote')}
              </p>
            )}

            <p className="mt-4 font-label-sm text-label-sm text-on-surface-variant">
              {t('confirmDialog.pickHint')}
            </p>

            {/* 候选版本列表：按固定模板渲染（封面 + 歌名 + 歌手 + 专辑 + 时长） */}
            <ul className="mt-2 space-y-2">
              {choice.candidates.map((c) => (
                <li key={c.id}>
                  <CandidateCard
                    candidate={c}
                    target={target}
                    selected={selections[current] === c.id}
                    onPick={handlePick}
                  />
                </li>
              ))}
            </ul>

            {/* 跳过选项：让用户明确知道跳过的是哪一首；已跳过时可点击候选重新选择 */}
            <button
              onClick={handleSkip}
              disabled={confirming || skippedThis}
              title={skippedThis ? t('confirmDialog.skippedNote') : t('confirmDialog.skipHint')}
              className={`mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed px-3 py-2 font-label-md text-label-md transition-colors ${
                skippedThis
                  ? 'border-secondary/50 bg-secondary/10 text-secondary'
                  : 'border-outline-variant text-on-surface-variant hover:border-secondary hover:text-secondary'
              } disabled:opacity-60`}
            >
              <span className="material-symbols-outlined text-sm">skip_next</span>
              {skippedThis ? t('confirmDialog.skippedNote') : t('confirmDialog.skipThis')}
            </button>
          </div>

          {/* 底部操作：上一首 / 取消 / 确认 */}
          <div className="flex items-center gap-2 border-t border-outline-variant px-5 py-3">
            <button
              onClick={handlePrevious}
              disabled={current === 0 || confirming}
              className="flex items-center gap-1 rounded-lg border border-outline-variant px-3 py-2 font-label-md text-label-md text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-40"
            >
              <span className="material-symbols-outlined text-sm">arrow_back</span>
              {t('confirmDialog.previous')}
            </button>
            <button
              onClick={handleAbandon}
              disabled={confirming}
              className={`flex items-center gap-1 rounded-lg border px-3 py-2 font-label-md text-label-md transition-colors disabled:opacity-40 ${
                abandonConfirm
                  ? 'border-error bg-error/10 text-error hover:bg-error/15'
                  : 'border-outline-variant text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface'
              }`}
            >
              <span className="material-symbols-outlined text-sm">
                {abandonConfirm ? 'warning' : 'close'}
              </span>
              {abandonConfirm ? t('confirmDialog.abandonConfirm') : t('confirmDialog.abandon')}
            </button>
            <button
              onClick={() => void handleConfirmSync()}
              disabled={confirming || !allDecided}
              className="ml-auto flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 font-label-md text-label-md font-medium text-on-primary transition-colors hover:bg-primary/85 disabled:opacity-40"
            >
              <span className="material-symbols-outlined text-sm">
                {confirming ? 'progress_activity' : 'task_alt'}
              </span>
              {confirming ? t('confirmDialog.confirming') : t('textCreator.confirmAndCreate')}
            </button>
          </div>
        </>
      </div>
    </div>
  );
}

/**
 * 同名歌单冲突决策弹窗：目标平台已存在同名歌单（如上次同步创建），
 * 提供「增量更新到该歌单」与「新建（自动换名）」两个选项，取消则放弃同步。
 */
function PlaylistConflictDialog({
  conflict,
  confirming,
  onResolve,
  onCancel,
}: {
  conflict: PlaylistConflict;
  confirming: boolean;
  onResolve: (decision: PlaylistConflictDecision) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const linked = conflict.linkedFromSync === true;
  return (
    <div className="dialog-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="dialog-panel-enter flex w-[30rem] max-w-full flex-col overflow-hidden rounded-lg border border-outline-variant bg-surface-container">
        <div className="flex items-center justify-between border-b border-outline-variant px-5 py-3">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-tertiary">playlist_add</span>
            <p className="font-body-md text-body-md font-medium">
              {t(linked ? 'playlistConflict.linkedTitle' : 'playlistConflict.title')}
            </p>
          </div>
          <button
            onClick={onCancel}
            disabled={confirming}
            title={t('playlistConflict.cancel')}
            className="flex items-center gap-1 rounded-md border border-outline-variant px-2 py-1 font-label-sm text-label-sm text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-40"
          >
            <span className="material-symbols-outlined text-sm">close</span>
            {t('playlistConflict.cancel')}
          </button>
        </div>

        <div className="flex flex-col gap-3 p-5">
          <p className="font-body-sm text-body-sm text-on-surface">
            {t(linked ? 'playlistConflict.linkedMessage' : 'playlistConflict.message', {
              name: conflict.existingPlaylistName,
            })}
          </p>
          <button
            onClick={() => onResolve('reuse')}
            disabled={confirming}
            className="flex w-full items-center gap-3 rounded-lg border border-primary bg-primary/10 p-3 text-left transition-colors hover:bg-primary/15 disabled:opacity-40"
          >
            <span className="material-symbols-outlined text-primary">library_add</span>
            <span className="min-w-0 flex-1">
              <span className="block font-body-md text-body-md font-medium text-on-surface">
                {t('playlistConflict.reuse', { name: conflict.existingPlaylistName })}
              </span>
              <span className="block font-label-sm text-label-sm text-on-surface-variant">
                {t(linked ? 'playlistConflict.linkedReuseHint' : 'playlistConflict.reuseHint')}
              </span>
            </span>
          </button>
          <button
            onClick={() => onResolve('new')}
            disabled={confirming}
            className="flex w-full items-center gap-3 rounded-lg border border-outline-variant p-3 text-left transition-colors hover:border-primary hover:bg-surface-container-low disabled:opacity-40"
          >
            <span className="material-symbols-outlined text-on-surface-variant">add_box</span>
            <span className="min-w-0 flex-1">
              <span className="block font-body-md text-body-md font-medium text-on-surface">
                {t('playlistConflict.new', { name: conflict.suggestedName })}
              </span>
              <span className="block font-label-sm text-label-sm text-on-surface-variant">
                {t('playlistConflict.newHint')}
              </span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
