import type { PlatformSong } from '@core/models/platform';
import { createRendererLogger } from '../logging/rendererLogger';
import type { SyncItemResult, SyncTaskRecord, SyncTaskStatus } from '@core/models/sync';
import { useI18n } from '../i18n';
import type { TranslationKey, TranslateParams } from '../i18n/translations';
import { syncItemTitle } from '../sync/helpers';
import { syncSourceLabel, isLocalSource, sourcePlatformId } from '../sync/sourceLabel';
import { userFacingErrorMessage } from '../utils/ipcError';
import { notifyError } from '../utils/notifyError';
import { deriveTaskCounts, firstFailureReason, taskSummaryKind } from '@core/sync/taskStats';
import { useAppStore } from '../stores/appStore';
import SongList from './SongList';
import PlatformLogo from './PlatformLogo';
import ProgressBar from './ProgressBar';

const log = createRendererLogger('renderer.sync-history');

type Translate = (key: TranslationKey, params?: TranslateParams) => string;

/** 除成功外的结束态：允许重新执行（复用上次已匹配数据） */
const RETRYABLE_STATUSES: SyncTaskStatus[] = ['failed', 'interrupted', 'stopped'];

/** 任务状态元数据：图标 / 颜色 / 文案键 一处定义 */
const STATUS_META: Record<
  SyncTaskStatus,
  { icon: string; color: string; labelKey: TranslationKey }
> = {
  running: {
    icon: 'progress_activity',
    color: 'text-tertiary',
    labelKey: 'syncHistory.statusRunning',
  },
  done: { icon: 'check_circle', color: 'text-primary', labelKey: 'syncHistory.statusDone' },
  interrupted: {
    icon: 'pause_circle',
    color: 'text-secondary',
    labelKey: 'syncHistory.statusInterrupted',
  },
  stopped: { icon: 'stop_circle', color: 'text-secondary', labelKey: 'syncHistory.statusStopped' },
  failed: { icon: 'error_outline', color: 'text-error', labelKey: 'syncHistory.statusFailed' },
};

/**
 * 任务时间显示：优先按精确时间戳（绝对时间）实时格式化——
 * OS 修改时区后所有任务自动按新时区换算展示，不会留下旧时区的时间快照；
 * 历史任务缺失时间戳时回退展示存储的可读时间字符串。
 */
function taskTimeText(task: SyncTaskRecord, formatDateTime: (date: Date) => string): string {
  if (task.createdAtMs && task.createdAtMs > 0) return formatDateTime(new Date(task.createdAtMs));
  return task.createdAt;
}

/** 失败/跳过项的原因文案（稳定 reason 码翻译，平台原始错误透传） */
function failedReasonText(t: Translate, item: SyncItemResult): string {
  const title = syncItemTitle(item.query);
  switch (item.reason) {
    case 'no-match':
      return t('sync.failedNoMatch', { title });
    case 'unresolved':
      return t('sync.failedUnresolved', { title });
    case 'rate-limited':
      return t('sync.failedRateLimited');
    case 'skipped':
      return t('syncHistory.itemSkipped');
    default:
      // 展示处兜底：历史任务明细可能存有旧版原始错误，统一过滤技术性报错
      return userFacingErrorMessage(item.message ?? '', t('sync.failedGeneric'));
  }
}

/**
 * 失败原因行的展示兜底：技术性报错过滤为通用文案；
 * 「歌名（原因）」格式行在原因不可展示时保留歌名部分，不丢上下文。
 */
function failedDetailLine(t: Translate, line: string): string {
  const friendly = userFacingErrorMessage(line, '');
  if (friendly) return friendly;
  const idx = line.indexOf('（');
  return idx > 0 ? line.slice(0, idx) : t('sync.failedGeneric');
}

/** 明细项在模板中的稳定 id（组内唯一） */
function itemId(item: SyncItemResult): string {
  return `${item.status}-${item.index}-${item.songId ?? ''}`;
}

/**
 * 同步明细 → 模板所需的 PlatformSong 视图（明细无封面）。
 * 已匹配项优先展示目标平台资源的真实关键信息（供后续直接使用），缺失时按 query 透传。
 */
