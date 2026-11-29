// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SyncTaskRecord, SyncTaskStatus, PendingConfirmSession } from '@core/models/sync'
import type { PlatformMeta } from '@core/models/platform'
import { selectIntervenableIds, useAppStore } from '../../../src/renderer/src/stores/appStore'
import { installMockElectronAPI } from '../helpers/mockElectronAPI'
import { resetStores } from '../helpers/resetStores'

const makeTask = (
  id: string,
  status: SyncTaskStatus,
  overrides: Partial<SyncTaskRecord> = {},
): SyncTaskRecord => ({
  id,
  name: `任务-${id}`,
  targetPlatform: 'netease',
  source: 'text-import',
  status,
  total: 10,
  added: 0,
  failed: 0,
  createdAt: '2026/11/29 10:00:00',
  createdAtMs: 0,
  progress: status === 'running' ? 0.3 : 1,
  failedDetail: [],
  detail: [],
  rawInput: [],
  ...overrides,
})

const platformMeta: PlatformMeta = {
  id: 'netease',
  name: '网易云音乐',
  icon: 'cloud',
  capabilities: { read: true, write: true },
}

const makeSession = (taskId = 't1'): PendingConfirmSession => ({
  syncTaskId: taskId,
  task: makeTask(taskId, 'running'),
  target: 'netease',
  choices: [],
})

const state = (): ReturnType<typeof useAppStore.getState> => useAppStore.getState()

beforeEach(() => {
  resetStores()
  installMockElectronAPI()
})

describe('appStore — 任务表写入（单一写入源）', () => {
  it('upsertTask：新任务插入头部并落库', () => {
    state().upsertTask(makeTask('t1', 'running'))
    state().upsertTask(makeTask('t2', 'done'))
    expect(state().tasks.map((t) => t.id)).toEqual(['t2', 't1'])
    expect(window.electronAPI.syncHistory.upsert).toHaveBeenCalledTimes(2)
  })

  it('upsertTask：同 id 整体替换', () => {
    state().upsertTask(makeTask('t1', 'running'))
    state().upsertTask(makeTask('t1', 'done', { name: '改名' }))
    const tasks = state().tasks
    expect(tasks).toHaveLength(1)
    expect(tasks[0].status).toBe('done')
    expect(tasks[0].name).toBe('改名')
  })

  it('upsertTask：落库失败静默，不影响内存状态', () => {
    const api = installMockElectronAPI()
    vi.mocked(api.syncHistory.upsert).mockRejectedValue(new Error('db down'))
    state().upsertTask(makeTask('t1', 'running'))
    expect(state().tasks).toHaveLength(1)
  })

  it('applyBroadcastTask：终态不回滚为 running（迟到快照防回滚）', () => {
    state().upsertTask(makeTask('t1', 'running'))
    state().upsertTask(makeTask('t1', 'done'))
    state().applyBroadcastTask(makeTask('t1', 'running', { progress: 0.5 }))
    expect(state().tasks[0].status).toBe('done')
  })

  it('applyBroadcastTask：running 期间广播正常更新且不重复落库', () => {
    state().upsertTask(makeTask('t1', 'running'))
    const before = vi.mocked(window.electronAPI.syncHistory.upsert).mock.calls.length
    state().applyBroadcastTask(makeTask('t1', 'running', { name: '主进程改名', progress: 0.6 }))
    expect(state().tasks[0].name).toBe('主进程改名')
    expect(state().tasks[0].progress).toBe(0.6)
    expect(vi.mocked(window.electronAPI.syncHistory.upsert).mock.calls.length).toBe(before)
  })

  it('patchTask：字段级合并，不覆盖主进程已更新字段（回归：快照覆盖丢字段）', () => {
    state().upsertTask(makeTask('t1', 'running'))
    state().applyBroadcastTask(makeTask('t1', 'running', { name: '主进程改名' }))
    state().patchTask('t1', { progress: 0.8 })
    const task = state().tasks[0]
    expect(task.progress).toBe(0.8)
    expect(task.name).toBe('主进程改名')
  })

  it('removeTask / clearTasks：更新内存并落库', () => {
    state().upsertTask(makeTask('t1', 'done'))
    state().upsertTask(makeTask('t2', 'done'))
    state().removeTask('t1')
    expect(state().tasks.map((t) => t.id)).toEqual(['t2'])
    expect(window.electronAPI.syncHistory.remove).toHaveBeenCalledWith('t1')
    state().clearTasks()
    expect(state().tasks).toHaveLength(0)
    expect(window.electronAPI.syncHistory.clear).toHaveBeenCalledTimes(1)
  })
})

