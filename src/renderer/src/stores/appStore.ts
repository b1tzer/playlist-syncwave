import { create } from 'zustand';
import type { PlatformAccount, PlatformMeta } from '@core/models/platform';
import type { PendingConfirmSession, SyncTaskRecord, SyncTaskStatus } from '@core/models/sync';
import { createRendererLogger } from '../logging/rendererLogger';

const log = createRendererLogger('renderer.app');

export type View = 'create' | 'playlists' | 'sync' | 'accounts' | 'settings';

/** 平台登录态查询失败后的重试延迟：网络抖动下 3 秒后自动纠正一次 */
const PLATFORM_STATUS_RETRY_MS = 3000;
/** 重试定时器句柄登记：回调执行后移除，保持可统一清理、不随重复 init 堆积 */
const statusRetryTimers = new Set<ReturnType<typeof setTimeout>>();

/** 同步任务终态：本地已收敛为终态时，忽略主进程迟到的 running 快照回滚 */
const TERMINAL_STATUSES: ReadonlySet<SyncTaskStatus> = new Set([
  'done',
  'failed',
  'stopped',
  'interrupted',
]);

interface AppState {
  view: View;
  search: string;
  platforms: PlatformMeta[];
  accounts: Record<string, PlatformAccount | null>;
  tasks: SyncTaskRecord[];
  pendingConfirm: PendingConfirmSession | null;
  /** 每首的选择结果：choiceIndex -> 候选歌曲 id */
  confirmSelections: Record<number, string>;
  /** 用户显式跳过（不写入任何版本）的 choice：choiceIndex -> true */
  confirmSkips: Record<number, true>;
  /** 「稍后处理」仅收起弹窗，会话保留在 pendingConfirm，可再次打开 */
  confirmDismissed: boolean;
  confirming: boolean;
  /** 初始化（广播订阅 + 首次数据装载）是否已执行：幂等防重复 */
  initialized: boolean;

  navigate: (view: View) => void;
  setSearch: (v: string) => void;
  /** 应用启动初始化：注册广播订阅（一次）并装载平台/账号/同步历史/待确认会话 */
  init: () => void;
  updateAccount: (platform: string, account: PlatformAccount | null) => void;
  /** 任务写入（本地产生，权威）：更新内存 + fire-and-forget 落库 */
  upsertTask: (task: SyncTaskRecord) => void;
  /** 主进程广播的任务快照：仅更新内存（主进程已落库），终态不回滚为 running */
  applyBroadcastTask: (task: SyncTaskRecord) => void;
  /** 字段级合并更新任务（useSyncRunner 进度/明细用），不覆盖主进程已更新的字段 */
  patchTask: (id: string, patch: Partial<SyncTaskRecord>) => void;
  removeTask: (id: string) => void;
  clearTasks: () => void;
  /** 新会话建立：重置选择/跳过/收起状态 */
  setPendingConfirm: (session: PendingConfirmSession | null) => void;
  resetConfirmSession: () => void;
  dismissConfirm: () => void;
  /** 重新打开已收起的确认弹窗（「稍后处理」后从同步历史恢复） */
  setConfirmDismissed: (b: boolean) => void;
  /** 选择候选即取消该首的跳过 */
  selectChoice: (index: number, songId: string) => void;
  /** 跳过即清除该首的已选候选 */
  skipChoice: (index: number) => void;
  setConfirming: (b: boolean) => void;
}

/** 初始状态（resetStores 与测试共用） */
export const initialAppState = {
  view: 'create' as View,
  search: '',
  platforms: [],
  accounts: {},
  tasks: [],
  pendingConfirm: null,
  confirmSelections: {},
  confirmSkips: {},
  confirmDismissed: false,
  confirming: false,
  initialized: false,
};

/**
 * App 层共享状态 store（原 App.tsx 的 useState + 初始化/订阅 useEffect 迁移至此）：
 * 平台/账号/任务表/搜索/待确认会话为跨组件共享状态，组件经细粒度 selector 订阅；
 * 组件局部 UI 状态（表单/列表数据/多选等）维持 useState 不迁。
 */
