# 渲染层 zustand 收敛改造设计

> 对应 `planning.md` 第 9 节 Backlog 第 5 条「前端架构评审问题」第 1 项。
> 决策（2026-11-28）：**引入 zustand** 收敛共享状态与通知栈；组件局部状态维持 `useState` 不迁。
> 本文为实施蓝图：改造前先定稿，实施时按第 6 节三步推进，每步跑第 7 节的验证命令。

## 1. 目标与非目标

**目标**
1. 通知栈 store 化：消灭 `toast.tsx` 的模块级 `listeners` 单例总线与全局 `taskCardIds` Map。
2. App 层共享状态入 store：消除平台/账号/任务表/待确认会话/搜索的逐层 props 下传。
3. 顺带解决两个关联 backlog 项：
   - `TaskCenter` 依赖兄弟 effect 挂载顺序（Backlog 第 2 项）；
   - 任务状态双写与闭包快照覆盖（Backlog 第 4 项，见 §4.2 `patchTask`）。

**非目标**（仍留在 Backlog，不在本次范围）
- 视图 keep-alive 的 `display:none` 方案（第 3 项，store 化仅为后续铺路）；
- CDN 字体、全局隐藏滚动条、ErrorBoundary、巨型组件拆分（只拆状态层，不拆 UI 结构）；
- `useSyncRunner` 的局部 UI 状态（`running/progress/report/error`，各实例互不共享，保留在组件内）；
- i18n/theme 的 `initialSettings` 读取链路（保持现状，仅测试基建顺带收敛 mock）。

**行为等价要求**：全部存量测试必须通过；用户可见行为（任务卡、通知栈、视图切换、重试/停止/确认流程）不变。

## 2. 现状盘点（改造依据）

### 2.1 App 层共享状态下传

| 状态 | App.tsx 持有 | 下传到的组件 |
|---|---|---|
| `platforms` | 43 | Sidebar、TextCreator、PlaylistSection、LoginSection、SyncHistory |
| `accounts` | 44 | Sidebar、TextCreator、PlaylistSection、LocalPlaylistPanel、LoginSection |
| `tasks` | 45 | SyncHistory（整表 + `intervenableIds`）、TaskCenter |
| `search` | 46 | PlaylistSection（`searchQuery`） |
| `pendingConfirm` 会话五元组 | 49-55 | TextCreator、PlaylistSection、LocalPlaylistPanel（`pendingConfirm`+`onPendingConfirmChange`）、SyncHistory（`pendingChoicesCount`/`onGoConfirm`）、ConfirmSyncDialog |
| 任务写入回调 `onTaskUpdate` | 227 | TextCreator、PlaylistSection、LocalPlaylistPanel → `useSyncRunner.run` |

### 2.2 事件订阅归属

| 订阅 | 现位置 |
|---|---|
| `syncHistory.onTaskUpdated` / `platforms.onAccountsChanged` / `onNavigate` | 仅 App.tsx（181/201/163） |
| `platforms.onSyncProgress` / `onSyncStep` | 仅 `useSyncRunner.ts`（97/102） |
| `platforms.onPlaylistsRefreshed` / `onSongsRefreshed` | PlaylistSection（267/463）——局部列表数据，不迁 |
| `localPlaylists.onChanged` | LocalPlaylistPanel（143）——同上不迁 |
| `updater.onStatus` / `onCheckRequested` | SettingsView（261/266）——同上不迁 |

### 2.3 toast 函数调用面

- `notify`：PlaylistSection、LocalPlaylistPanel、TextCreator、LoginSection、SettingsView、App、`utils/notifyError.ts`（间接全项目）。
- `notifyTask` / `closeTaskToast` / `finishTaskToast`：仅 TaskCenter。
- 设计约束：`notify` 必须保留模块级函数签名（调用点零改动）。

### 2.4 现有测试基线

- 纯函数 `deriveTaskCenterState` 已有测试 `tests/core/sync/taskCenter.test.ts`——**保留不动**。
- `tests/renderer/TaskCenter.test.tsx`：渲染 `<ToastHost /><TaskCenter tasks={...} />`，mock `window.electronAPI` 为最小对象——改造后需更新挂载方式（见 §7.3）。
- 各测试文件 `beforeEach` 手写 mock，无共享 helper——本次建立共享测试基建。

## 3. 总体设计

新建目录 `src/renderer/src/stores/`，两个 store：

```
src/renderer/src/stores/
├── toastStore.ts   # 通知栈：toasts 数组 + 命令式 actions（seq/taskCardIds 内聚）
└── appStore.ts     # App 层共享状态：view/platforms/accounts/tasks/search/pendingConfirm 会话
```

