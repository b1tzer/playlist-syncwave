import './appPaths';
import { app, BrowserWindow, dialog, nativeTheme } from 'electron';
import { join } from 'node:path';
import { setDefaultResultOrder } from 'node:dns';
import { platformModules } from '../platforms';
import { registerPlatform, resolveAdapter } from './platformRegistry';
import type { AdapterContext } from '../platforms/meta';
import { logCenter } from './logging/logCenter';
import { resumePendingSyncTask } from './syncPipeline';
import { startKeepAliveScheduler, stopKeepAliveScheduler } from './keepAliveService';
import { loadWindowState, trackWindowState } from './windowState';
import { buildApplicationMenu, installWindowShortcuts } from './menu';
import { setupAutoUpdater } from './updater';
import { restoreProxy } from './proxy';
import { applySecurityHeaders } from './security';
import { getDatabase } from './appDatabase';
import { getSetting, SETTINGS_DEFAULTS } from './settingsService';
import { syncWindowBackground, windowBackgroundColor } from './windowTheme';
import { registerAppIpc } from './ipc/appIpc';
import { registerPlatformIpc } from './ipc/platformIpc';
import { registerSyncIpc } from './ipc/syncIpc';
import { registerDataIpc } from './ipc/dataIpc';
import { registerSettingsIpc } from './ipc/settingsIpc';
import { registerEncyclopediaIpc } from './ipc/encyclopediaIpc';
import { startQqApiHost } from './qqApiProcess';

// 部分网络环境 IPv6 无路由（连接报 EHOSTUNREACH，IPv6 立即失败不会触发
// 双栈回退），强制 DNS 解析优先返回 IPv4，避免平台接口请求优先尝试 IPv6 失败。
setDefaultResultOrder('ipv4first');

// Electron 从终端启动后管道可能已关闭（如启动命令退出），
// 此时任何 console 写入都会抛 EPIPE 导致应用崩溃。吞掉即可。
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') return;
    throw err;
  });
}

const isDev = process.env.NODE_ENV === 'development';
const isMac = process.platform === 'darwin';

// Windows 开机启动依赖 AppUserModelID 与打包 appId 一致
if (process.platform === 'win32') {
  app.setAppUserModelId('com.syncwave.app');
}

// --- 单实例锁：二次启动聚焦已有窗口，避免多进程并发写同一 SQLite ---
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

// --- 日志中心：初始化文件输出并注册为全局默认传输 ---
logCenter.init();
const log = logCenter.logger('app', { level: isDev ? 'debug' : 'info' });

// --- 全局异常兜底：进程崩溃前留下最后一条错误日志 ---
process.on('uncaughtException', (error) => {
  logCenter.logger('app').error('app.uncaught-exception', '未捕获异常', error);
});
process.on('unhandledRejection', (reason) => {
  logCenter.logger('app').error('app.unhandled-rejection', '未处理的 Promise 拒绝', reason);
});

app.on('before-quit', () => {
  log.info('app.before-quit', '应用即将退出');
  stopKeepAliveScheduler();
  logCenter.flush();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

log.info('app.startup', '应用启动', {
  version: app.getVersion(),
  os: process.platform,
  electron: process.versions.electron,
  node: process.versions.node,
  logDir: join(app.getPath('userData'), 'logs'),
});

// --- IPC 注册：按域拆分到 main/ipc/，本文件只负责组装 ---
registerAppIpc();
registerPlatformIpc();
registerSyncIpc();
registerDataIpc();
registerSettingsIpc();
registerEncyclopediaIpc();

// 应用就绪后注册全部平台插件模块并预热（失败只影响对应平台，不阻塞启动）。
// 平台模块由 src/platforms/index.ts 自动收集，新增平台无需修改本文件。
app.whenReady().then(() => {
  const ctx: AdapterContext = {
    userDataDir: app.getPath('userData'),
    // QQ音乐：第三方库的 Koa 服务跑在独立 utilityProcess 子进程（崩溃隔离、环境变量不污染主进程）
    forkRequestHost: async () => {
      const host = startQqApiHost();
      return { handler: host.handler };
    },
  };
  for (const mod of platformModules) {
    registerPlatform(mod, ctx);
  }
  for (const mod of platformModules) {
    resolveAdapter(mod.meta.id).catch((e) => {
      logCenter.logger('app').error('platform.prewarm-failed', '平台服务预热失败', e, {
        platform: mod.meta.id,
      });
    });
  }
  // 凭证保活：应用就绪后立即执行一轮并进入周期调度
  startKeepAliveScheduler();
});

/** 渲染进程崩溃弹窗防重入（单窗口应用仅一次提示） */
let crashDialogShown = false;

/** 渲染进程崩溃：提示用户重启（应用数据已持久化，重启安全） */
function handleRenderProcessGone(reason: string): void {
  if (crashDialogShown) return;
  crashDialogShown = true;
  log.error('app.render-process-gone', '渲染进程异常退出', { reason });
  const zh = getSetting<string>('language', 'zh-CN') !== 'en-US';
  void dialog
    .showMessageBox({
      type: 'error',
      title: zh ? 'SyncWave 遇到问题' : 'SyncWave ran into a problem',
      message: zh ? '界面进程意外退出' : 'The interface process quit unexpectedly',
      detail: zh
        ? '数据已保存到本地。重启应用通常可以恢复；若反复出现，请反馈日志目录内容。'
        : 'Your data is saved locally. Restarting usually fixes this; please share your logs if it keeps happening.',
      buttons: [zh ? '重启应用' : 'Restart', zh ? '关闭' : 'Quit'],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response === 0) {
        app.relaunch();
        app.exit(0);
      } else {
        app.quit();
      }
    });
}

function createWindow(): void {
  const state = loadWindowState();
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    backgroundColor: windowBackgroundColor(),
    // macOS 隐藏标题栏（红绿灯内嵌），标题文字不再显示；Windows 保留标准标题栏
    ...(isMac ? ({ titleBarStyle: 'hiddenInset' } as const) : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev,
    },
  });

  if (state.maximized) win.maximize();
  trackWindowState(win);
  installWindowShortcuts(win);

  // 渲染进程崩溃兜底：除用户主动刷新导致的 killed 外均弹重启提示
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    handleRenderProcessGone(details.reason);
  });

  log.info('window.create', '创建主窗口', { dev: isDev });

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  // 主题跟随设置（light/dark/system）：system 让原生 UI（菜单/滚动条等）跟随系统外观，
  // 渲染层经 prefers-color-scheme 媒体查询感知同一来源，两者保持一致。
  const theme = getSetting<string>('theme', SETTINGS_DEFAULTS.theme);
  nativeTheme.themeSource =
    theme === 'light' || theme === 'dark' || theme === 'system' ? theme : SETTINGS_DEFAULTS.theme;
  nativeTheme.on('updated', syncWindowBackground);
  buildApplicationMenu();
  setupAutoUpdater();
  restoreProxy();
  applySecurityHeaders();
  createWindow();
  // 重启自动继续执行：恢复上次异常退出残留的 running 任务（复用已匹配数据/续写已建歌单）
  const pendingResume = getDatabase().takePendingResumeTasks();
  if (pendingResume.length > 0) {
    log.info('app.resume-pending-sync', '发现待恢复的同步任务，自动继续执行', {
      count: pendingResume.length,
      taskIds: pendingResume.map((t) => t.id),
    });
    for (const task of pendingResume) {
      void resumePendingSyncTask(task);
    }
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
