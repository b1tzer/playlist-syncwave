import type { ReactNode, RefObject } from 'react';
import { createRendererLogger } from '../logging/rendererLogger';
import { LOCALES, type Locale } from '../i18n';
import type { TranslationKey, TranslateParams } from '../i18n/translations';
import type { Theme } from '../theme';
import { SYNC_TUNING_RANGE, THRESHOLD_PRESETS, type ThresholdPreset } from '@core/sync/tuning';
import type { UpdateStatus } from '../../../preload/index';
import { notifyError } from '../utils/notifyError';
import ToggleSwitch from './ToggleSwitch';

const log = createRendererLogger('renderer.settings');

export type SectionId = 'appearance' | 'general' | 'network' | 'advanced' | 'data' | 'about';

export interface RowDef {
  section: SectionId;
  icon: string;
  title: string;
  desc: string;
  control: ReactNode;
  extra?: ReactNode;
}

const PRESET_LABEL_KEYS: Record<
  ThresholdPreset,
  'settings.matchLoose' | 'settings.matchBalanced' | 'settings.matchStrict'
> = {
  loose: 'settings.matchLoose',
  balanced: 'settings.matchBalanced',
  strict: 'settings.matchStrict',
};

/** 行配置所需的组件状态与 handlers（由 SettingsView 注入，配置与渲染解耦） */
export interface SettingsRowsCtx {
  t: (key: TranslationKey, params?: TranslateParams) => string;
  locale: Locale;
  setLocale: (l: Locale) => void;
  theme: Theme;
  handleThemeChange: (t: Theme) => void;
  autoLaunch: boolean;
  setAutoLaunch: (v: boolean) => void;
  autoUpdateEnabled: boolean;
  setAutoUpdateEnabled: (v: boolean) => void;
  updateStatus: UpdateStatus | null;
  setUpdateStatus: (s: UpdateStatus | null) => void;
  updateStatusText: string | null;
  proxyDraft: string;
  setProxyDraft: (v: string) => void;
  handleProxyApply: () => Promise<void>;
  handleProxyTest: () => Promise<void>;
  proxyTesting: boolean;
  proxyTestPassed: boolean;
  proxyApplyTip: { x: number; y: number; text: string } | null;
  setProxyApplyTip: (v: { x: number; y: number; text: string } | null) => void;
  proxyUrl: string;
  handleProxyClear: () => Promise<void>;
  activePreset: ThresholdPreset;
  handlePresetChange: (p: ThresholdPreset) => void;
  syncThreshold: number;
  syncRetries: number;
  setSyncRetries: (v: number) => void;
  syncInterval: number;
  setSyncInterval: (v: number) => void;
  cacheConfirm: boolean;
  setCacheConfirm: (v: boolean) => void;
  cacheConfirmTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  handleClearCache: () => void;
  version: string;
  handleCopyVersion: () => void;
}

