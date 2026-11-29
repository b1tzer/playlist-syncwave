import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './assets/fonts/fonts.css';
import './styles.css';
import { I18nProvider } from './i18n';
import ErrorBoundary from './components/ErrorBoundary';
import {
  createRendererLogger,
  installRendererErrorHandlers,
  installRendererLogging,
} from './logging/rendererLogger';
import { restoreTheme } from './theme';

// 先安装全局默认传输，再注册全局错误处理
installRendererLogging();
installRendererErrorHandlers(createRendererLogger('renderer'));

// 用 preload 同步快照恢复主题：首帧即为持久化配色，避免浅色用户看到深色闪烁
restoreTheme();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* 根级错误边界：渲染崩溃不白屏，提供重载恢复入口（兜底文案不依赖 i18n） */}
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