**职责边界（判定规则）**
- 进 store：跨 ≥2 个组件共享、或需要从非 React 上下文（`notifyError.ts`、`useSyncRunner`）读写。
- 不进 store：单组件私有 UI 态（表单、列表页数据、拖拽多选、行内编辑等），维持 `useState`。

**命令式调用的支持**：zustand store 的 actions 可通过 `useXStore.getState().xxx()` 在组件外调用，这是选择 zustand 而非 `useSyncExternalStore` 的关键原因——`toast.tsx` 的模块级函数签名与 `useSyncRunner` 的直调得以保留。

## 4. Store 详细设计

### 4.1 toastStore（`stores/toastStore.ts`）

迁移自 `components/toast.tsx` 的模块级逻辑，`ToastHost` 与 `ToastCard` 渲染代码留在 `toast.tsx`（或迁入 `components/toast/`，实施时定）。

```ts
interface ToastState {
  toasts: ToastItem[]                      // ToastItem 类型不变
  notify: (type, title, detail?) => void   // duration 规则不变（error 6000 / detail 5500 / 4000）
  notifyTask: (key, opts) => void          // 同 key 复用 id 更新，不堆叠
  closeTaskToast: (key) => void            // 关持久卡
  finishTaskToast: (key, opts) => void     // 同 id 原地转结果卡；key 已关闭则静默
  dismiss: (id) => void                    // leaving 标记 → 250ms 后过滤
}
```

内部实现要点：
- `seq` 计数器与 `taskCardIds: Map<string, number>` 作为 store 模块内的**非响应式**闭包变量（与现状一致，只是从全局总线收敛进 store 模块）。
- `MAX_VISIBLE = 4` 挤最旧、同 key/同 id 查找更新逻辑照搬现有实现（`toast.tsx:219-235`）。
- `dismiss` 的 250ms 退出动画定时在 action 内调度（组件不再持有 timer）。
- **导出模块级函数包装**（保持现有调用点零改动）：

```ts
export const notify = (t: ToastType, title: string, detail?: string) =>
  useToastStore.getState().notify(t, title, detail)
// notifyTask / closeTaskToast / finishTaskToast 同理
```

- `ToastHost` 改为 `const toasts = useToastStore((s) => s.toasts)`，渲染不变。**不再依赖挂载顺序**——store 订阅即时生效，`TaskCenter` 可放到任意位置。

### 4.2 appStore（`stores/appStore.ts`）

```ts
interface AppState {
  // 状态
  view: View
  visitedViews: ReadonlySet<View>
  search: string
  platforms: PlatformMeta[]
  accounts: Record<string, PlatformAccount | null>
  tasks: SyncTaskRecord[]
  pendingConfirm: PendingConfirmSession | null
  confirmSelections: Record<number, string>
  confirmSkips: Record<number, true>
  confirmDismissed: boolean
  confirming: boolean

  // actions —— 导航与搜索
  navigate: (view: View) => void           // visitedViews 累积逻辑迁入
  setSearch: (v: string) => void

  // actions —— 初始化与广播（App.tsx 的 useEffect 迁移至此）
  init: () => void                          // 幂等：订阅 + 数据装载只做一次
  updateAccount: (platform: string, account: PlatformAccount | null) => void

  // actions —— 任务表（单一写入源）
  upsertTask: (task: SyncTaskRecord) => void    // 本地产生：更新 + fire-and-forget 落库
  applyBroadcastTask: (task: SyncTaskRecord) => void // 主进程广播：仅更新，不落库
  patchTask: (id: string, patch: Partial<SyncTaskRecord>) => void // 字段级合并，useSyncRunner 进度/明细用
  removeTask: (id: string) => void
  clearTasks: () => void

  // actions —— 待确认会话（App.tsx 的 confirm 状态机迁入）
  setPendingConfirm: (session: PendingConfirmSession | null) => void // 重置 selections/skips/dismissed
  resetConfirmSession: () => void
  dismissConfirm: () => void
  selectChoice: (index: number, songId: string) => void  // 选 = 清该 index 的 skip
  skipChoice: (index: number) => void                    // 跳 = 清该 index 的 selection
  setConfirming: (b: boolean) => void

  // actions —— 复杂流程（现 App.tsx 的 handler 迁入，组件只转发 UI 事件）
  confirmSyncFlow: () => Promise<void>       // 现 handleConfirmSync（316-402）
  cancelPendingFlow: () => Promise<void>     // 现 handleCancelPending（405-422）
  retryTask: (task: SyncTaskRecord) => Promise<void> // 现 handleRetryTask（261-289，复用 App 层 runner）
  stopTask: (id: string) => Promise<void>    // 现 handleStopTask（425-433）
}

// 派生 selector（纯函数导出，不存 state）
export const selectConfiguredPlatforms = (s: AppState) => ...
export const selectRunningTasksCount = (s: AppState) => ...
export const selectIntervenableIds = (s: AppState) => ...
```