/** 组装各分区设置行（配置驱动：按 section 分组渲染，见 SettingsView.renderSection） */
export function buildSettingsRows(ctx: SettingsRowsCtx): RowDef[] {
  const {
    t,
    locale,
    setLocale,
    theme,
    handleThemeChange,
    autoLaunch,
    setAutoLaunch,
    autoUpdateEnabled,
    setAutoUpdateEnabled,
    updateStatus,
    setUpdateStatus,
    updateStatusText,
    proxyDraft,
    setProxyDraft,
    handleProxyApply,
    handleProxyTest,
    proxyTesting,
    proxyTestPassed,
    setProxyApplyTip,
    proxyUrl,
    handleProxyClear,
    activePreset,
    handlePresetChange,
    syncThreshold,
    syncRetries,
    setSyncRetries,
    syncInterval,
    setSyncInterval,
    cacheConfirm,
    setCacheConfirm,
    cacheConfirmTimer,
    handleClearCache,
    version,
    handleCopyVersion,
  } = ctx;

  return [
    {
      section: 'appearance',
      icon: 'dark_mode',
      title: t('settings.theme'),
      desc: t('settings.themeDesc'),
      control: (
        <div className="flex gap-1 rounded-lg border border-outline-variant bg-surface-container-highest p-1">
          {(['light', 'dark', 'system'] as const).map((th) => (
            <button
              key={th}
              aria-pressed={theme === th}
              onClick={() => handleThemeChange(th)}
              className={`rounded-md px-3 py-1 font-label-sm text-label-sm transition-colors ${
                theme === th
                  ? 'bg-primary text-on-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {th === 'light'
                ? t('settings.light')
                : th === 'dark'
                  ? t('settings.dark')
                  : t('settings.system')}
            </button>
          ))}
        </div>
      ),
    },
    {
      section: 'appearance',
      icon: 'language',
      title: t('settings.language'),
      desc: t('settings.languageDesc'),
      control: (
        <div className="flex gap-1 rounded-lg border border-outline-variant bg-surface-container-highest p-1">
          {LOCALES.map((l) => (
            <button
              key={l}
              aria-pressed={locale === l}
              onClick={() => {
                log.info('settings.language', '切换语言', { locale: l });
                setLocale(l);
              }}
              className={`rounded-md px-3 py-1 font-label-sm text-label-sm transition-colors ${
                locale === l
                  ? 'bg-primary text-on-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {l === 'zh-CN' ? t('settings.zh') : t('settings.en')}
            </button>
          ))}
        </div>
      ),
    },
    {
      section: 'general',
      icon: 'power_settings_new',
      title: t('settings.autoLaunch'),
      desc: t('settings.autoLaunchDesc'),
      control: (
        <ToggleSwitch
          checked={autoLaunch}
          ariaLabel={t('settings.autoLaunch')}
          onChange={(next) => {
            setAutoLaunch(next);
            window.electronAPI
              .setAutoLaunch(next)
              .then(() => log.info('settings.auto-launch', '开机启动设置已应用', { enabled: next }))
              .catch((e) => {
                setAutoLaunch(!next);
                log.error('settings.auto-launch', '开机启动设置失败', e, { enabled: next });
                notifyError(e, t('settings.saveFailed'));
              });
          }}
        />
      ),
    },
    {
      section: 'general',
      icon: 'system_update',
      title: t('settings.update'),
      desc: t('settings.updateDesc'),
      control: (
        <div className="flex items-center gap-3">
          <ToggleSwitch
            checked={autoUpdateEnabled}
            ariaLabel={t('settings.update')}
            onChange={(next) => {
              setAutoUpdateEnabled(next);
              window.electronAPI.settings
                .set('autoUpdateEnabled', next)
                .then(() =>
                  log.info('settings.auto-update', '自动更新开关已保存', { enabled: next }),
                )
                .catch((e) => {
                  setAutoUpdateEnabled(!next);
                  log.error('settings.auto-update', '自动更新设置保存失败', e, { enabled: next });
                  notifyError(e, t('settings.saveFailed'));
                });
            }}
          />
          {updateStatus?.state === 'downloaded' ? (
            <button
              onClick={() => {
                log.info('settings.update-install', '重新打开安装包');
                window.electronAPI.updater.openInstaller().catch((e) => {
                  log.error('settings.update-install-failed', '打开更新失败', e);
                  setUpdateStatus({ state: 'error', message: t('settings.updateFailed') });
                });
              }}
              className="rounded-lg bg-primary px-3 py-1.5 font-label-md text-label-md font-medium text-on-primary transition-colors hover:brightness-110"
            >
              {t('settings.updateOpenInstaller')}
            </button>
          ) : (
            <button
              onClick={() => {
                log.info('settings.update-check', '手动检查更新');
                setUpdateStatus({ state: 'checking' });
                window.electronAPI.updater
                  .check()
                  .catch(() =>
                    setUpdateStatus({ state: 'error', message: t('settings.updateDevMode') }),
                  );
              }}
              className="rounded-lg border border-outline-variant px-3 py-1.5 font-label-md text-label-md text-on-surface transition-colors hover:bg-surface-container-high"
            >
              {t('settings.updateCheck')}
            </button>
          )}
        </div>
      ),
      extra: updateStatusText && (
        <p className="font-label-sm text-label-sm text-on-surface-variant">{updateStatusText}</p>
      ),
    },
    {
      section: 'network',
      icon: 'router',
      title: t('settings.proxy'),
      desc: t('settings.proxyDesc'),
      control: (
        <div className="flex items-center gap-2">
          <input
            value={proxyDraft}
            onChange={(e) => setProxyDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleProxyApply();
            }}
            placeholder={t('settings.proxyPlaceholder')}
            aria-label={t('settings.proxy')}
            className="w-48 rounded-lg border border-outline-variant bg-surface px-3 py-1.5 font-body-md text-body-md text-on-surface outline-none placeholder:text-outline focus:border-primary"
          />
          <button
            onClick={() => void handleProxyTest()}
            disabled={proxyTesting || proxyDraft.trim() === ''}
            className="rounded-lg border border-outline-variant px-3 py-1.5 font-label-md text-label-md text-on-surface transition-colors hover:bg-surface-container-high hover:text-primary disabled:opacity-50"
          >
            {proxyTesting ? t('settings.proxyTesting') : t('settings.proxyTest')}
          </button>
          {/* disabled 按钮不响应鼠标事件：悬浮事件挂外层 span，即时 Tooltip 显示引导语 */}
          <span
            className="flex items-center"
            onMouseEnter={(e) => {
              if (proxyTestPassed) return;
              const rect = e.currentTarget.getBoundingClientRect();
              setProxyApplyTip({
                x: rect.left + rect.width / 2,
                y: rect.bottom,
                text: t('settings.proxyTestFirst'),
              });
            }}
            onMouseLeave={() => setProxyApplyTip(null)}
          >
            <button
              onClick={() => void handleProxyApply()}
              disabled={!proxyTestPassed}
              aria-disabled={!proxyTestPassed}
              className={`rounded-lg border px-3 py-1.5 font-label-md text-label-md transition-colors ${
                proxyTestPassed
                  ? 'border-primary text-primary hover:bg-primary/10'
                  : 'border-outline-variant text-on-surface hover:bg-surface-container-high disabled:opacity-50 disabled:hover:bg-transparent'
              }`}
            >
              {t('settings.proxyApply')}
            </button>
          </span>
          {proxyUrl !== '' && (
            <button
              onClick={() => void handleProxyClear()}
              title={t('settings.proxyClear')}
              aria-label={t('settings.proxyClear')}
              className="flex items-center rounded-md p-1.5 text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-error"
            >
              <span className="material-symbols-outlined text-base">close</span>
            </button>
          )}
        </div>
      ),
    },
    {
      section: 'advanced',
      icon: 'tune',
      title: t('settings.matchStrategy'),
      desc: t('settings.matchStrategyDesc'),
      control: (
        <div className="flex items-center gap-2">
          <div className="flex gap-1 rounded-lg border border-outline-variant bg-surface-container-highest p-1">
            {(Object.keys(THRESHOLD_PRESETS) as ThresholdPreset[]).map((p) => (
              <button
                key={p}
                aria-pressed={activePreset === p}
                onClick={() => handlePresetChange(p)}
                className={`rounded-md px-3 py-1 font-label-sm text-label-sm transition-colors ${
                  activePreset === p
                    ? 'bg-primary text-on-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {t(PRESET_LABEL_KEYS[p])}
              </button>
            ))}
          </div>
          <span className="w-20 text-right font-label-mono text-label-mono text-on-surface-variant">
            {t('settings.matchValue', { value: syncThreshold.toFixed(2) })}
          </span>
        </div>
      ),
    },
    {
      section: 'advanced',
      icon: 'replay',
      title: t('settings.syncRetries'),
      desc: t('settings.syncRetriesDesc'),
      control: (
        <div className="flex items-center gap-2">
          <input
            type="range"
            min={SYNC_TUNING_RANGE.searchRetries.min}
            max={SYNC_TUNING_RANGE.searchRetries.max}
            step={1}
            value={syncRetries}
            aria-label={t('settings.syncRetries')}
            onChange={(e) => setSyncRetries(Number(e.target.value))}
            className="w-40 accent-primary"
          />
          <span className="w-10 text-right font-label-mono text-label-mono text-on-surface">
            {syncRetries}
          </span>
        </div>
      ),
    },
    {
      section: 'advanced',
      icon: 'speed',
      title: t('settings.syncInterval'),
      desc: t('settings.syncIntervalDesc'),
      control: (
        <div className="flex items-center gap-2">
          <input
            type="range"
            min={SYNC_TUNING_RANGE.searchIntervalMs.min}
            max={SYNC_TUNING_RANGE.searchIntervalMs.max}
            step={100}
            value={syncInterval}
            aria-label={t('settings.syncInterval')}
            onChange={(e) => setSyncInterval(Number(e.target.value))}
            className="w-40 accent-primary"
          />
          <span className="w-16 text-right font-label-mono text-label-mono text-on-surface">
            {t('settings.syncIntervalUnit', { value: syncInterval })}
          </span>
        </div>
      ),
    },
    {
      section: 'data',
      icon: 'folder_delete',
      title: t('settings.clearCache'),
      desc: t('settings.clearCacheDesc'),
      control: cacheConfirm ? (
        <div className="flex items-center gap-2">
          <span className="font-label-sm text-label-sm text-error">
            {t('settings.clearCacheConfirm')}
          </span>
          <button
            onClick={() => void handleClearCache()}
            className="rounded-lg bg-error px-3 py-1.5 font-label-md text-label-md font-medium text-on-error transition-colors hover:brightness-110"
          >
            {t('settings.clearCache')}
          </button>
          <button
            onClick={() => {
              clearTimeout(cacheConfirmTimer.current);
              setCacheConfirm(false);
            }}
            className="rounded-lg border border-outline-variant px-3 py-1.5 font-label-md text-label-md text-on-surface transition-colors hover:bg-surface-container-high"
          >
            {t('settings.cancel')}
          </button>
        </div>
      ) : (
        <button
          onClick={() => void handleClearCache()}
          className="rounded-lg border border-outline-variant px-3 py-1.5 font-label-md text-label-md text-on-surface transition-colors hover:border-error hover:text-error"
        >
          {t('settings.clearCache')}
        </button>
      ),
    },
    {
      section: 'about',
      icon: 'info',
      title: t('settings.about'),
      desc: t('settings.aboutDesc'),
      control: (
        <div className="flex items-center gap-3">
          <span className="font-label-mono text-label-mono text-outline">
            {version ? `SyncWave v${version}` : 'Electron · React · Tailwind'}
          </span>
          <button
            onClick={() => void handleCopyVersion()}
            disabled={!version}
            className="flex items-center gap-1 rounded-lg border border-outline-variant px-2.5 py-1 font-label-sm text-label-sm text-on-surface transition-colors hover:bg-surface-container-high hover:text-primary disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-sm">content_copy</span>
            {t('settings.copyVersion')}
          </button>
        </div>
      ),
    },
  ];
}
