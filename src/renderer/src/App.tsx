import { useEffect } from 'react'
import Sidebar from './components/Sidebar'
import TextCreator from './components/TextCreator'
import PlaylistSection from './components/PlaylistSection'
import LoginSection from './components/LoginSection'
import SyncHistory from './components/SyncHistory'
import SettingsView from './components/SettingsView'
import ConfirmSyncDialog from './components/ConfirmSyncDialog'
import { ToastHost } from './components/toast'
import TaskCenter from './components/TaskCenter'
import { createRendererLogger } from './logging/rendererLogger'
import { useI18n } from './i18n'
import { useAppStore } from './stores/appStore'

const log = createRendererLogger('renderer.app')

/**
 * App 布局薄壳：共享状态（平台/账号/任务表/搜索/待确认会话）在 appStore，
 * 各视图组件自行订阅；本组件只负责初始化、全局搜索与视图容器渲染。
 */
export default function App() {
  const { t } = useI18n()
  const view = useAppStore((s) => s.view)
  const visitedViews = useAppStore((s) => s.visitedViews)
  const search = useAppStore((s) => s.search)
  const navigate = useAppStore((s) => s.navigate)
  const setSearch = useAppStore((s) => s.setSearch)
  const pendingConfirm = useAppStore((s) => s.pendingConfirm)
  const confirmDismissed = useAppStore((s) => s.confirmDismissed)

  // 初始化：广播订阅 + 首次数据装载（appStore.init 幂等，StrictMode 双挂载安全）
  useEffect(() => {
    useAppStore.getState().init()
  }, [])

  const handleSearch = (value: string) => {
    setSearch(value)
    if (value.trim() && view !== 'playlists') navigate('playlists')
  }

  return (
    <div className="flex h-full overflow-hidden">
      <Sidebar />

      <div className="flex min-w-0 flex-1 flex-col">
        <header
          // macOS 无标题栏：顶部条作为窗口拖拽区，搜索框内单独恢复交互
          className={`flex items-center gap-4 border-b border-outline-variant px-6 py-3 ${
            window.electronAPI.platform === 'darwin' ? '[-webkit-app-region:drag]' : ''
          }`}
        >
          <div
            className={`flex w-96 items-center gap-2 rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2 transition-colors focus-within:border-primary ${
              window.electronAPI.platform === 'darwin' ? '[-webkit-app-region:no-drag]' : ''
            }`}
          >
            <span className="material-symbols-outlined text-base text-outline">search</span>
            <input
              value={search}
              onChange={(e) => handleSearch(e.target.value)}
              placeholder={t('app.searchPlaceholder')}
              className="w-full bg-transparent font-body-md text-body-md text-on-surface outline-none placeholder:text-outline"
            />
            {search && (
              <button
                onClick={() => {
                  log.info('search.clear', '清空搜索')
                  handleSearch('')
                }}
                className="text-outline transition-colors hover:text-on-surface"
              >
                <span className="material-symbols-outlined text-base">close</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          {visitedViews.has('create') && (
            <div className="px-6 py-6" style={{ display: view === 'create' ? undefined : 'none' }}>
              <TextCreator />
            </div>
          )}
          {visitedViews.has('playlists') && (
            <div
              className="px-6 py-6"
              style={{
                display: view === 'playlists' ? 'flex' : 'none',
                height: view === 'playlists' ? '100%' : undefined,
                flexDirection: 'column',
              }}
            >
              <PlaylistSection visible={view === 'playlists'} />
            </div>
          )}
          {visitedViews.has('sync') && (
            <div className="px-6 py-6" style={{ display: view === 'sync' ? undefined : 'none' }}>
              <SyncHistory />
            </div>
          )}
          {visitedViews.has('accounts') && (
            <div className="px-6 py-6" style={{ display: view === 'accounts' ? undefined : 'none' }}>
              <LoginSection />
            </div>
          )}
          {visitedViews.has('settings') && (
            <div
              className="px-6 py-6"
              style={{ display: view === 'settings' ? undefined : 'none' }}
            >
              <SettingsView />
            </div>
          )}
        </main>
      </div>

      {/* 分步确认弹窗：会话与选择状态在 appStore，切换视图不丢失；「稍后处理」收起后仍可从同步历史重新打开 */}
      {pendingConfirm && !confirmDismissed && <ConfirmSyncDialog />}

      {/* 右上角全局通知 */}
      <ToastHost />
      {/* 任务中心：逻辑组件（不渲染 DOM），把同步任务进度/结果推送到通知栈。
          通知栈经 toastStore 订阅，与挂载顺序无关 */}
      <TaskCenter />
    </div>
  )
}
