import { useMemo, useState } from 'react';
import type { MatchQuery } from '@core/models/match';
import { createRendererLogger } from '../logging/rendererLogger';
import type { SyncTaskRecord, SyncTaskStatus } from '@core/models/sync';
import { useI18n } from '../i18n';
import { useSyncRunner } from '../sync/useSyncRunner';
import { songDupKey } from '../sync/helpers';
import { selectIntervenableIds, useAppStore } from '../stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import LoadMoreSentinel from './LoadMoreSentinel';
import { notify } from './toast';
import TaskRow from './TaskRow';

const log = createRendererLogger('renderer.sync-history');

/** 任务列表滚动分页：首屏渲染条数 */
const TASK_PAGE_SIZE = 200;

/** 统计项筛选按钮：多选状态下高亮，点击切换 */
function FilterChip({
  label,
  count,
  countClass,
  active,
  onClick,
  title,
}: {
  label: string;
  count: number;
  countClass: string;
  active: boolean;
  onClick: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      onClick={onClick}
      className={`rounded-md px-2 py-0.5 transition-colors ${
        active
          ? 'bg-surface-container-high font-medium text-on-surface'
          : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
      }`}
    >
      {label} <span className={`font-medium ${countClass}`}>{count}</span>
    </button>
  );
}


export default function SyncHistory() {
  const { t } = useI18n();
  // 共享状态经 appStore 订阅：任务表、可介入任务、待确认数（单行展示由 TaskRow 自订阅）
  const tasks = useAppStore((s) => s.tasks);
  const intervenableIds = useAppStore(useShallow(selectIntervenableIds));
  const pendingChoicesCount = useAppStore((s) => s.pendingConfirm?.choices.length ?? 0);
  const navigate = useAppStore((s) => s.navigate);
  const clearTasks = useAppStore((s) => s.clearTasks);
  const setConfirmDismissed = useAppStore((s) => s.setConfirmDismissed);
  // 重新执行独立 runner 实例（与各入口组件互不干扰，进度按 taskId 过滤）
  const { run: runRetry } = useSyncRunner();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // 滚动分页：只渲染已加载部分，哨兵触发时追加下一页
  const [visibleCount, setVisibleCount] = useState(TASK_PAGE_SIZE);
  /** 任务列表排序：默认最新优先（按创建时间），可切换为最早优先 */
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  /** 状态多选筛选：空集合表示默认「全部任务」 */
  const [statusFilter, setStatusFilter] = useState<SyncTaskStatus[]>([]);
  const filteredTasks = useMemo(
    () =>
      statusFilter.length === 0
        ? tasks
        : tasks.filter((task) => statusFilter.includes(task.status)),
    [tasks, statusFilter],
  );
  const toggleStatusFilter = (status: SyncTaskStatus) => {
    setStatusFilter((prev) =>
      prev.includes(status) ? prev.filter((s) => s !== status) : [...prev, status],
    );
  };
  const sortedTasks = useMemo(() => {
    const sorted = [...filteredTasks];
    sorted.sort((a, b) => {
      const am = a.createdAtMs ?? 0;
      const bm = b.createdAtMs ?? 0;
      if (am !== bm) return sortOrder === 'newest' ? bm - am : am - bm;
      // 精确时间戳缺失的历史任务：以可读时间字符串兜底
      return sortOrder === 'newest'
        ? b.createdAt.localeCompare(a.createdAt)
        : a.createdAt.localeCompare(b.createdAt);
    });
    return sorted;
  }, [filteredTasks, sortOrder]);
  const visibleTasks = sortedTasks.slice(0, visibleCount);
  const running = tasks.filter((task) => task.status === 'running').length;
  const done = tasks.filter((task) => task.status === 'done').length;
  const failed = tasks.filter((task) => task.status === 'failed').length;
  const interrupted = tasks.filter((task) => task.status === 'interrupted').length;
  const stopped = tasks.filter((task) => task.status === 'stopped').length;

  const handleNewTask = () => {
    log.info('sync.new-task', '新建同步任务');
    navigate('create');
  };

  /** 重新打开待确认窗口 */
  const handleGoConfirm = () => {
    log.info('sync.go-confirm', '重新打开待确认窗口');
    setConfirmDismissed(false);
    navigate('create');
  };

  /**
   * 重新执行未成功任务：复用原始输入清单，已匹配项直接复用上次查询到的
   * 目标资源（跳过搜索），其余项重新搜索判定；产生新的任务记录，原历史记录保留。
   */
  const handleRetryTask = async (task: SyncTaskRecord) => {
    // 原始输入优先；旧任务缺失时按明细 index 重建（choice 项 query 为当时判定用的候选）
    const queries: MatchQuery[] =
      task.rawInput.length > 0
        ? task.rawInput
        : [...task.detail].sort((a, b) => a.index - b.index).map((d) => d.query);
    if (queries.length === 0) {
      notify('error', t('toast.syncFailedTitle'), t('syncHistory.retryNoInput'));
      return;
    }
    // 已匹配项：dupKey -> songId（连同目标资源关键信息），主进程 lookupMapping 命中后直接复用
    const reuseMatches = task.detail
      .filter((d) => d.status === 'matched' && typeof d.songId === 'string' && d.songId !== '')
      .map((d) => ({
        key: songDupKey(d.query),
        songId: d.songId as string,
        matchedSong: d.matchedSong,
      }));
    log.info('sync.retry', '重新执行同步任务', {
      taskId: task.id,
      queries: queries.length,
      reuse: reuseMatches.length,
    });
    await runRetry({
      targetPlatform: task.targetPlatform,
      queries,
      name: task.name,
      source: task.source,
      reuseMatches,
    });
  };

  const [clearConfirm, setClearConfirm] = useState(false);

  return (
    <div>
      <div className="flex items-start justify-between">
        <div>
          <h1 className="mt-1 font-headline-lg text-headline-lg font-semibold">
            {t('syncHistory.title')}
          </h1>
        </div>
        <button
          onClick={handleNewTask}
          className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 font-label-md text-label-md font-medium text-on-primary transition-colors hover:bg-primary/85"
        >
          <span className="material-symbols-outlined text-sm">add</span>
          {t('syncHistory.newTask')}
        </button>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-2 font-label-sm text-label-sm text-on-surface-variant">
        <span className="material-symbols-outlined text-sm">terminal</span>
        <span>{t('syncHistory.logTitle')}</span>
        <span className="mx-2 h-3 w-px bg-outline-variant" />
        <FilterChip
          label={t('syncHistory.allTasks')}
          count={tasks.length}
          countClass="text-on-surface"
          active={statusFilter.length === 0}
          onClick={() => setStatusFilter([])}
          title={t('syncHistory.filterHint')}
        />
        <FilterChip
          label={t('syncHistory.running')}
          count={running}
          countClass="text-tertiary"
          active={statusFilter.includes('running')}
          onClick={() => toggleStatusFilter('running')}
        />
        <FilterChip
          label={t('syncHistory.done')}
          count={done}
          countClass="text-primary"
          active={statusFilter.includes('done')}
          onClick={() => toggleStatusFilter('done')}
        />
        <FilterChip
          label={t('syncHistory.interrupted')}
          count={interrupted}
          countClass="text-secondary"
          active={statusFilter.includes('interrupted')}
          onClick={() => toggleStatusFilter('interrupted')}
        />
        {(stopped > 0 || statusFilter.includes('stopped')) && (
          <FilterChip
            label={t('syncHistory.statusStopped')}
            count={stopped}
            countClass="text-secondary"
            active={statusFilter.includes('stopped')}
            onClick={() => toggleStatusFilter('stopped')}
          />
        )}
        <FilterChip
          label={t('syncHistory.failed')}
          count={failed}
          countClass="text-error"
          active={statusFilter.includes('failed')}
          onClick={() => toggleStatusFilter('failed')}
        />
        {pendingChoicesCount > 0 && (
          <button
            onClick={() => {
              log.info('sync.go-confirm', '前往确认待选歌曲', { count: pendingChoicesCount });
              handleGoConfirm();
            }}
            className="flex items-center gap-1 rounded-full border border-tertiary px-2.5 py-0.5 font-label-sm text-label-sm text-tertiary transition-colors hover:bg-tertiary/10"
          >
            <span className="material-symbols-outlined text-sm">fact_check</span>
            {t('syncHistory.awaitingConfirm', { count: pendingChoicesCount })} ·{' '}
            {t('syncHistory.goConfirm')}
          </button>
        )}
        <span className="ml-auto flex items-center gap-2 font-label-mono text-label-mono text-outline">
          {tasks.length > 0 && (
            <button
              onClick={() => {
                const next = sortOrder === 'newest' ? 'oldest' : 'newest';
                log.info('sync.sort-toggle', '切换任务排序', { order: next });
                setSortOrder(next);
              }}
              title={t('syncHistory.sortHint')}
              className="flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors hover:bg-surface-container-high hover:text-on-surface"
            >
              <span className="material-symbols-outlined text-sm">
                {sortOrder === 'newest' ? 'south' : 'north'}
              </span>
              {sortOrder === 'newest' ? t('syncHistory.sortNewest') : t('syncHistory.sortOldest')}
            </button>
          )}
          <span className="material-symbols-outlined text-sm">database</span>
          {tasks.length > 0 && (
            <button
              onClick={() => {
                if (clearConfirm) {
                  log.info('sync.clear-all', '确认清空同步历史', { count: tasks.length });
                  clearTasks();
                  setClearConfirm(false);
                } else {
                  setClearConfirm(true);
                }
              }}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                clearConfirm
                  ? 'bg-error/10 text-error hover:bg-error/15'
                  : 'hover:bg-surface-container-high hover:text-on-surface'
              }`}
            >
              {clearConfirm ? t('syncHistory.clearAllConfirm') : t('syncHistory.clearAll')}
            </button>
          )}
        </span>
      </div>

      <div className="mt-4 flex flex-col gap-3">
        {sortedTasks.length === 0 && (
          <div className="flex flex-col items-center rounded-lg border border-dashed border-outline-variant bg-surface-container-low px-6 py-14 text-center">
            <span className="material-symbols-outlined text-5xl text-outline">sync_alt</span>
            <p className="mt-3 font-body-md text-body-md text-on-surface-variant">
              {tasks.length === 0 ? t('syncHistory.empty') : t('syncHistory.filterEmpty')}
            </p>
            <p className="mt-1 font-label-sm text-label-sm text-outline">
              {tasks.length === 0 ? t('syncHistory.emptyHint') : t('syncHistory.filterEmptyHint')}
            </p>
            <button
              onClick={tasks.length === 0 ? handleNewTask : () => setStatusFilter([])}
              className="mt-4 flex items-center gap-2 rounded-lg border border-outline-variant px-4 py-2 font-label-md text-label-md text-primary transition-colors hover:bg-surface-container-high"
            >
              <span className="material-symbols-outlined text-sm">
                {tasks.length === 0 ? 'add' : 'filter_alt_off'}
              </span>
              {tasks.length === 0 ? t('syncHistory.firstTask') : t('syncHistory.allTasks')}
            </button>
          </div>
        )}

        {visibleTasks.map((task, i) => {
          const expanded = expandedId === task.id;
          const intervenable = intervenableIds.includes(task.id);
          return (
            <TaskRow
              key={task.id}
              task={task}
              index={i}
              expanded={expanded}
              intervenable={intervenable}
              onToggle={() => setExpandedId(expanded ? null : task.id)}
              onRetry={(t) => void handleRetryTask(t)}
            />
          );
        })}
        {sortedTasks.length > visibleCount && (
          <LoadMoreSentinel
            onVisible={() =>
              setVisibleCount((c) => Math.min(sortedTasks.length, c + TASK_PAGE_SIZE))
            }
          />
        )}
      </div>
    </div>
  );
}