export const useAppStore = create<AppState>()((set, get) => ({
  ...initialAppState,

  // 视图挂载保持由 KeepAlive 组件管理（visited 状态内聚在组件），store 只记录当前视图
  navigate: (view) => set({ view }),

  setSearch: (v) => set({ search: v }),

  init: () => {
    if (get().initialized) return;
    set({ initialized: true });

    // 广播订阅：store 为模块级单例，随 init 首次执行注册一次，生命周期与应用一致
    window.electronAPI.onNavigate((target) => {
      if (
        target === 'create' ||
        target === 'playlists' ||
        target === 'sync' ||
        target === 'accounts' ||
        target === 'settings'
      ) {
        log.info('app.menu-navigate', '菜单导航切换视图', { view: target });
        get().navigate(target);
      }
    });
    // 主进程执行中定期落库后广播任务快照（含重启后的自动恢复执行）：
    // 渲染层据此实时刷新列表，无需重新全量查询（落库已在主进程完成，这里只更新内存）
    window.electronAPI.syncHistory.onTaskUpdated((task) => {
      get().applyBroadcastTask(task);
    });
    // 主进程保活调度可能导致凭证续期或失效，收到广播后重新查询该平台登录态
    window.electronAPI.platforms.onAccountsChanged((platform) => {
      log.info('app.account-changed', '平台账号状态变化，重新查询登录态', { platform });
      window.electronAPI.platforms
        .loginStatus(platform)
        .then((account) => get().updateAccount(platform, account))
        .catch((e) => {
          // 查询失败 ≠ 登出：保留上一次状态，避免网络抖动误清登录态
          log.warn('app.account-refresh-failed', '刷新账号状态失败，保留上次状态', {
            platform,
            message: e instanceof Error ? e.message : String(e),
          });
        });
    });

    window.electronAPI.platforms
      .list()
      .then((list) => {
        log.debug('app.init', '初始化平台账号状态', { platforms: list.map((p) => p.id) });
        set({ platforms: list });
        // 逐平台独立更新：每个平台查询完成立即点亮，慢平台（网络重抓 token 等）
        // 不阻塞已就绪平台的显示（Ctrl+R 后主进程有登录态缓存，通常整体秒回）
        for (const p of list) {
          window.electronAPI.platforms
            .loginStatus(p.id)
            .then((account) => {
              set((s) => ({ accounts: { ...s.accounts, [p.id]: account } }));
            })
            .catch((e) => {
              log.warn('app.init-platform-failed', '平台登录态查询失败，暂显示未连接', {
                platform: p.id,
                message: e instanceof Error ? e.message : String(e),
              });
              set((s) => ({ accounts: { ...s.accounts, [p.id]: null } }));
              // 查询失败多为网络抖动：稍后重试一次，网络恢复后自动纠正显示
              const timer = setTimeout(() => {
                statusRetryTimers.delete(timer);
                window.electronAPI.platforms
                  .loginStatus(p.id)
                  .then((account) => {
                    set((s) => ({ accounts: { ...s.accounts, [p.id]: account } }));
                  })
                  .catch(() => {
                    log.debug('app.init-platform-retry-failed', '重试仍失败，保持未连接显示', {
                      platform: p.id,
                    });
                  });
              }, PLATFORM_STATUS_RETRY_MS);
              statusRetryTimers.add(timer);
            });
        }
      })
      .catch((e) => {
        log.error('app.init-failed', '初始化平台账号状态失败', e);
        set({ accounts: {} });
      });

    // 恢复同步历史
    window.electronAPI.syncHistory
      .list()
      .then(async (history) => {
        log.info('app.sync-history-restored', '恢复同步历史', { count: history.length });
        set({ tasks: history });
        // 刷新/重载后主进程可能仍挂有待确认会话：据此恢复确认窗口，避免选择流程丢失
        try {
          const pendingList = await window.electronAPI.platforms.listPendingConfirms();
          if (pendingList.length === 0) return;
          const info = pendingList[0];
          const saved = history.find((x) => x.id === info.taskId);
          const task: SyncTaskRecord = saved ?? {
            id: info.taskId,
            name: info.playlistName,
            targetPlatform: info.platform,
            source: '',
            status: 'running',
            total: info.choices.length,
            added: 0,
            failed: 0,
            createdAt: '',
            createdAtMs: 0,
            progress: 1,
            failedDetail: [],
            detail: [],
            rawInput: [],
          };
          log.info('app.pending-confirm-restored', '恢复待确认同步会话', {
            taskId: info.taskId,
            kind: info.kind ?? 'songs',
            choices: info.choices.length,
          });
          get().setPendingConfirm({
            syncTaskId: info.taskId,
            task,
            target: info.platform,
            kind: info.kind ?? 'songs',
            choices: info.choices,
            ...(info.conflict ? { playlistConflict: info.conflict } : {}),
          });
        } catch (e) {
          log.warn('app.pending-confirm-restore-failed', '查询待确认会话失败', {
            message: e instanceof Error ? e.message : String(e),
          });
        }
      })
      .catch((e) => {
        log.error('app.sync-history-restore-failed', '恢复同步历史失败', e);
      });
  },

  updateAccount: (platform, account) => {
    set((s) => ({ accounts: { ...s.accounts, [platform]: account } }));
  },

  upsertTask: (task) => {
    set((s) => {
      const idx = s.tasks.findIndex((x) => x.id === task.id);
      if (idx === -1) return { tasks: [task, ...s.tasks] };
      const next = [...s.tasks];
      next[idx] = task;
      return { tasks: next };
    });
    // 落库持久化（失败不影响界面）
    window.electronAPI.syncHistory.upsert(task).catch((e) => {
      log.warn('sync.history-persist-failed', '同步历史落库失败', e);
    });
  },

  applyBroadcastTask: (task) => {
    set((s) => {
      const idx = s.tasks.findIndex((x) => x.id === task.id);
      if (idx === -1) return { tasks: [task, ...s.tasks] };
      const existing = s.tasks[idx];
      // 执行尾声的迟到 running 快照不得回滚渲染层已收敛的终态：
      // 否则同步历史/任务中心会重新显示「进行中」且没有后续事件再纠正
      if (TERMINAL_STATUSES.has(existing.status) && task.status === 'running') {
        return s;
      }
      const next = [...s.tasks];
      next[idx] = task;
      return { tasks: next };
    });
  },

  patchTask: (id, patch) => {
    set((s) => {
      const idx = s.tasks.findIndex((x) => x.id === id);
      if (idx === -1) return s;
      const next = [...s.tasks];
      next[idx] = { ...next[idx], ...patch };
      return { tasks: next };
    });
  },

  removeTask: (id) => {
    set((s) => ({ tasks: s.tasks.filter((x) => x.id !== id) }));
    window.electronAPI.syncHistory
      .remove(id)
      .then(() => log.info('sync.remove-task-done', '同步任务已删除', { taskId: id }))
      .catch((e) => log.error('sync.remove-task-failed', '删除同步任务失败', e, { taskId: id }));
  },

  clearTasks: () => {
    set({ tasks: [] });
    window.electronAPI.syncHistory
      .clear()
      .then(() => log.info('sync.clear-all-done', '同步历史已清空'))
      .catch((e) => log.error('sync.clear-all-failed', '清空同步历史失败', e));
  },

  setPendingConfirm: (session) => {
    set({
      pendingConfirm: session,
      confirmSelections: {},
      confirmSkips: {},
      confirmDismissed: false,
    });
  },

  resetConfirmSession: () => {
    set({
      pendingConfirm: null,
      confirmSelections: {},
      confirmSkips: {},
      confirmDismissed: false,
    });
  },

  dismissConfirm: () => {
    log.info('sync.dismiss-pending', '稍后处理待确认同步', {
      taskId: get().pendingConfirm?.syncTaskId,
    });
    set({ confirmDismissed: true });
  },

  setConfirmDismissed: (b) => set({ confirmDismissed: b }),

  selectChoice: (index, songId) => {
    set((s) => {
      const selections = { ...s.confirmSelections, [index]: songId };
      // 重新选择候选即取消跳过
      if (!s.confirmSkips[index]) return { confirmSelections: selections };
      const skips = { ...s.confirmSkips };
      delete skips[index];
      return { confirmSelections: selections, confirmSkips: skips };
    });
  },

  skipChoice: (index) => {
    set((s) => {
      const skips: Record<number, true> = { ...s.confirmSkips, [index]: true };
      // 跳过即清除已选候选
      if (!s.confirmSelections[index]) return { confirmSkips: skips };
      const selections = { ...s.confirmSelections };
      delete selections[index];
      return { confirmSkips: skips, confirmSelections: selections };
    });
  },

  setConfirming: (b) => set({ confirming: b }),
}));

/**
 * 已连接账号的平台：未配置的平台只出现在「账号管理」页。
 * accounts 三态语义：undefined = 登录态尚未查询（加载中）、null = 确认未连接、
 * PlatformAccount = 已连接。显式同时排除未查询与未连接，避免加载竞态
 * 把未查询完成的平台误显示为可用。
 */
export const selectConfiguredPlatforms = (s: AppState): PlatformMeta[] =>
  s.platforms.filter((p) => s.accounts[p.id] !== null && s.accounts[p.id] !== undefined);

export const selectRunningTasksCount = (s: AppState): number =>
  s.tasks.filter((t) => t.status === 'running').length;

/** 可介入（停止/跳过）的任务：执行中，且不在「等待手动确认选择」阶段（确认弹窗执行写入时也允许停止） */
export const selectIntervenableIds = (s: AppState): string[] => {
  const pendingTaskId = s.pendingConfirm?.syncTaskId ?? null;
  return s.tasks
    .filter((t) => t.status === 'running' && (t.id !== pendingTaskId || s.confirming))
    .map((t) => t.id);
};
