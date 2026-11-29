import { createRendererLogger } from '../logging/rendererLogger';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/translations';
import { selectRunningTasksCount, useAppStore, type View } from '../stores/appStore';

const log = createRendererLogger('renderer.nav');

export type { View } from '../stores/appStore';

const NAV_ITEMS: Array<{ id: View; labelKey: TranslationKey; icon: string }> = [
  { id: 'create', labelKey: 'nav.create', icon: 'edit_note' },
  { id: 'playlists', labelKey: 'nav.playlists', icon: 'queue_music' },
  { id: 'sync', labelKey: 'nav.sync', icon: 'sync_alt' },
  { id: 'accounts', labelKey: 'nav.accounts', icon: 'switch_account' },
  { id: 'settings', labelKey: 'nav.settings', icon: 'settings' },
];

export default function Sidebar() {
  const { t } = useI18n();
  const view = useAppStore((s) => s.view);
  const navigate = useAppStore((s) => s.navigate);
  const accounts = useAppStore((s) => s.accounts);
  const runningTasks = useAppStore(selectRunningTasksCount);
  // `!= null`：仅统计已连接（undefined=未查询、null=未连接均不计入）
  const loggedInCount = Object.values(accounts).filter((a) => a != null).length;
  const isMac = window.electronAPI.platform === 'darwin';

  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-outline-variant bg-surface-container-lowest px-3 py-4">
      {/* macOS 隐藏标题栏后为红绿灯留白，同时作为窗口拖拽区 */}
      {isMac && <div className="h-9 shrink-0 [-webkit-app-region:drag]" />}
      <div className="flex items-center gap-2 px-2">
        <span className="material-symbols-outlined text-base text-primary">graphic_eq</span>
        {/* 品牌名跨语言一致，直接使用字面量（app.title 含副标题，保留给窗口标题使用） */}
        <p className="font-label-md text-label-md font-semibold leading-tight text-on-surface">
          SyncWave
        </p>
      </div>

      <nav className="mt-6 flex flex-col gap-1">
        {NAV_ITEMS.map((item) => {
          const active = view === item.id;
          return (
            <button
              key={item.id}
              onClick={() => {
                log.info('nav.click', '侧边栏切换视图', { view: item.id });
                navigate(item.id);
              }}
              className={`flex items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors ${
                active
                  ? 'bg-primary-container/15 text-primary'
                  : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
              }`}
            >
              <span className={`material-symbols-outlined text-base ${active ? 'fill' : ''}`}>
                {item.icon}
              </span>
              <span className="font-label-md text-label-md flex-1">{t(item.labelKey)}</span>
              {item.id === 'sync' && runningTasks > 0 && (
                <span className="rounded-full bg-primary px-1.5 py-0.5 font-label-sm text-label-sm font-medium text-on-primary">
                  {runningTasks}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="mt-auto flex flex-col gap-2">
        <div className="rounded-lg border border-outline-variant bg-surface-container-low p-3">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-sm text-tertiary">headphones</span>
            <p className="font-label-sm text-label-sm text-on-surface">
              {t('sidebar.platformsOnline', {
                count: loggedInCount,
                total: Object.keys(accounts).length,
              })}
            </p>
          </div>
        </div>
      </div>
    </aside>
  );
}
