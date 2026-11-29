import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRendererLogger } from '../logging/rendererLogger';

const log = createRendererLogger('renderer.error-boundary');

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * 根级错误边界：渲染崩溃不再白屏——展示错误提示与恢复入口（重载）。
 * 兜底文案不依赖 i18n（崩溃可能发生在 I18nProvider 内），故用中英双语静态文案。
 */
export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    log.error('renderer.crash', '渲染层崩溃', error, { componentStack: info.componentStack });
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-4 bg-surface px-6">
          <span className="material-symbols-outlined text-5xl text-error">broken_image</span>
          <p className="font-body-md text-body-md font-medium text-on-surface">
            界面出错了 · Something went wrong
          </p>
          <p className="max-w-md text-center font-label-md text-label-md text-on-surface-variant">
            应用遇到未预期的渲染错误，重新加载通常可以恢复。数据不会丢失。
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg bg-primary px-4 py-2 font-label-md text-label-md font-medium text-on-primary transition-colors hover:bg-primary/85"
          >
            重新加载 · Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