function toSong(item: SyncItemResult): PlatformSong {
  const target = item.matchedSong;
  return {
    id: itemId(item),
    title: target?.title ?? item.query.title,
    artist: target?.artist ?? item.query.artist ?? '',
    album: target?.album ?? item.query.album,
    durationMs: item.query.durationMs,
  };
}

function StopTaskButton({ onStop, size = 'sm' }: { onStop: () => void; size?: 'sm' | 'md' }) {
  const { t } = useI18n();
  const md = size === 'md';
  const buttonCls = md
    ? 'flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-label-md text-label-md transition-colors'
    : 'flex items-center gap-1 rounded-md border px-2 py-1 font-label-sm text-label-sm transition-colors';
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onStop();
      }}
      title={t('syncHistory.stopTask')}
      className={`${buttonCls} border-error text-error hover:bg-error/10`}
    >
      <span className="material-symbols-outlined text-sm">stop</span>
      {t('syncHistory.stopTask')}
    </button>
  );
}

function TaskDetailSection({
  task,
  intervenable,
  onStop,
}: {
  task: SyncTaskRecord;
  intervenable: boolean;
  onStop: () => void;
}) {
  const { t } = useI18n();
  const matched = task.detail.filter((i) => i.status === 'matched');
  const choices = task.detail.filter((i) => i.status === 'choice');
  const existed = task.detail.filter((i) => i.status === 'existed');
  const failedItems = task.detail.filter((i) => i.status === 'failed' || i.status === 'skipped');
  const failedMeta = new Map(
    failedItems.map((item) => [
      itemId(item),
      { text: failedReasonText(t, item), skipped: item.status === 'skipped' },
    ]),
  );

  return (
    <div className="mt-3 border-t border-outline-variant pt-3">
      {task.detail.length === 0 ? (
        task.failedDetail.length > 0 ? (
          <ul className="space-y-1 font-label-sm text-label-sm text-error">
            {task.failedDetail.map((f, i) => (
              <li key={i}>· {failedDetailLine(t, f)}</li>
            ))}
          </ul>
        ) : (
          <p className="font-label-sm text-label-sm text-outline">{t('syncHistory.detailEmpty')}</p>
        )
      ) : (
        <div>
          {(task.status === 'failed' || task.status === 'interrupted') &&
            task.failedDetail.length > 0 && (
              <ul className="mb-3 space-y-1 font-label-sm text-label-sm text-error">
                {task.failedDetail.map((f, i) => (
                  <li key={i}>· {failedDetailLine(t, f)}</li>
                ))}
              </ul>
            )}
          <div className="max-h-96 space-y-3 overflow-y-auto">
            {matched.length > 0 && (
              <section>
                <p className="flex items-center gap-1.5 font-label-sm text-label-sm font-medium text-primary">
                  <span className="material-symbols-outlined text-sm">check_circle</span>
                  {t('syncHistory.matchedSection', { count: matched.length })}
                </p>
                <SongList
                  songs={matched.map(toSong)}
                  showIndex={false}
                  showCover={false}
                  className="mt-1"
                />
              </section>
            )}

            {choices.length > 0 && (
              <section>
                <p className="flex items-center gap-1.5 font-label-sm text-label-sm font-medium text-tertiary">
                  <span className="material-symbols-outlined text-sm">help</span>
                  {t('syncHistory.choiceSection', { count: choices.length })}
                </p>
                <SongList
                  songs={choices.map(toSong)}
                  showIndex={false}
                  showCover={false}
                  className="mt-1"
                />
              </section>
            )}

            {existed.length > 0 && (
              <section>
                <p className="flex items-center gap-1.5 font-label-sm text-label-sm font-medium text-on-surface-variant">
                  <span className="material-symbols-outlined text-sm">task_alt</span>
                  {t('syncHistory.existedSection', { count: existed.length })}
                </p>
                <SongList
                  songs={existed.map(toSong)}
                  showIndex={false}
                  showCover={false}
                  className="mt-1"
                />
              </section>
            )}

            {failedItems.length > 0 && (
              <section>
                <p className="flex items-center gap-1.5 font-label-sm text-label-sm font-medium text-error">
                  <span className="material-symbols-outlined text-sm">error_outline</span>
                  {t('syncHistory.failedSection', { count: failedItems.length })}
                </p>
                <SongList
                  songs={failedItems.map(toSong)}
                  showIndex={false}
                  showCover={false}
                  className="mt-1"
                  renderSubtitle={(s) => {
                    const meta = failedMeta.get(s.id);
                    if (!meta) return null;
                    return (
                      <span className={meta.skipped ? 'text-secondary' : 'text-error'}>
                        {meta.text}
                      </span>
                    );
                  }}
                  renderAction={(s) => {
                    const meta = failedMeta.get(s.id);
                    if (!meta) return null;
                    return (
                      <span
                        className={`material-symbols-outlined text-sm ${
                          meta.skipped ? 'text-secondary' : 'text-error'
                        }`}
                      >
                        {meta.skipped ? 'skip_next' : 'error_outline'}
                      </span>
                    );
                  }}
                />
              </section>
            )}

            {intervenable && (
              <div className="pt-1">
                <p className="font-label-sm text-label-sm text-on-surface-variant">
                  {t('syncHistory.stuckHint')}
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <StopTaskButton size="md" onStop={onStop} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface TaskRowProps {
  task: SyncTaskRecord;
  index: number;
  expanded: boolean;
  intervenable: boolean;
  onToggle: () => void;
  /** 重新执行（SyncHistory 持有独立 runner 实例，进度按 taskId 过滤） */
  onRetry: (task: SyncTaskRecord) => void;
}

/**
 * 同步历史单行：状态/来源 → 目标/时间/操作 + 行摘要 + 可展开的逐首明细。
 * 从 SyncHistory 抽出：停止、删除、来源解析与摘要计数自包含，父级只传数据与重试回调。
 */
export default function TaskRow({
  task,
  index,
  expanded,
  intervenable,
  onToggle,
  onRetry,
}: TaskRowProps) {
  const { t, formatDateTime } = useI18n();
  const platforms = useAppStore((s) => s.platforms);
  const removeTask = useAppStore((s) => s.removeTask);
  const statusMeta = STATUS_META[task.status];
  const target = platforms.find((p) => p.id === task.targetPlatform);
  // 平台歌单导入携带来源平台 id：行内展示「A 平台 → B 平台」而非笼统的「歌单导入」
  const sourcePlatform = sourcePlatformId(task.source);
  const sourceMeta = sourcePlatform ? platforms.find((p) => p.id === sourcePlatform) : null;
  // 行摘要计数以逐首明细为权威口径（空明细回退标量），与展开详情保持一致
  const counts = deriveTaskCounts(task.detail, { added: task.added, failed: task.failed });

  const handleStop = async () => {
    log.info('sync.stop-task', '停止同步任务', { taskId: task.id });
    try {
      await window.electronAPI.platforms.stopSync(task.id);
    } catch (e) {
      log.error('sync.stop-task-failed', '停止任务失败', e, { taskId: task.id });
      notifyError(e, t('toast.syncFailedTitle'));
    }
  };

  return (
    <div
      onClick={() => {
        log.debug('sync.toggle-detail', '展开/收起任务详情', { taskId: task.id });
        onToggle();
      }}
      className="list-item-enter cursor-pointer rounded-lg border border-outline-variant bg-surface-container-low p-4 transition-colors hover:border-outline"
      style={{ animationDelay: `${Math.min(index, 15) * 24}ms` }}
    >
      <div className="flex items-center justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`material-symbols-outlined text-base ${statusMeta.color} ${
              task.status === 'running' ? 'animate-spin' : ''
            }`}
          >
            {statusMeta.icon}
          </span>
          <p className="truncate font-body-md text-body-md font-medium">{task.name}</p>
          <span className="flex shrink-0 items-center gap-2 font-label-sm text-label-sm text-on-surface-variant">
            <span className="flex items-center gap-1">
              {sourcePlatform ? (
                <PlatformLogo
                  platform={sourcePlatform}
                  name={sourceMeta?.name ?? sourcePlatform}
                  icon={sourceMeta?.icon ?? 'library_music'}
                  size="h-4 w-4"
                  iconSize="text-sm"
                />
              ) : isLocalSource(task.source) ? (
                <PlatformLogo
                  platform="local"
                  name={t('syncHistory.sourceLocalPlaylist')}
                  icon="description"
                  size="h-4 w-4"
                  iconSize="text-sm"
                />
              ) : (
                <span className="material-symbols-outlined text-sm">description</span>
              )}
              {sourcePlatform
                ? (sourceMeta?.name ?? sourcePlatform)
                : syncSourceLabel(task.source, t)}
            </span>
            <span className="material-symbols-outlined text-sm text-outline">arrow_forward</span>
            <span className="flex items-center gap-1" title={target?.name ?? task.targetPlatform}>
              <PlatformLogo
                platform={task.targetPlatform}
                name={target?.name ?? task.targetPlatform}
                icon={target?.icon ?? 'library_music'}
                size="h-4 w-4"
                iconSize="text-sm"
              />
              <span>{target?.name ?? task.targetPlatform}</span>
            </span>
          </span>
          <span className="material-symbols-outlined text-sm text-outline">
            {expanded ? 'expand_less' : 'expand_more'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {intervenable && <StopTaskButton onStop={() => void handleStop()} />}
          {RETRYABLE_STATUSES.includes(task.status) && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                log.info('sync.retry-task', '重新执行同步任务', { taskId: task.id });
                onRetry(task);
              }}
              disabled={task.detail.length === 0 && task.rawInput.length === 0}
              title={t('syncHistory.retryTaskHint')}
              className="flex items-center gap-1 rounded-md border border-outline-variant px-2 py-1 font-label-sm text-label-sm text-primary transition-colors hover:bg-primary/10 disabled:opacity-40"
            >
              <span className="material-symbols-outlined text-sm">replay</span>
              {t('syncHistory.retryTask')}
            </button>
          )}
          <span className="rounded-full bg-surface-container-highest px-2 py-0.5 font-label-sm text-label-sm text-on-surface-variant">
            {t(statusMeta.labelKey)}
          </span>
          <span className="font-label-mono text-label-mono text-outline">
            {taskTimeText(task, formatDateTime)}
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              log.info('sync.remove-task', '删除同步任务', { taskId: task.id });
              removeTask(task.id);
            }}
            disabled={task.status === 'running'}
            title={t('syncHistory.removeTask')}
            className="flex items-center rounded-md p-1 text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-error disabled:opacity-40"
          >
            <span className="material-symbols-outlined text-base">delete</span>
          </button>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2 font-label-sm text-label-sm text-on-surface-variant">
        {taskSummaryKind(task.status) === 'progress' && (
          <span className="flex items-center gap-1 text-tertiary">
            <span className="material-symbols-outlined text-sm">refresh</span>
            {t('syncHistory.matchingProgress', {
              current: Math.round(task.progress * task.total),
              total: task.total,
            })}
          </span>
        )}
        {taskSummaryKind(task.status) === 'counts' && (
          <span>
            {t('syncHistory.success')} <span className="text-primary">{task.added}</span>
            {counts.failed > 0 && (
              <>
                {' '}
                {t('syncHistory.failedCount')} <span className="text-error">{counts.failed}</span>
              </>
            )}
          </span>
        )}
        {taskSummaryKind(task.status) === 'failure' && (
          <span className="flex items-center gap-1 text-error">
            <span className="material-symbols-outlined text-sm">error_outline</span>
            {userFacingErrorMessage(firstFailureReason(task) ?? '', t('sync.failedGeneric'))}
          </span>
        )}
      </div>

      {task.status === 'running' && (
        <div className="mt-3">
          <ProgressBar ratio={task.progress} />
        </div>
      )}

      {expanded && (
        <div className="detail-enter">
          <TaskDetailSection
            task={task}
            intervenable={intervenable}
            onStop={() => void handleStop()}
          />
        </div>
      )}
    </div>
  );
}
