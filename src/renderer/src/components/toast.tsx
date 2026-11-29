import { useEffect } from 'react';
import ProgressBar from './ProgressBar';
import { useToastStore, type ToastItem, type ToastType } from '../stores/toastStore';

// 模块级函数签名保持不变（调用点零改动），实现已迁入 toastStore
export { notify, notifyTask, closeTaskToast, finishTaskToast } from '../stores/toastStore';
export type { ToastItem, ToastType } from '../stores/toastStore';

const ICONS: Record<ToastType, string> = {
  success: 'check_circle',
  error: 'error',
  warning: 'warning',
  info: 'progress_activity',
};

const CARD_STYLE: Record<ToastType, string> = {
  success: 'border-primary/40',
  error: 'border-error/50',
  warning: 'border-amber-300/40',
  info: 'border-tertiary/40',
};

const ICON_STYLE: Record<ToastType, string> = {
  success: 'text-primary',
  error: 'text-error',
  warning: 'text-amber-300',
  // 运行中图标旋转（progress_activity 需 animate-spin 才有转圈效果）
  info: 'text-tertiary animate-spin',
};

function ToastCard({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  useEffect(() => {
    // 持久任务卡片不自动消失，等任务结束由逻辑层关闭
    if (toast.leaving || toast.persistent) return;
    const timer = setTimeout(() => onDismiss(toast.id), toast.duration);
    return () => clearTimeout(timer);
  }, [toast.id, toast.persistent]);

  return (
    <div
      role="status"
      className={`pointer-events-auto flex w-full items-start gap-2.5 rounded-lg border bg-surface-container p-3 shadow-lg shadow-black/40 ${
        CARD_STYLE[toast.type]
      } ${toast.leaving ? 'toast-leave' : 'toast-enter'}`}
    >
      <span className={`material-symbols-outlined mt-0.5 text-lg ${ICON_STYLE[toast.type]}`}>
        {ICONS[toast.type]}
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-label-md text-label-md font-medium text-on-surface">{toast.title}</p>
        {toast.detail && (
          <p className="mt-0.5 break-words font-body-md text-body-md text-on-surface-variant">
            {toast.detail}
          </p>
        )}
        {toast.progress !== undefined && (
          <div className="mt-2">
            <ProgressBar ratio={toast.progress} label={toast.progressLabel} />
          </div>
        )}
      </div>
      {toast.action && (
        <button
          type="button"
          onClick={() => toast.action!.onClick()}
          title={toast.action.label}
          aria-label={toast.action.label}
          className="shrink-0 rounded-md p-0.5 text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-error"
        >
          <span className="material-symbols-outlined text-base">stop</span>
        </button>
      )}
      <button
        type="button"
        onClick={() => onDismiss(toast.id)}
        aria-label="close"
        className="shrink-0 text-outline transition-colors hover:text-on-surface"
      >
        <span className="material-symbols-outlined text-base">close</span>
      </button>
    </div>
  );
}

/** 右上角通知堆栈：挂载在 App 根部，任意组件经 notify()/notifyTask() 触发 */
export function ToastHost() {
  const toasts = useToastStore((s) => s.toasts);
  const dismiss = useToastStore((s) => s.dismiss);

  return (
    <div className="pointer-events-none fixed top-4 right-4 z-50 flex w-80 flex-col gap-2">
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} onDismiss={dismiss} />
      ))}
    </div>
  );
}