describe('appStore — 待确认会话', () => {
  it('selectChoice 与 skipChoice 互斥：选清跳过、跳清已选', () => {
    state().setPendingConfirm(makeSession())
    state().selectChoice(0, 'song-1')
    state().skipChoice(0)
    expect(state().confirmSelections[0]).toBeUndefined()
    expect(state().confirmSkips[0]).toBe(true)
    state().selectChoice(0, 'song-2')
    expect(state().confirmSelections[0]).toBe('song-2')
    expect(state().confirmSkips[0]).toBeUndefined()
  })

  it('setPendingConfirm 重置选择/跳过/收起状态', () => {
    state().setPendingConfirm(makeSession())
    state().selectChoice(0, 'song-1')
    state().dismissConfirm()
    state().setPendingConfirm(makeSession('t2'))
    expect(state().confirmSelections).toEqual({})
    expect(state().confirmSkips).toEqual({})
    expect(state().confirmDismissed).toBe(false)
  })

  it('dismissConfirm 仅收起，会话保留', () => {
    state().setPendingConfirm(makeSession())
    state().dismissConfirm()
    expect(state().confirmDismissed).toBe(true)
    expect(state().pendingConfirm?.syncTaskId).toBe('t1')
    state().setConfirmDismissed(false)
    expect(state().confirmDismissed).toBe(false)
  })

  it('selectIntervenableIds：等待确认的任务不可介入，confirming 后可介入', () => {
    state().upsertTask(makeTask('t1', 'running'))
    state().setPendingConfirm(makeSession('t1'))
    expect(selectIntervenableIds(state())).toEqual([])
    state().setConfirming(true)
    expect(selectIntervenableIds(state())).toEqual(['t1'])
  })
})

describe('appStore — 导航与搜索', () => {
  it('navigate 累积 visitedViews，重复访问不丢状态', () => {
    state().navigate('playlists')
    state().navigate('sync')
    expect(state().view).toBe('sync')
    expect(state().visitedViews.has('create')).toBe(true)
    expect(state().visitedViews.has('playlists')).toBe(true)
    expect(state().visitedViews.has('settings')).toBe(false)
  })

  it('setSearch 更新搜索词', () => {
    state().setSearch('周杰伦')
    expect(state().search).toBe('周杰伦')
  })
})

describe('appStore — init 初始化与广播', () => {
  it('装载平台与账号：loginStatus 失败 3s 后重试一次', async () => {
    vi.useFakeTimers()
    try {
      const api = installMockElectronAPI()
      vi.mocked(api.platforms.list).mockResolvedValue([platformMeta])
      vi.mocked(api.platforms.loginStatus)
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce(null)
      state().init()
      await vi.advanceTimersByTimeAsync(0)
      expect(state().platforms).toEqual([platformMeta])
      expect(state().accounts.netease).toBeNull()
      // 3s 后重试：第二次 resolve(null)，账号仍为未连接
      await vi.advanceTimersByTimeAsync(3000)
      expect(api.platforms.loginStatus).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('init 恢复同步历史与待确认会话', async () => {
    vi.useFakeTimers()
    try {
      const api = installMockElectronAPI()
      vi.mocked(api.platforms.list).mockResolvedValue([platformMeta])
      vi.mocked(api.platforms.loginStatus).mockResolvedValue(null)
      const history = [makeTask('t9', 'done')]
      vi.mocked(api.syncHistory.list).mockResolvedValue(history)
      vi.mocked(api.platforms.listPendingConfirms).mockResolvedValue([
        { taskId: 't9', platform: 'netease', playlistName: '恢复的歌单', choices: [] },
      ])
      state().init()
      await vi.advanceTimersByTimeAsync(0)
      expect(state().tasks).toHaveLength(1)
      expect(state().pendingConfirm?.syncTaskId).toBe('t9')
    } finally {
      vi.useRealTimers()
    }
  })

  it('init 幂等：重复调用不重复注册广播订阅', () => {
    const api = installMockElectronAPI()
    state().init()
    state().init()
    expect(api.syncHistory.onTaskUpdated).toHaveBeenCalledTimes(1)
    expect(api.platforms.onAccountsChanged).toHaveBeenCalledTimes(1)
  })

  it('init 注册广播：onTaskUpdated 推送进任务表（广播路径）', () => {
    const api = installMockElectronAPI()
    const holder: { cb: ((task: SyncTaskRecord) => void) | null } = { cb: null }
    const onTaskUpdated = vi.fn((cb: (task: SyncTaskRecord) => void) => {
      holder.cb = cb
      return () => {}
    })
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      ...api,
      syncHistory: { ...api.syncHistory, onTaskUpdated },
    }
    state().init()
    holder.cb?.(makeTask('t1', 'running', { name: '广播任务' }))
    expect(state().tasks[0].name).toBe('广播任务')
  })
})
