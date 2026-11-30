import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { basename } from 'node:path';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { logCenter } from '../logging/logCenter';
import { getSetting, setSetting } from '../settingsService';
import { getProxySetting, setProxySetting, testProxy } from '../proxy';
import { checkForUpdates, openInstaller } from '../updater';

/** 文件导入大小上限 */
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
/** 导出内容大小上限 */
const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

/** 浏览器/平台应用深链打开的白名单：拦截未知 scheme 防注入 */
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'orpheus:', 'qqmusic:']);

/** 应用级 IPC：版本、更新、代理、开机启动、文件读写、外部链接、渲染日志 */
export function registerAppIpc(): void {
  const ipcLog = logCenter.logger('ipc');

  ipcMain.handle('app:get-version', () => {
    ipcLog.debug('app.get-version', '查询应用版本');
    return app.getVersion();
  });

  // --- 自动更新（仅打包环境可用）---

  ipcMain.handle('update:check', () =>
    ipcLog.time('update.check', async () => {
      await checkForUpdates();
    }),
  );

  ipcMain.handle('update:open-installer', () =>
    ipcLog.time('update.open-installer', async () => {
      await openInstaller();
    }),
  );

  // --- 网络代理 ---

  ipcMain.handle('proxy:get', () => getProxySetting());

  ipcMain.handle('proxy:set', (_event, url: unknown) =>
    ipcLog.time(
      'proxy.set',
      async () => {
        setProxySetting(url);
      },
      { url: typeof url === 'string' ? url : '' },
    ),
  );

  ipcMain.handle('proxy:test', (_event, url: unknown) =>
    ipcLog.time(
      'proxy.test',
      async () => {
        if (typeof url !== 'string' || url.trim() === '') throw new Error('无效的代理地址');
        return testProxy(url.trim());
      },
      { url: typeof url === 'string' ? url : '' },
    ),
  );

  // --- 开机启动：打包环境对接系统登录项，开发环境仅持久化偏好 ---

  ipcMain.handle('app:get-auto-launch', () => {
    if (app.isPackaged) {
      return app.getLoginItemSettings().openAtLogin;
    }
    return getSetting<boolean>('autoLaunch', false);
  });

  ipcMain.handle('app:set-auto-launch', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('无效的开机启动参数');
    setSetting('autoLaunch', enabled);
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: enabled });
    }
    ipcLog.info('app.set-auto-launch', '开机启动设置已应用', {
      enabled,
      packaged: app.isPackaged,
    });
  });

  /** 打开文件选择器读取歌单文本文件（m3u/m3u8/csv/txt/lrc/json），取消返回 null */
  ipcMain.handle('app:open-text-file', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if (!win) return null;
    const zh = getSetting<string>('language', 'zh-CN') !== 'en-US';
    const result = await dialog.showOpenDialog(win, {
      title: zh ? '选择歌单文件' : 'Choose playlist file',
      properties: ['openFile'],
      filters: [
        {
          name: zh ? '歌单文件' : 'Playlist files',
          extensions: ['m3u', 'm3u8', 'csv', 'txt', 'lrc', 'json'],
        },
        { name: zh ? '所有文件' : 'All files', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    try {
      const size = statSync(filePath).size;
      if (size > MAX_IMPORT_BYTES) {
        throw new Error(zh ? '文件过大（上限 5MB）' : 'File too large (5MB limit)');
      }
      const content = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
      ipcLog.info('app.open-text-file', '读取歌单文件', { name: basename(filePath), size });
      return { name: basename(filePath), content };
    } catch (e) {
      ipcLog.error('app.open-text-file', '读取文件失败', e);
      throw e;
    }
  });

  /** 保存文本文件（歌单导出）：选择保存位置后写入，取消返回 null */
  ipcMain.handle(
    'app:save-text-file',
    async (_event, defaultName: unknown, content: unknown, extension: unknown) => {
      if (
        typeof defaultName !== 'string' ||
        typeof content !== 'string' ||
        typeof extension !== 'string'
      ) {
        throw new Error('无效的导出参数');
      }
      if (content.length > MAX_EXPORT_BYTES) throw new Error('导出内容过大');
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (!win) return null;
      const zh = getSetting<string>('language', 'zh-CN') !== 'en-US';
      const safeName = defaultName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'playlist';
      const result = await dialog.showSaveDialog(win, {
        title: zh ? '导出歌单' : 'Export playlist',
        defaultPath: `${safeName}.${extension}`,
        filters: [
          { name: extension.toUpperCase(), extensions: [extension] },
          { name: zh ? '所有文件' : 'All files', extensions: ['*'] },
        ],
      });
      if (result.canceled || !result.filePath) return null;
      writeFileSync(result.filePath, content, 'utf-8');
      ipcLog.info('app.save-text-file', '导出文件已保存', { name: basename(result.filePath) });
      return result.filePath;
    },
  );

  ipcMain.handle('crypto:encrypt', (_event, plain: string) => {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统加密不可用');
    }
    ipcLog.debug('crypto.encrypt', '加密数据', { length: plain.length });
    return safeStorage.encryptString(plain).toString('base64');
  });

  ipcMain.handle('app:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !url.trim()) throw new Error('无效的链接');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('无效的链接');
    }
    if (!EXTERNAL_SCHEMES.has(parsed.protocol)) {
      ipcLog.warn('app.open-external', '拦截未知协议的链接', { scheme: parsed.protocol });
      throw new Error('不允许打开的链接类型');
    }
    ipcLog.info('app.open-external', '打开外部链接', { scheme: parsed.protocol });
    await shell.openExternal(url);
  });

  // --- 渲染进程日志通道：校验后转发到统一日志管线 ---
  ipcMain.on('log:write', (_event, entry: unknown) => {
    logCenter.writeRendererEntry(entry);
  });
}