**任务写入收敛（解决 Backlog 第 4 项）的关键语义**：

1. `TERMINAL_STATUSES` 防回滚从 App.tsx 迁入 `applyBroadcastTask`：existing 为终态且广播为 running 时忽略。`upsertTask` 整对象替换（终态/新建权威更新）不加此判断。
2. `patchTask`：`{ ...existing, ...patch }` 字段级合并——`useSyncRunner` 的 `onSyncProgress`/`onSyncStep` 改走 `patchTask(taskId, { progress, detail })`，**不再**用启动时快照 `{ ...baseTask }` 整体覆盖，主进程中途的字段更新（如改名）不再丢失。
3. 落库仅 `upsertTask` 做（fire-and-forget `syncHistory.upsert`，失败静默写日志）；广播到达时主进程已落库，不重复写。
4. `init()` 幂等实现：模块级 `initialized` 标志；订阅（`onTaskUpdated`→`applyBroadcastTask`、`onAccountsChanged`→重查该平台、`onNavigate`→`navigate`）在首次 `init` 时注册一次。StrictMode 双挂载不再需要 `cancelled` 防重入（组件卸载不影响已注册订阅，但**数据装载的 setState 仍需取消保护**——见 §8）。
5. 平台登录态 3s 重试逻辑迁入 `init`（fake timers 可测）。

### 4.3 useSyncRunner 改造（`sync/useSyncRunner.ts`）

- 签名删除 `onTaskUpdate` / `onPendingConfirmChange` 回调：

```ts
run({ targetPlatform, queries, name, source, sourceLocalPlaylistId?, reuseMatches? })
```

- 内部改为直调 store：
  - 建任务：`useAppStore.getState().upsertTask(baseTask)`
  - 进度/明细：`patchTask(taskId, { progress: p.ratio, detail: [...detailRef] })`
  - choice-needed：`setPendingConfirm(session)`
  - 终态（done/stopped/failed）：`upsertTask(终态任务)`
- `running/progress/report/error` 与 reset 返回不变（组件局部 UI 态）。
- 调用点变化：TextCreator / PlaylistSection / LocalPlaylistPanel 的 `run(...)` 调用删掉两个回调参数；App 的 `retryTask` 用 store action（runner 实例仍留 App 或迁入 store 模块，实施时定）。

## 5. 组件改造清单

| 文件 | 改动 |
|---|---|
| `components/toast.tsx` | `ToastHost` 订阅 store；`ToastCard` 不变；模块级 `seq/listeners/taskCardIds` 迁入 `toastStore` |
| `components/TaskCenter.tsx` | 删除 `tasks` prop，订阅 `appStore.tasks`；删除「必须声明在 ToastHost 之后」注释；`notifyTask/closeTaskToast/finishTaskToast` 改调 store 函数；`deriveTaskCenterState` 纯函数调用不变 |
| `App.tsx` | 目标 ≤150 行：删全部共享 useState 与初始化/订阅 useEffect；保留布局、`ToastHost`、`TaskCenter`、各视图容器与事件转发（调 store actions） |
| `components/TextCreator.tsx` | props 删除 `onTaskUpdate/pendingConfirm/onPendingConfirmChange`；`platforms/accounts` 改从 store 订阅；`run(...)` 删回调参数 |
| `components/PlaylistSection.tsx` | 同上；`searchQuery` 改从 store 订阅（`visible` prop 保留，属 Backlog 第 3 项） |
| `components/LocalPlaylistPanel.tsx` | 同上 |
| `components/SyncHistory.tsx` | 删除全部 props，改为 store 订阅（`tasks`、`intervenableIds`、`pendingChoicesCount`、actions） |
| `components/LoginSection.tsx` | `platforms/accounts` 从 store 订阅，`onAccountChange` 改调 `updateAccount` |
| `components/Sidebar.tsx` | `view/onNavigate/runningTasks/accounts` 从 store 订阅 |
| `components/ConfirmSyncDialog.tsx` | `session/selections/skips/confirming` 从 store 订阅，`onSelect/onSkip/onConfirm/onCancel/onDismiss` 改调 store actions |

