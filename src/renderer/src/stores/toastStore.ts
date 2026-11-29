import { create } from 'zustand';

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface ToastItem {
  id: number;
  /** 业务 key：同 key 的 show 更新既有卡片（任务进度更新不堆叠新通知） */
  key?: string;
  type: ToastType;
  title: string;
  detail?: string;
  /** 自动消失时长（ms）；persistent 卡片忽略 */
  duration: number;
  leaving: boolean;
  /** 任务进度（0~1）：提供时渲染进度条 */
  progress?: number;
  /** 进度条下方文字 */
  progressLabel?: string;
  /** 持久卡片：不自动消失，由 closeTaskToast 关闭 */
  persistent?: boolean;
  /** 卡片尾部操作按钮（如任务停止） */
  action?: { label: string; onClick: () => void };
}

/** 同屏最多堆叠条数，超出时挤掉最旧一条 */
const MAX_VISIBLE = 4;
/** 退出动画时长（与 toast-leave CSS 动画一致），播完再从堆栈移除 */
export const TOAST_LEAVE_MS = 250;

/** 结果通知自动消失时长：error 稍长，带详情比纯标题稍长 */
function resultDuration(type: ToastType, detail?: string): number {
  return type === 'error' ? 6000 : detail ? 5500 : 4000;
}

interface ToastStoreState {
  toasts: ToastItem[];
  /** 卡片 id 序列（内部簿记，非展示状态） */
  seq: number;
  /** 持久任务卡片：业务 key → 卡片 id（关闭后同步清理） */
  taskCardIds: Map<string, number>;
  notify: (type: ToastType, title: string, detail?: string) => void;
  notifyTask: (
    key: string,
    opts: {
      type?: ToastType;
      title: string;
      detail?: string;
      progress?: number;
      progressLabel?: string;
      action?: { label: string; onClick: () => void };
    },
  ) => void;
  closeTaskToast: (key: string) => void;
  finishTaskToast: (key: string, opts: { type: ToastType; title: string; detail?: string }) => void;
  dismiss: (id: number) => void;
}

/**
 * 右上角通知栈 store（原 toast.tsx 的模块级单例总线迁移至此）：
 * ToastHost 订阅 toasts 渲染；任意组件/非 React 上下文经下方模块级
 * 包装函数或 useToastStore.getState() 派发，不再依赖挂载顺序。
 */
export const useToastStore = create<ToastStoreState>()((set, get) => {
  /** 同 key 更新既有卡片；key 未命中按 id 匹配（任务卡原地转结果复用同 id）；均未命中追加 */
  const show = (toast: ToastItem): void => {
    set((s) => {
      let idx = -1;
      if (toast.key !== undefined) {
        idx = s.toasts.findIndex((t) => t.key === toast.key);
      }
      if (idx === -1) {
        idx = s.toasts.findIndex((t) => t.id === toast.id);
      }
      if (idx >= 0) {
        const next = [...s.toasts];
        next[idx] = toast;
        return { toasts: next };
      }
      return { toasts: [...s.toasts.slice(-(MAX_VISIBLE - 1)), toast] };
    });
  };

  return {
    toasts: [],
    seq: 0,
    taskCardIds: new Map(),

    notify: (type, title, detail) => {
      show({
        id: get().seq + 1,
        type,
        title,
        detail,
        duration: resultDuration(type, detail),
        leaving: false,
      });
      set((s) => ({ seq: s.seq + 1 }));
    },

    notifyTask: (key, opts) => {
      const existing = get().taskCardIds.get(key);
      const id = existing ?? get().seq + 1;
      const toast: ToastItem = {
        id,
        key,
        type: opts.type ?? 'info',
        title: opts.title,
        detail: opts.detail,
        duration: 0,
        leaving: false,
        progress: opts.progress,
        progressLabel: opts.progressLabel,
        persistent: true,
        action: opts.action,
      };
      set((s) => ({
        taskCardIds: new Map(s.taskCardIds).set(key, id),
        // 与原 ?? ++seq 语义一致：仅 key 未命中（新卡）时消耗一个 id
        seq: existing === undefined ? s.seq + 1 : s.seq,
      }));
      show(toast);
    },

    closeTaskToast: (key) => {
      const id = get().taskCardIds.get(key);
      if (id === undefined) return;
      set((s) => {
        const next = new Map(s.taskCardIds);
        next.delete(key);
        return { taskCardIds: next };
      });
      get().dismiss(id);
    },

    finishTaskToast: (key, opts) => {
      const id = get().taskCardIds.get(key);
      if (id === undefined) return;
      set((s) => {
        const next = new Map(s.taskCardIds);
        next.delete(key);
        return { taskCardIds: next };
      });
      show({
        id,
        type: opts.type,
        title: opts.title,
        detail: opts.detail,
        duration: resultDuration(opts.type, opts.detail),
        leaving: false,
      });
    },

    dismiss: (id) => {
      // 持久任务卡被用户手动关闭后，任务结束不再原地复活结果通知（执行结束不弹新窗口）
      set((s) => {
        let cardIds = s.taskCardIds;
        for (const [key, cardId] of cardIds) {
          if (cardId === id) {
            const next = new Map(cardIds);
            next.delete(key);
            cardIds = next;
          }
        }
        return {
          taskCardIds: cardIds,
          toasts: s.toasts.map((t) => (t.id === id && !t.leaving ? { ...t, leaving: true } : t)),
        };
      });
      // 退出动画播完再从堆栈移除
      setTimeout(() => {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      }, TOAST_LEAVE_MS);
    },
  };
});

/**
 * 全局通知入口（模块级，无需 Provider）：
 * notify('success', '同步完成', '12/12 首已写入「我的歌单」')
 */
export const notify = (type: ToastType, title: string, detail?: string): void =>
  useToastStore.getState().notify(type, title, detail);

/** 展示/更新持久任务卡片（同步任务进度/停止操作）：同一 key 复用同一张卡片，进度更新不堆叠 */
export const notifyTask = (
  key: string,
  opts: {
    type?: ToastType;
    title: string;
    detail?: string;
    progress?: number;
    progressLabel?: string;
    action?: { label: string; onClick: () => void };
  },
): void => useToastStore.getState().notifyTask(key, opts);

/** 关闭任务卡片（任务消失/汇总切换时移除，不产生结果通知） */
export const closeTaskToast = (key: string): void => useToastStore.getState().closeTaskToast(key);

/**
 * 任务结束：持久任务卡「原地」更新为结果通知（复用卡片 id，不关旧卡另弹新卡），
 * 随后自动消失。卡片已被用户手动关闭时静默——执行结束不再弹新窗口。
 */
export const finishTaskToast = (
  key: string,
  opts: { type: ToastType; title: string; detail?: string },
): void => useToastStore.getState().finishTaskToast(key, opts);
