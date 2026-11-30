import { ipcMain, nativeTheme } from 'electron';
import { logCenter } from '../logging/logCenter';
import {
  getAllSettings,
  getSetting,
  setSetting,
  SETTINGS_DEFAULTS,
} from '../settingsService';
import { buildApplicationMenu } from '../menu';
import { setAutoUpdateEnabled } from '../updater';
import { syncWindowBackground } from '../windowTheme';
import { clearMappings, mappingStats } from '../mappingService';
import { getDatabase } from '../appDatabase';

/** 设置、缓存清理与映射缓存 IPC */
export function registerSettingsIpc(): void {
  const ipcLog = logCenter.logger('ipc');

  ipcMain.handle('settings:get-all', () =>
    ipcLog.time('settings.get-all', async () => getAllSettings(), undefined, 'debug'),
  );

  // 首帧同步快照：preload 在渲染进程启动前取回，避免语言/主题异步恢复导致的闪烁与卡顿
  ipcMain.on('settings:initial', (event) => {
    event.returnValue = {
      language: getSetting<string>('language', 'zh-CN'),
      theme: getSetting<string>('theme', SETTINGS_DEFAULTS.theme),
    };
  });

  ipcMain.handle('settings:set', (_event, key: string, value: unknown) =>
    ipcLog.time(
      'settings.set',
      async () => {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
          throw new Error('不支持的设置值类型');
        }
        setSetting(key, value);
        // 语言变更时重建菜单（菜单文案在主进程侧，不依赖渲染层 i18n）
        if (key === 'language') buildApplicationMenu();
        // 自动更新开关：实时生效（关闭取消静默检查，开启重新计划）
        if (key === 'autoUpdateEnabled' && typeof value === 'boolean') {
          setAutoUpdateEnabled(value);
        }
        // 主题变更：同步原生 UI 主题源（light/dark/system），渲染层经媒体查询联动
        if (key === 'theme' && (value === 'light' || value === 'dark' || value === 'system')) {
          nativeTheme.themeSource = value;
          syncWindowBackground();
        }
      },
      { key },
      'debug',
    ),
  );

  ipcMain.handle('settings:get', (_event, key: string, fallback: unknown) =>
    ipcLog.time(
      'settings.get',
      async () => {
        if (
          typeof fallback !== 'string' &&
          typeof fallback !== 'number' &&
          typeof fallback !== 'boolean'
        ) {
          throw new Error('不支持的默认值类型');
        }
        return getSetting(key, fallback);
      },
      { key },
      'debug',
    ),
  );

  // --- 缓存清理（设置页「数据」危险区）---

  ipcMain.handle('cache:clear', () =>
    ipcLog.time(
      'cache.clear',
      async () => getDatabase().playlistCache.clearAll(),
      undefined,
      'info',
    ),
  );

  // --- 歌曲映射缓存 ---

  ipcMain.handle('mappings:clear', (_event, platform: string) =>
    ipcLog.time(
      'mappings.clear',
      async () => {
        clearMappings(platform);
      },
      { platform },
    ),
  );

  ipcMain.handle('mappings:stats', () =>
    ipcLog.time('mappings.stats', async () => mappingStats(), undefined, 'debug'),
  );
}