## 6. 实施步骤（每步独立可验证、可回退）

1. **第一步：toastStore + ToastHost/TaskCenter 订阅化**（✅ 已完成 2026-11-29）
   - 建 `stores/toastStore.ts`，`toast.tsx` 只留渲染；`TaskCenter` 先保持 `tasks` prop、只改调 store 函数与位置约束；删除「必须声明在 ToastHost 之后」。
   - 验证：`npm run typecheck && npm run lint && npm run test` 全绿（51 文件 612 项 + 9 live 跳过；新增 toastStore 9 项，存量 TaskCenter 断言原样通过）。
2. **第二步：appStore + 状态迁移**（✅ 已完成 2026-11-29）
   - 建 `stores/appStore.ts`（含 init/任务/确认会话 actions）；App.tsx 改薄；各组件 props 删除与订阅改造；`useSyncRunner` 签名与内部改造同步完成（`patchTask` 合并）。
   - 实施偏差（相对设计）：复杂流程 handler（confirm/cancel/retry/stop）未迁入 store actions，而是下沉到对应组件内（ConfirmSyncDialog 内置 confirm/cancel，SyncHistory 内置 retry/stop）——组件可用 `useI18n` 取 `t`，避免 store 依赖语言上下文；App.tsx 因此缩减到纯布局薄壳（~120 行）。
   - 新增 `setConfirmDismissed` action（重新打开已收起弹窗用）；数组型 selector（`selectConfiguredPlatforms`/`selectIntervenableIds`）配套 `useShallow` 订阅（zustand v5 返回新引用会无限渲染的坑）。
   - 验证：`typecheck && lint && test && build` 全绿（53 文件 634 项 + 9 live 跳过；新增 appStore 15 项、useSyncRunner 5 项，存量 TaskCenter/SyncHistory 断言原样通过）。
3. **第三步：任务单一写入源收口**（✅ 已完成 2026-11-29）
   - 复查 `upsertTask` / `applyBroadcastTask` / `patchTask` 所有调用点：全量搜索 `TERMINAL_STATUSES/handleTaskUpdate/onTaskUpdate/onPendingConfirmChange` 仅剩 `appStore.ts` 内的防回滚逻辑（预期位置），无遗留直改 `tasks` 路径。
   - 验证：appStore 防回滚/字段合并用例与 useSyncRunner「进度事件不覆盖主进程改名」回归用例全绿。

## 7. 测试方案

### 7.1 测试基建（新增）

- `tests/renderer/helpers/mockElectronAPI.ts`：`installMockElectronAPI(overrides?)` 返回带默认 `vi.fn()` 的 `Partial<ElectronAPI>` 对象（含 `initialSettings: { language: 'zh-CN' }`、`platform: 'darwin'`、`platforms.stopSync`、`syncHistory.upsert/remove/clear/list`、`platforms.list/loginStatus/listPendingConfirms/syncPlaylist/onSyncProgress/onSyncStep/onTaskUpdated` 等）；现有各测试文件的手写 mock 逐步替换。
- `tests/renderer/helpers/resetStores.ts`：`resetStores()` —— 从 store 模块导出的 `initialState` 常量 `useAppStore.setState(initialAppState)`、`useToastStore.setState(initialToastState)`；**每个测试 `beforeEach` 必调**。
- **单例泄漏策略（重要）**：vitest 默认 `isolate: true`，跨测试文件天然隔离（各自独立模块注册表）；同一文件内多测试共享 store 单例，靠 `resetStores()` 重置。写进 helper 注释，所有涉及 store 的测试文件遵守。

### 7.2 新增测试

`tests/renderer/stores/toastStore.test.ts`（纯 store，不渲染）：
- `notify` 追加；超 `MAX_VISIBLE` 挤掉最旧一条；
- `notifyTask` 同 key 更新（不堆叠、id 复用）；不同 key 各自成卡；
- `finishTaskToast`：key 存在 → 同 id 原地转结果卡（persistent 移除、duration 生效）；key 已关闭 → 静默不动；
- `closeTaskToast` 移除对应卡；
- `dismiss`：leaving 标记 → fake timers 推进 250ms 后从数组移除；
- 持久卡被 `dismiss` 后 `finishTaskToast` 不复活（`taskCardIds` 已删）。

`tests/renderer/stores/appStore.test.ts`：
- `upsertTask`：新任务插入头部；同 id 整对象替换；触发 `syncHistory.upsert` 落库、落库失败静默；
- `applyBroadcastTask`：同 id 更新；**终态防回滚**（existing done + 广播 running → 不变）；无落库调用；
- `patchTask`：`progress/detail` 字段合并且**不覆盖主进程已更新字段**（如 `name`）——「快照覆盖丢字段」回归用例；
- `removeTask` / `clearTasks` 及对应落库调用；
- `selectChoice`/`skipChoice` 互斥（选清 skip、跳清 select）；`setPendingConfirm` 重置选择状态；
- `navigate` 的 `visitedViews` 累积；`setSearch`；
- `init`（mock electronAPI）：platforms/accounts 装载、loginStatus 失败 3s 后重试成功（fake timers）、`syncHistory.list` 恢复、`listPendingConfirms` 恢复会话、广播订阅触发（onTaskUpdated → applyBroadcastTask）、**两次 init 幂等**（断言订阅注册次数为 1）。

`tests/renderer/sync/useSyncRunner.test.ts`（新增，`renderHook` 触发）：
- mock `platforms.syncPlaylist` + `onSyncProgress`/`onSyncStep` 事件回调；
- done：store.tasks 收敛为终态记录（计数与明细自洽）；
- choice-needed：store.pendingConfirm 建立会话；
- stopped / 整体异常 failed（`markTaskDetailFailed` 明细全失败）；
- 进度事件 → `patchTask` 仅改 progress/detail，**name 保留主进程值**（回归核心改造点）。

### 7.3 存量测试调整

- `tests/renderer/TaskCenter.test.tsx`：`renderWithI18n` 改为渲染 `<I18nProvider><ToastHost /><TaskCenter /></I18nProvider>` + `useAppStore.setState({ tasks })` 注入（`rerender` 用例改为再次 `setState`）；`beforeEach` 加 `resetStores()` 与 `installMockElectronAPI()`；**断言全部保持不变**——这是行为等价的核心证据。
- `tests/renderer/SyncHistory.test.tsx` / `SongList.test.tsx` / `EncyclopediaPopover.test.tsx`：随组件 props 变化同步调整挂载方式与 mock；其余纯函数测试（i18n/ipcError/sourceLabel/buildPlaylistMenu/platformCapabilities）不动。
- `tests/core/sync/taskCenter.test.ts` 不动（纯函数保留原位）。

### 7.4 验证命令与手工回归

- 每步：`npm run typecheck && npm run lint && npm run test`；改造完成后核对 planning.md 第 4 节测试数字并更新。
- 手工回归清单（行为等价）：
  1. 同步运行 → 右上角进度卡实时更新、停止按钮可用、超 3 个任务显示汇总；
  2. 任务结束 → 卡片原地转成功/失败并自动消失；应用重启恢复的历史任务不弹结果通知；
  3. 通用 toast（保存本地/导入失败等）进出场与上限挤旧正常；
  4. 五个视图切换后各自状态保留；搜索框输入跳转歌单页；
  5. 同名选择弹窗：选/跳互斥、稍后处理可再开、确认/放弃/停止流程与任务卡结果一致；
  6. 平台登录态变化（登出/失效）侧边栏与目标平台选择即时刷新。

## 8. 风险与注意事项

1. **StrictMode 双挂载**：数据装载若留在组件 effect 需保留 `cancelled` 防重入；`init` 的订阅注册模块级幂等。建议 init 只做「订阅 + 首次装载」，装载的取消保护在 store action 内实现（`AbortSignal` 或代际标记）。
2. **广播与本地写入的时序竞态**：`patchTask` 只合并进度类字段，终态永远走 `upsertTask` 整对象替换；防回滚仅作用于「终态 ← running 广播」方向，其余方向正常覆盖。补一条用例：running 期间广播改名 → 后续 patch 不改 name → 终态 upsert 以主进程终态为准。
3. **selector 订阅粒度**：组件用细粒度 selector（`useAppStore((s) => s.tasks)` 等），避免整 store 订阅导致无关重渲染；派生值用 §4.2 导出的纯 selector 配合 `useMemo`。
4. **HMR/开发体验**：dev 下热更新会重置 store 模块级状态，可接受（刷新即恢复）；不为此引入持久化。
5. **不在本次范围**：`visible`/keep-alive 改造（Backlog 第 3 项）、ErrorBoundary（第 11 项）、巨型组件 UI 拆分（第 10 项）——store 化完成后它们是独立工单，互不阻塞。
6. **文档同步**：改造完成后核对 `CLAUDE.md` 文档同步清单与 planning.md 第 4 节易腐化数字（测试文件数/用例数、渲染层文件数变化）。
