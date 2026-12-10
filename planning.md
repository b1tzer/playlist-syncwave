# 技术规划与当前状态

> 对应 `PRD.md` 的 V0.1（MVP）。本文以**当前代码**为准，描述现行技术约定、已交付能力与发布前人工验收清单；过程叙事（原计划、已变更注记、修复迭代与阶段性测试数字）不再保留，追溯请查 git 历史。

---

## 1. 技术选型（当前）

| 领域 | 选择 | 依据 |
|---|---|---|
| 桌面框架 | Electron（45） | TS 全栈对 AI 生成与调试最友好；国内平台非官方 API 参考实现多为 Node.js 生态；签名与自动更新链路成熟。core 层平台无关，保留未来迁移余地 |
| 语言 | TypeScript（strict，6.0.3） | 类型即契约，错误在编译期暴露；TS7 与 typescript-eslint 冲突，故固定 6.x |
| UI | React 19 + Vite 8 + Tailwind CSS 4 | 快速出可用界面，与 Vite 同源 |
| 状态管理 | Zustand 5 | 轻量、样板代码少 |
| 本地存储 | better-sqlite3 13.2.0（WAL） | 同步 API、性能足够（万级歌曲）、类型友好；native 模块需 rebuild 到 Electron ABI |
| 凭证存储 | Electron `safeStorage` | 满足「不明文落盘」硬性要求；无需额外 native 依赖；仅主进程读写 |
| 单元测试 | Vitest 5 | 与 Vite 同源、启动快、TS 原生支持 |
| 页面实测 | Playwright（调研工具，非项目依赖） | 用于上游登录态页面字段/DOM 实测，不是自动化 E2E 套件 |
| 代码规范 | ESLint + Prettier | agent 与人类遵守同一套约定 |
| 打包 | electron-builder 26 + electron-updater 6 | Windows NSIS + macOS dmg/zip + Linux AppImage；GitHub Releases 发布 |

**设计约束**
- `core/` 禁止 import Electron、Node 内置模块或任何平台 SDK —— 保证可独立测试与可迁移
- 主进程与渲染进程通过 preload contextBridge 通信，`nodeIntegration: false`、`contextIsolation: true`、渲染层 `sandbox: true`，preload 为 CJS 输出
- 平台差异全部收敛在 `platforms/`，core 只依赖 `PlatformAdapter` 接口
- 凭证只经主进程 safeStorage 加密读写，渲染进程永不接触原始凭证；日志全量脱敏
- 用户可见 UI 文案走 i18n（zh-CN / en-US），core 与主进程日志用简体中文

---

## 2. 架构分层

```
src/
├── core/          # 平台无关的纯业务逻辑（可用 Vitest 独立测试）
│   ├── models/    # 领域类型：Song / Playlist / ParseResult / PlatformAccount
│   ├── parser/    # 文本快速创建：探测、行分类、顺序判定、结构格式解析
│   ├── matcher/   # 歌曲匹配引擎：归一化、模糊匹配、金标准判定
│   ├── sync/      # 同步引擎：差异计算、并发搜索、候选确认、停止/跳过
│   ├── export/    # 歌单导出（m3u/csv）
│   ├── logging/   # 日志（递归脱敏、请求失败出入参记录）
│   ├── cachePolicy.ts
│   └── sync/tuning.ts  # 同步调优参数单一事实源
├── platforms/     # 插件化平台适配器（import.meta.glob 自动收集，每个平台一个目录）
│   ├── base.ts    # PlatformAdapter 接口与模板方法（BasePlatformAdapter）
│   ├── meta.ts    # PlatformModule 元信息类型
│   ├── index.ts   # glob 收集器
│   ├── netease/   # 网易云音乐（NeteaseCloudMusicApi）
│   ├── qqmusic/   # QQ 音乐（qq-music-api Node 模式）
│   ├── kugou/     # 酷狗音乐（kugoumusicapi 库模式）
│   ├── applemusic/# Apple Music（社区路径 Web API）
│   ├── spotify/   # Spotify（官方 Web API + OAuth PKCE）
│   └── migu/      # 咪咕音乐（H5 接口 + 短信验证码登录，含 rsa.ts）
├── main/          # Electron 主进程：IPC、数据库、凭证、平台注册、日志、更新
├── preload/       # 预加载脚本：安全的 contextBridge API（CJS 输出）
└── renderer/      # React UI（i18n 中英双语）
tests/             # Vitest 单元测试（core/main/platforms/renderer）
```

---

## 3. 已交付能力（当前状态）

### 3.1 文本快速创建
- 格式自动探测 `detectFormat`：json > m3u > lrc > csv > share > lines；行分类 `classifyLine`：`song / meta / template / chat / link / noise`。结果记入 `ParseResult.format` 与 `ignoredLines`，用户无需选择格式
- 字段顺序 `core/parser/orderInfer.ts`：仅用强结构信号（书名号 +0.40 歌名、版本词 +0.35 歌名、多人名 +0.35 歌手、feat. +0.30 歌手、长度弱信号），差值 ≥0.25 定序；整段投票阈值 60%（样本 ≥2）裁决歧义行；双字段均无中文默认 artist-first，其余默认 title-first。**不使用本地歌手词典**；`ParseOptions.order` 仅作高级覆盖
- 顺序最终由平台搜索验证裁决：`MatchQuery.alternatives` 携带双候选，`planSync` 主候选搜索 + `exactMatch` 反向精确匹配（候选标题 == query 歌手且候选歌手 == query 歌名 → 判定字段颠倒）+ 备选搜索；`maxSearchesPerSong=4` 控制开销；版本标记经 `pickBestVersion` 匹配同版本候选
- 边界处理：CSV 双引号转义与 `""` 转义；冒号前缀锚定剥离（数字冒号不剥、中文昵称必剥、英文昵称 ≤8 字符且剩余含中文才剥）；版本词边界正则 `\b(live|remix|cover|demo|acoustic|instrumental|ver\.?)\b` 避免词根误判
- 输入区 TAG 化：`lines` 为唯一数据源，实时解析；`onPaste` 从剪贴板取原始换行拆行；逐标签编辑（Enter 提交 / Esc 取消 / blur 提交）、删除；重复歌曲 `songDupKey` 归一化标记「重」徽章并在创建时去重；被忽略行可见可恢复
- 歌单名留空时按「今日日期 + 第一首匹配歌曲风格」自动命名；无风格时仅日期

### 3.2 匹配与同步
- 同步流程**先建单 → 匹配 → 写入**（`runSyncPipeline` → `createThenSync`；core 入口 `syncPlaylist` 同序）：建单失败即任务失败；歌单已建即为成功，空歌单按 done + 明细失败数如实呈现（渲染层/主进程/系统通知提示「歌单已创建但未写入歌曲」）；choice-needed 挂起时歌单已建，确认后经 `existingPlaylistId` 直接写入；断点恢复按检查点阶段区分：`adding` → `resumeSync` 直写剩余批次，`created`/匹配中断 → `completeAfterCreate` 补跑匹配后写入；歌单名留空自动命名仅用日期
- 代理金标准（`core/matcher/exactMatch.ts`）：ISRC 国内平台不暴露，采用标题 + 歌手归一化精确相等 = `exact` 自动选；同歌不同作者 = `title-only` → `choice-needed` 两阶段（planSync → 用户选择 → executeSync，plan 缓存于 `pendingSyncs`，`platform:confirm-sync` 完成写入）；feat./多人名按人名交集判定，视为同一歌手则不进手动面板
- 评分因子（T8）：归一化含小写/繁转简/全角转半角/去括号；歌手 exact +0.15 / partial +0.05；专辑 exact +0.05 / partial +0.02；版本标记同 +0.08 / 异 −0.05；时长 +0.02。斜杠不切分（乐队名 `Weird Fishes/Arpeggi`）
- 并发（`core/sync/syncPlaylist.ts`）：`searchConcurrency` 默认 3 的受控并发池；`searchIntervalMs` 为**全局相邻两次搜索请求的最小间隔**（预约式限速器）；同一首歌「歌名+歌手」与「纯歌名」并行预取；任务内关键词缓存（normalize(keyword) 为 key，含在途 promise 去重，失败不缓存）；任一请求 `rateLimited` 触发全局冷却 4s；搜索超时 15s、建单/加歌 60s；结果按输入 index 顺序收敛，进度/明细/断点语义与串行一致
- 介入控制：`AbortSignal` 停止、`skipCheck` 跳过当前歌曲；`SyncAbortedError` 携带 partial 明细收敛为 `stopped` 报告；逐首明细存 `sync_tasks.detail`，重启后详情抽屉可见；重启残留 running 任务归 `interrupted`，stopped 保持
- 同步来源：文本快速创建（`text-import`）、平台歌单跨平台同步（`playlist-import:<来源平台id>`，同步历史行展示「A 平台 → B 平台」，旧记录 `playlist-import` 兜底显示「歌单导入」，`sourceLabel.ts` 的 `sourcePlatformId` 解析）与本地歌单同步（`local-playlist`）；失败按稳定 reason 码在渲染层翻译，平台原始错误透传；先建单流程下空输入不建单，未匹配保留已建空歌单

### 3.3 平台接入
- **网易云**：`NeteaseCloudMusicApi`（CJS + 内联 createRequire）；连续快搜触发 405 风控，限速 + 指数退避重试；`/login/qr/*` 扫码登录；歌单列表过滤 `specialType=5` 与 `subscribed=true`，仅显示自有歌单；写接口 `playlist_name_update` / `playlist_delete` / `playlist_track_delete`；`PlatformPlaylist` 带 `webUrl`（music.163.com）与 `appUrl`（orpheus://）；翻唱/改编条目歌手 `ar[].id` 上游恒 0（实测确认），过滤不进入 `singerIds`，点击回退名字搜索（百科服务层 `isValidEntityId` 再兜底拦截 "0"）
- **QQ音乐**：`@yakult-green-tea/qq-music-api` **Node 模式**（主进程加载包根模块启动内置 Koa 服务，含 MQTT，动态空闲端口，handler 转发 127.0.0.1:端口）；serverless 模式不支持 qqmusic 通道；`/login/qr/*`（key/create/check）为 **GET**（Node 模式 POST 会 405）；三通道扫码（qqmusic/wechat/qq）；`QQ_SESSION_SECRET` 与会话文件持久化到 userData；写操作每批 ≤100；`webUrl`（y.qq.com）与 `appUrl`（qqmusic://）；genre 字段上游恒 0，映射为 undefined，不调用 `/song/genre`
- **酷狗**：`kugoumusicapi` **库模式**（createRequire 直调扁平函数，不启动 HTTP 服务）；token 与设备指纹（guid/mid/dev/dfid）绑定，持久化到 `userData/kugou-device.json`，删除后登录失效；歌单过滤 `type=1`（收藏他人），`is_mine` 恒 0 不可用；歌曲拉取双路径（自建走云歌单 listid、收藏走公开歌单 global_collection_id，空则回退）；搜索 `v2/search/song` 的 `data.lists` 为 flat 歌曲数组（兼容嵌套协议），`error_code=1002` 判为限流；加歌 `名称|hash|album_id|mixsongid`、删歌按 fileid；标题 `<em>` 高亮需剥离，`timelen` 微秒脏值需换算
- **Apple Music**：社区路径（网页前端 developer token `iss=AMPWebPlay` + 登录 cookie 的 `media-user-token`）；读接口 `api.music.apple.com`，写接口必须 `amp-api.music.apple.com`（删除在官方主机固定 401）；无「移除歌曲」端点（批量删除按钮置灰 + 悬浮提示原因）；建单/加曲单次上限 100、分批写入，新建歌单 404 时 1.5s 重试一次；catalog search limit ≤25，搜索词把 ` - ` 替换为空格；官方 API 无用户资料接口，`userId` 为 storefront 地区码；网页登录 cookie 到手即落最小凭证并广播 `pending: true` 临时登录态，昵称（`profileSelector`）与账户页 Apple ID 邮箱（`accountProbe`）在隐藏窗口后台串行补全后经 `accounts:changed` 刷新；邮箱属 PII，仅存本地加密凭证，日志不记录
- **Spotify**：官方 Web API 自实现（无第三方库）。登录为 OAuth 2.0 Authorization Code + PKCE 桌面标准流（`webLoginPrepare` 生成 verifier/challenge → 主进程 `beginOAuthLogin` 拦截 `redirectUri` 导航提取授权码 → `webLoginSetup` 换 token）；client id 为 `src/platforms/spotify/index.ts` 的 `CLIENT_ID` 常量（已填入 Playlist-SyncWave 应用，2026-12-10 注册），回调 `http://127.0.0.1:8898/callback` 无需真实可达；scope 含读写歌单 + 读邮箱。凭证 JSON 含 access/refresh token 与过期时间，access token 过期自动刷新（提前 60s 判定），401 强制刷新重试一次；刷新后的新凭证经 keepAlive 持久化。歌曲带官方 ISRC（`external_ids.isrc` → `identifiers.isrc`），搜索 `GET /v1/search?type=track`（limit 上限 50 已夹取）、建单 `POST /v1/me/playlists`（上限 11000 歌单）、加/删歌 `POST/DELETE /v1/playlists/{id}/tracks`（uris 批量 ≤100）、删单 = 取消关注。429 判限流，其余错误带状态码供可重试分类；中国区账号不可用，需可访问 spotify.com 的网络环境
- **咪咕音乐**：H5 接口自实现（端点与参数来自社区库接口清单 + 实测响应样本）。登录为手机号 + 短信验证码（`loginType: 'sms'`，渲染层新增表单弹窗；passport 动态密码通道，手机号/验证码经 RSA PKCS#1 加密表单——公钥来自 `POST passport.migu.cn/password/publickey` 的 hex modulus/exponent，`migu/rsa.ts` 组 PEM 后用 node:crypto 加密）；passport token 经 `token-validate` 换 pacmtoken（Set-Cookie 回读）。凭证即 pacmtoken 字符串，业务请求 Cookie 注入、上游经 Set-Cookie 轮换新 token（适配器回读暂存，keepAlive 交还主进程持久化）。读接口实测：搜索 `/bmw/search/song/v1.0`（`data.items[].song`）、歌单歌曲 `/MIGUM3.0/resource/playlist/song/v2.0`（`data.songList`）、我的歌单 `/user/h5/my-music-list/v1.0`；写接口（建单 `/pc/open/api/music-list/add/v2.0`、加歌 `/pc/user/api/add-music-list-song/v1.0`、改名/删歌 `/pc/user/h5-import-musiclist/v1.0`、删单 `deleteMusicList.do`）来自社区库清单，2026-12-10 真机账号实测通过（`tests/live/miguLive.test.ts` 8/8）；登录态校验走 `mgateway/api/checkPacMtoken`，昵称经 `queryUserInfo` 宽松解析（抓不到回退「咪咕用户」）；封面相对路径拼 `d.musicapp.migu.cn`，时长秒→毫秒

### 3.4 歌单、缓存与数据层
- 歌单管理：重命名（内联编辑）、删除（两步确认）、增删歌曲，`capabilities.write` 平台才显示管理操作；本地歌单库（事务化整单替换/追加/按位删除重排，无需登录）；导入 m3u/m3u8/csv/txt/lrc/json（5MB 上限、去 BOM），导出 m3u/csv；平台与本地歌单列表共用唯一模板 `PlaylistList.tsx`（行结构、封面 / 单行名称 / 歌曲数、来源平台 logo、选中配色、错峰入场动效与行内重命名都在模板内），样式常量在 `playlistRowStyles.ts`、长文本在 `MarqueeText.tsx`，调用方只传数据与回调；平台标识在所有区域只显示 `PlatformLogo`，平台名称仅保留在 `title`/`alt`、右键菜单文字描述与必要说明文案中（平台切换、账号卡片、同步目标、文本导入、同步历史、扫码弹窗统一；右键菜单文案保持原样）
- 歌曲列表 `SongList.tsx`：`showHeader` 开启时渲染「# / 歌名 / 歌手 / 专辑 / 时长」固定表头（列宽与数据行对齐、整列缺失同步隐藏、行尾操作列等宽占位）；封面缺失回退音符图标；超长文本 marquee 裁剪；`selectable` 可选开启鼠标多选（无复选框：点击行切换选中、Shift 点选锚点到当前行整段连选、按下拖动超 5px 后按经过行整段框选并抑制一次 click；选中高亮与歌单列表一致用 `transition-colors` 渐变），列头在选中后切换为「已选 N 首 / 全选 / 取消选择 / 删除所选」文字工具条，未选中时列头也提供全选入口，一次 IPC 批量删除；平台歌单按 `removeSongs` 能力置灰并悬浮显示原因，本地歌单按 position 批量删除后同步重排序号；搜索结果与同步历史不开多选
- 歌单选择：`usePlaylistMultiSelect.ts` 统一实现拖拽框选（5px 阈值、锚点→当前行）、Cmd/Ctrl+单击切换，已选计数/清除用 `PlaylistSelectionStatus.tsx`；右键菜单由 `buildPlaylistMenu.tsx` 统一构造公共项（重命名/同步到/导出/删除），「新建歌单」仅列表空白区右键显示（行右键 stopPropagation 不显示），平台专属项（打开链接）走 `extraItems`，「同步到本地」经 `localSync` 参数排在所有平台目标之前（应用 logo，单选弹目标选择、多选逐个保存为新本地歌单），删除确认统一 `PlaylistDeleteDialog.tsx`，本地按平台同等对待；菜单渲染仍用 `ContextMenu.tsx`；新建歌单内联表单在 `PlaylistList.tsx` 统一渲染，本地不再有右上角独立新建按钮，平台新建通过 `platform:playlist-create` 调适配器（六平台均实现），本地走 `local-playlist:create`（portal 挂载、视口翻转定位、键盘导航、滚动/resize 关闭、role/aria）；多选支持「同步到」各平台（每个歌单各自同步、各建各的目标歌单，不合并；并行准备后并发发起独立任务，待确认会话先到先弹排队）与「同步到本地」，单选另含重命名/应用打开/浏览器打开（scheme 白名单 http/https/orpheus/qqmusic）；本地歌单列表右键复用同一菜单，含重命名、按目标歌单同步到（已登录且可写平台）、导出 m3u/csv、删除（两步确认），无歌曲时同步/导出项禁用，同步中或待确认时同步项禁用
- 添加歌曲搜索：`page` 参数贯通适配器和 IPC，六平台分页映射（酷狗 page/pagesize、QQ page 单页 20、网易云 offset=(page-1)*limit、Apple catalog offset、Spotify offset、咪咕 pageNo）；渲染层单页 20 条，`LoadMoreSentinel` 提前 200px 预取；按钮三态（添加 / 添加中 / 已添加禁用）；面板失焦收起；`SongSearchResults` 在平台歌单与本地歌单两处复用；歌单卡片歌曲数增删后就地 ±1
- 异常与加载：所有异常统一走 `renderer/src/utils/notifyError.ts` 右上角 toast（平台中文文案作详情、代码性报错过滤为通用标题），无组件内联错误条；歌单列表/歌曲拉取 30s 超时；超 3s 文案切「网络较慢，正在获取中…」并保持转圈，loading 区域居中
- 数据库：正式版 `userData/app.db`、开发版 `userData/dev/app.db`（由 `src/main/appPaths.ts` 在 ready 前隔离，`PLAYLIST_USER_DATA_DIR` 可覆盖；WAL），十三张表——`sync_tasks`（同步历史，逐首明细权威存 `sync_task_items` 行表，`detail` JSON 列保留兼容旧任务读取）、`app_settings`、`song_mappings`（人工确认优先）、`playlist_cache`、`playlist_song_cache`、`playlist_song_meta`、`playlist_cache_schema`（按 platform 隔离 scope）、`local_playlists`、`local_playlist_songs`、`local_playlist_sources`（本地歌单 ↔ 平台歌单多来源）、`encyclopedia_entity_mappings`（百科纠偏「名字 → 实体 id」映射，`(platform, kind, name)` 唯一）、`schema_migrations`。本地歌单扩展：`local_playlists` 存 `source_platform` / `source_playlist_id` / 链接 / `owner_id` / `extra_ids` JSON（酷狗 gcid 等）/ `cover_url` / `cover_source`；`local_playlist_songs` 存 `source_platform` / `source_song_id` / `identifiers` JSON（平台次级唯一 id）/ `cover_url`，另有 `(source_platform, source_playlist_id)` 与 `(playlist_id, source_platform, source_song_id)` 索引；`local_playlist_sources` 主键 `(playlist_id, platform, source_playlist_id)`，存链接/ownerId/extra_ids/cover_url/last_synced_at 并有 `(platform, source_playlist_id)` 唯一索引（一个平台歌单只归属一个本地歌单，一对多而非多对多）
- 迁移：`main/migrations.ts` 当前为发布前基线 `version=6` + v7（本地歌单来源/唯一标识列与索引）+ v8（封面列）+ v9（多来源关系表 + 存量回填）+ v10（平台歌单唯一归属约束与重复来源清理）+ v11（`sync_tasks.source_local_playlist_id`，本地歌单 → 平台同步的来源记录）+ v12（`encyclopedia_entity_mappings` 百科纠偏映射表）+ v13（`playlist_song_cache.identifiers` 列，百科歌词/发行时间定位；列补丁均包在 `tableExists` 检查内，全新库跳过由 Store 最新 DDL 建表）+ v14（`local_playlist_sources.role` 列区分来源/同步目标，按富信息回填 linkSyncTarget 历史行）+ v15（`sync_task_items` 明细行表 + 存量 detail JSON 回填）；`runMigrations` 在 `getDatabase()` 中先于所有 Store 建表；后续 `MIGRATIONS` 只追加（version ≥ 16）、不修改、不删除。明细双轨：逐首高频路径 `upsertTaskItem` 单行 upsert（不再整列重写 JSON）、标量节流路径 `updateTaskFields` 不动行表、终态/恢复写回 `upsertTask` 全量替换主行+行表；读侧行表有行即权威、无行回退 detail JSON。schema 漂移检测 `tests/main/schemaDrift.test.ts`：迁移链终点与 Store DDL 终点必须完全一致（双轨安全网）
- 缓存策略（`core/cachePolicy.ts` + `playlistCacheService` + `playlistCacheStore`）：列表 TTL 10min、歌曲 TTL 30min；手动强制刷新为令牌桶（容量 3、每 10s 补 1 令牌），令牌不足静默降级返回缓存，渲染层按钮同步冷却；单飞去重共享在途请求；重命名/删除/增删歌曲/同步建单后联动失效；缓存 schema 版本**按平台**（基线 `PLAYLIST_CACHE_SCHEMA_BASE_VERSION=7` + 平台级覆盖 `PLAYLIST_CACHE_SCHEMA_BY_PLATFORM`，service 经 `playlistCacheSchemaVersion(platform)` 取值——单平台映射变化只该平台缓存重验，跨平台协议变化才 bump 基线；v5→v6 封面 URL 统一 https；v6→v7 歌曲缓存补 `identifiers` 次级标识列，百科歌词/发行时间定位需要）；歌曲缓存 `identifiers` 参与 diff（JSON 文本比较，旧缓存缺标识时判变化整单重写）。封面一律 https：平台适配器源头 `toHttps` 升级，渲染层 `utils/coverUrl.ts` 兜底（打包版 CSP `img-src` 只放行 https）
- 登录态内存缓存（`main/loginStatusCache.ts`）：`platform:login-status` 命中直接返回，首次查询写入；扫码登录成功/登出/保活失效时清除，网页登录先写 `pending` 临时态、后台补全后覆盖；渲染层初始化逐平台独立点亮，失败平台 3s 重试
- 数据层模式：`createXxxStore(db)` 依赖注入 + `appDatabase.getDatabase()` 统一入口 + `xxxService.ts` 供 IPC 调用
- 平台歌单导出到本地：右键「保存到本地歌单」弹出选择层，可新建或合并到已有本地歌单；IPC `local-playlist:import-platform` 经 `localPlaylistImportService` 复用适配器 `getPlaylistSongs` 全量拉取（30s 超时、上限 10000 首），`syncPlatformPlaylistToLocal` 按「平台 + 歌单 id」查来源关系：命中则按来源歌曲 id 增量更新/追加（不删除上游已移除的歌），未命中才建单；把 `PlatformSong.id` 与 `PlatformSong.identifiers` 一并落库；写入后广播 `local-playlist:changed`，本地歌单面板自动刷新。字段白名单校验在 `localPlaylistService`，未知 key 丢弃。关系为**本地 1 → 平台多**：同一平台歌单只归属一个本地歌单，重复登记改派；v10 唯一索引保证约束。反向（本地歌单 → 平台）同步建单成功后经 `registerLocalPlaylistSyncTarget` → `localPlaylists.linkSyncTarget` 登记关系（只写关系表，不改本地歌单的来源/封面列，v14 起 role='target'）并广播 `local-playlist:changed` 点亮平台 logo；来源本地歌单 id 随 `SyncTaskRecord.sourceLocalPlaylistId`（`sync_tasks` 列，迁移 v11）持久化，重启续写完成时同样登记。**平台 → 平台链路闭环**：平台歌单右键「同步到 [平台]」单选时先幂等保存本地快照（登记来源关系）再发起同步，建单成功后登记目标关系——来源平台歌单 X → 本地快照 → 目标歌单 Y 完整链路落在 `local_playlist_sources`（X 来源行 + Y 目标行挂同一本地歌单），`listSyncTargets` 按 role='target' 查询。建单前按**关系命中优先、同名检测兜底**：`createThenSync` 先查已登记的目标行（目标歌单改名也能识别，`findLinkedSyncTarget`）挂起 `playlist-conflict` 会话（`linkedFromSync` 标记「上次已同步」），未命中再按名称检测（`findSameNamePlaylist`/`suggestNewPlaylistName` 纯函数）；决策经 `platform:confirm-playlist-conflict` → `continueAfterPlaylistConflict` 继续匹配写入，检测失败静默降级。**增量更新 diff**：选「增量更新」时先拉目标歌单已有歌曲 id（`SyncTarget.getExistingSongIds`，失败静默降级全量写入），`executeSync` 按 `skipExistingSongIds` 把命中的明细标 `existed`（跳过写入、不计 added/failed，整体异常收敛不改写 existed），只写新增批次，报告 `skippedExisting` 计数、任务详情独立「目标歌单已有（跳过写入）」分组；咪咕 100001「名称已存在」兜底：`doCreatePlaylist` 捕获后回读歌单列表按名称复用已有歌单 id（与「响应无 id」回读兜底共用 `findPlaylistByName`），同步不再因重名整体失败
- 本地歌单封面：`cover_url` / `cover_source` 只接受 https（service 层校验），导入复制平台歌单/歌曲封面，手工歌单首次添加带封面歌曲后派生；存量导入歌单在读取时从 `playlistCache` 惰性回填：歌单封面在 `listLocalPlaylists` 按来源歌单 id，歌曲封面在 `getLocalPlaylistSongs` 按缓存顺序/来源歌曲 id，只填空行，不发网络请求。渲染统一 `CoverImage.tsx`（https 兜底、加载失败回退图标、URL 变化重置），平台歌单/歌曲/候选卡片/本地歌单共用
- 实体面板（原百科面板）：`SongList` 中歌名/歌手名/专辑名可点（hover 品牌绿下划线），点击弹出 `EncyclopediaPopover`（锚点定位 + 点外部/Esc 关闭，沿用 ContextMenu 模式）。歌名点击为「歌曲详情卡」：封面/时长/歌手/专辑/来源平台本地即时渲染，经 `song-detail:lookup` → 主进程 `songDetailService`（LRU + 单飞 + 令牌桶，失败静默返回 null）异步补充歌词（LRC 剥离时间戳、预览 6 行展开收起）、发行时间与「在平台打开」跳转；**歌手点击显示歌手歌曲清单、专辑点击显示发行时间与专辑曲目清单（已按需求移除百科正文与 Wikipedia 兜底）**。歌手/专辑点击走 `encyclopedia:lookup` → 主进程 `encyclopediaService` 编排「纠偏映射 → 搜索 → 消歧打分 → 详情」，支持网易云 + QQ + 酷狗（adapter 可选原语 `encyclopedia.search/detail`、`songDetail.detail`；QQ 歌手歌曲走 `/singer/songs?mid=`、专辑曲目走「专辑名搜索 + 精确过滤 + mid 去重」、歌词走 `/getLyric?songmid=`；网易云歌手歌曲走 `artists` 模块 `body.hotSongs`、专辑曲目走 `album` 模块 `body.songs`+`publishTime`、歌词走 `body.lrc.lyric`；酷狗 android 加密 + 设备指纹即可读（`KUGOU_API_MID` 是设备指纹非登录态，登录凭证经 `getCredential` 注入、有登录态传登录 cookie）：歌手歌曲走 `artist_audios`（`data` 直接数组、条目 `audio_name`/`author_name`/`timelength`）、专辑走 `album_detail`（`data[0].publish_date`）+`album_songs`（`data.songs`）、搜索走 `search type=author/album`（歌手条目大写驼峰 `AuthorId`/`AuthorName`/`Avatar`、专辑条目全小写 `albumid`/`albumname`/`singer`）——✅ 匿名设备指纹实测；歌词接口需歌词 id+accesskey 无来源故仅提供平台跳转；发行时间归一化在 `platforms/releaseDate.ts`）。同名消歧：`rankCandidates` 打分（精确全名 100 > 前缀 60 > 子串 40，opencc 简繁归一、别名双向、流派/热度弱信号），唯一精确命中直达、多候选面板内点选；用户点选写入 `encyclopedia_entity_mappings`（迁移 v12，`(platform, kind, name)` 唯一）并回写本地歌曲 `identifiers.singerIds`（`local-playlist:update-song-identifiers`，白名单校验）下次直达；「不对？换一个」经 `forceSearch` 重查候选。服务内 LRU（forceSearch 独立键）+ 单飞 + 按平台令牌桶（容量 10 / 500ms），全程失败静默降级空态。平台歌曲适配器补 `identifiers.singerIds`（网易 `ar[].id`、QQ `singer[].mid`）供 id 直达；本地歌单多来源歌曲按歌曲来源平台解析面板目标（`encyclopediaPlatformOf`）
- 唯一性标识调研结论见 `docs/platform-api-fields.md` 第 9 节：六平台歌单主键与次级 id 逐项列出来源，ISRC 国内平台均不提供、**Spotify 官方字段提供（`identifiers.isrc`，同步到 Spotify 时可用 `isrc:` 精确搜索）**；跨平台匹配仍以「标题 + 歌手归一化」为代理金标准，次级 id 用于同平台回写定位、版本/翻唱区分与候选排序，不把不同平台主 id 当作全局 id；凭证与 QQ 会话文件保持文件存储，不进 SQLite

### 3.5 桌面体验与设置
- 桌面能力：单实例锁与二次启动聚焦、窗口状态记忆（防抖 500ms 保存、跨显示器校验）、应用菜单（中英随语言重建）、开机启动真实设置、系统通知（仅窗口失焦、四类事件）、崩溃恢复对话框与重启、版本号显示、自动更新
- 自动更新：唯一源为 GitHub Releases（`electron-builder.yml` 的 `publish`），无备用源；状态广播 `checking/available/not-available/downloading/downloaded/error`；开发模式拒绝检查。全平台关闭 `autoDownload/autoInstallOnAppQuit`，`updater.ts` 检查命中后按平台下载安装包（dmg/exe/AppImage）、校验 sha512、打开或定位，由用户手动完成安装；不再有原生自动安装分支
- 快捷键：`main/menu.ts` 统一定义——导航 `CmdOrCtrl+1..5`（快速创建/歌单/同步/账号/设置），`CmdOrCtrl+N` 为隐藏别名；`before-input-event` 处理 `Cmd/Ctrl+,`（设置）与正式包吞掉 `Cmd/Ctrl+R`（含 Shift）/F5；View 菜单 Reload/DevTools 仅开发模式，`webPreferences.devTools: isDev`；不注册 globalShortcut
- 设置页：分区（外观/通用/网络/高级/数据/关于）+ 设置搜索（命中自动展开高级区）+ 主题三态 `light/dark/system`（默认深色；渲染层 `prefers-color-scheme` 联动，主进程同步 `nativeTheme.themeSource`）+ 阈值语义预设（宽松 0.45 / 平衡 0.6 / 严格 0.75）+ 重试/间隔滑块（350ms 防抖回写）+ 高级区默认折叠与「恢复默认」+ 开关失败回滚 + 代理「先测后用」（`main/proxy.ts testProxy` 独立 axios 请求 Cloudflare 204，测试通过且输入未改动才应用，未通过时 Apply 置灰、外层 span 悬浮 Tooltip、Enter 同样拦截）+ 清空歌曲缓存两步确认（`playlistCacheStore.clearAll` 物理删除）
- 调优参数单一事实源 `core/sync/tuning.ts`：`SYNC_TUNING_DEFAULTS`（threshold 0.6 / retries 2 / interval 500ms）、`SYNC_TUNING_RANGE`（0.4~0.9 / 0~5 / 300~3000ms）、`THRESHOLD_PRESETS`（0.45/0.6/0.75）；引擎、主进程、设置页三处同源引用
- i18n：自研轻量类型安全方案（`renderer/src/i18n/translations.ts`，en-US 以 `Record<TranslationKey, string>` 强制键一致）；语言偏好存 SQLite，非法值回退 zh-CN；同步失败/解析失败按稳定 reason 码翻译。首帧用 preload `settings:initial` 同步快照取语言/主题，缺键回退中文文案；避免异步恢复导致 key 或深色闪烁
- 视图切换：已访问视图保持挂载、`display:none` 隐藏，切回不重新挂载、不重复 IPC；歌单页 `visible` prop 在隐藏时暂停轮询；去掉 0.3s 整页入场动画。拉伸窗口原生底色与 CSS 表面色一致，长列表行改为悬浮时测量一次（不再每行常驻 `ResizeObserver`）
- 安全：渲染层 `sandbox: true`、`contextIsolation: true`，通信仅走 preload 白名单；打包环境由 `main/security.ts` 注入 CSP 与 nosniff；`core/logging/redact.ts` 递归脱敏
- 日志：主进程统一落 `userData/logs/`，按天分文件 `app-YYYY-MM-DD.log`；error 级别单独落 `error-YYYY-MM-DD.log`（app 文件排除 error，生产/开发均生效，`FileLogTransport` 的 `levels` 选项过滤，渲染进程日志经 IPC 校验后与主进程同落）。请求失败统一走 `core/logging/httpError.ts` 的 `logHttpError`：开发模式记录完整出入参（请求头/入参 body/出参 body，敏感字段沿用脱敏、正文超 8KB 截断），生产仅 method/url/status/durationMs 精简信息（URL 查询参数中的敏感值掩码，只掩码值）；覆盖六平台适配器与主进程 axios（安装包下载、代理连通性测试）；错误序列化（`logger.extractErrorInfo`）额外记录一层 `error.cause` 根因（name/message），`fetch failed` 类网络错误由此保留 `ECONNREFUSED`/`ETIMEDOUT` 等底层原因

### 3.6 产品介绍页
- `site/` 为零依赖静态站点（HTML / CSS / JS + `assets/` 平台 logo 与真实截图），介绍产品定位、六项能力、三步流程、六平台矩阵、下载与常见问题；产品截图来自 v0.1.1 实际运行界面（`site/assets/screenshots/`，示例歌单为本地演示数据），不使用设计稿；favicon 与页头页脚品牌标记复用 `build/icon.svg` 的应用图标，不另设站点标识；页面下载入口固定指向 `releases/latest`，不随版本改动
- `/.github/workflows/pages.yml` 在 `main` 分支的 `site/**` 或工作流文件变更时上传站点并部署（也可 `workflow_dispatch` 手动触发）；权限仅 `contents: read` + `pages: write` + `id-token: write`；`eslint.config.mjs` 为 `site/**/*.js` 声明浏览器全局，站点脚本仍纳入 lint 门禁
- 发布地址 <https://b1tzer.github.io/playlist-syncwave/>；首次需在仓库 Settings → Pages → Build and deployment 将 Source 设为 GitHub Actions（此设置不在仓库文件内，需人工完成）

---

## 4. 发布前自动化检查（已执行，2026-11-27）

| 检查项 | 结果 |
|---|---|
| `npm run typecheck` | 通过（无错误） |
| `npm run lint` | 通过（无错误） |
| `npm run test` | 66 个测试文件、754 项测试全部通过（另 2 个 live 文件跳过、18 项真实网络验证，`LIVE_VERIFY=1 npx vitest run tests/live` 时运行） |
| `npm run build` | 通过（主进程 / preload / renderer 均产出） |

**代码事实核对**（文档与代码同步基准）：

| 项目 | 当前值 | 证据 |
|---|---|---|
| 应用版本 / 名称 | 0.2.0 / playlist-sync（产品名 SyncWave） | `package.json:2-3` |
| 平台 | 6：netease / qqmusic / kugou / applemusic / spotify / migu | `src/platforms/*/index.ts` |
| SQLite 表 | 13（含 `schema_migrations` 与 `sync_task_items`） | `src/main/*Store.ts`、`migrations.ts` |
| 迁移 | 基线 `version=6` + v7（唯一性字段）+ v8（封面列）+ v9（多来源表）+ v10（唯一归属约束）+ v11（sync_tasks 来源本地歌单 id）+ v12（百科纠偏映射表）+ v13（歌曲缓存 identifiers 列）+ v14（来源关系 role 列）+ v15（sync_task_items 明细行表），启动先于 Store 建表 | `src/main/migrations.ts`、`appDatabase.ts` |
| 缓存 schema | 基线 `PLAYLIST_CACHE_SCHEMA_BASE_VERSION=7` + 平台级覆盖 `PLAYLIST_CACHE_SCHEMA_BY_PLATFORM` | `src/core/cachePolicy.ts` |
| 缓存常量 | 列表 TTL 10min / 歌曲 TTL 30min / 令牌桶 3 个、10s 补 1 | `src/core/cachePolicy.ts:18-37` |
| 同步调优 | 默认 0.6 / 2 / 500ms；预设 0.45 / 0.6 / 0.75 | `src/core/sync/tuning.ts:17-40` |
| 更新源 | GitHub Releases（唯一源） | `electron-builder.yml:26-32`、`src/main/updater.ts:14-15` |
| 测试数 | 783（+26 项 live 真实网络验证，需 `LIVE_VERIFY=1`：百科 9 / Spotify 9 / 咪咕 8） | `npm run test` 输出 |

**构建**：本地未执行 `electron-builder` 打包；tag 推送后由发布工作流在 CI 完成三平台未签名构建、更新元数据生成与 draft release（见第 8 节，尚未执行）。

### Spotify 真实链路验证（v0.3，`tests/live/spotifyLive.test.ts`）

覆盖 §5 的两项 Spotify 验收（登录/刷新、歌单读写与同步 ISRC 匹配），默认跳过、只在真账号上跑：

```bash
node scripts/spotify-login.mjs   # 一次性：浏览器用 Wk 账号授权，refresh token 写入 .env.local
LIVE_VERIFY=1 npx vitest run tests/live/spotifyLive.test.ts
```

- 登录脚本走 OAuth PKCE 公共客户端流程（与应用内登录同款 Client ID / 回调 `http://127.0.0.1:8898/callback`），**不使用、不写入 Client Secret**；只保存 refresh token，`.env.local` 已 gitignore。
- 测试直接用应用内 `SpotifyAdapter`（真实网络），不另写一份 API 客户端；无凭证时 8 项跳过并提示配置方式，不报错。
- token 刷新不等待 1 小时：用过期凭证触发 `refresh_token` 换取，断言拿到新 token 且请求成功。
- 临时歌单 `SyncWave-Live-Test-<时间戳>` 用完即删，afterAll 兜底清理，不污染账号。
- 日志脱敏：测试内挂与主进程同款 `FileLogTransport`，断言当日日志不含明文 access/refresh token。
- 仍需人工：首次 OAuth 浏览器登录，以及界面视觉检查（登录后账号卡片、歌单列表与同步流程的界面表现）。

### 咪咕真实链路验证（v0.3，`tests/live/miguLive.test.ts`）

覆盖 §5 的两项咪咕验收（短信登录/pacmtoken 轮换、歌单读写），默认跳过、只在真账号上跑：

```bash
node scripts/migu-login.mjs   # 一次性：手机号 + 短信验证码，pacmtoken 写入 .env.local
LIVE_VERIFY=1 npx vitest run tests/live/miguLive.test.ts
```

- 登录脚本直接调 passport 接口（与适配器同款参数：RSA 加密表单、`sourceID=220029`、`securityCode=7619`），只保存 pacmtoken，`.env.local` 已 gitignore；全程不打印手机号、验证码、token。
- 测试直接用应用内 `MiguAdapter`（真实网络）；无凭证时跳过并提示配置方式，不报错。
- 临时歌单 `SyncWave-Migu-Live-Test-<时间戳>` 用完即删，afterAll 兜底清理，不污染账号。
- 日志脱敏：测试内挂与主进程同款 `FileLogTransport`，断言当日日志不含明文 pacmtoken。
- 2026-12-10 真机账号实测：8/8 通过。
- 仍需人工：首次短信登录（手机号 + 验证码），以及界面视觉检查（登录后账号卡片、歌单列表与同步流程的界面表现）。

---

## 5. 发布前人工验收清单

> 已于 2026-11-25 由用户确认 v0.1.0/v0.1.1 验收全部完成（真实平台账号与安装包环境）；2026-11-26 补充 v0.1.2 更新安装改动（下载后手动安装）的全平台手动安装实测。自动化检查已覆盖的部分不再重复。

**账号登录**
- [x] 网易云扫码登录 → 拉取歌单列表与歌曲
- [x] QQ音乐三通道扫码登录（App / 微信 / 手机 QQ）→ 拉取歌单列表与歌曲
- [x] 酷狗扫码登录与保活；删除 `kugou-device.json` 后登录失效行为符合预期
- [x] Apple Music 网页登录：cookie 到手立即显示临时登录态，后台补全昵称/邮箱后自动刷新；无效登录回退未连接；日志无邮箱与 token
- [x] 渲染层刷新后各平台登录态逐平台快速点亮，失败平台 3s 重试
- [ ] v0.3 新增：Spotify OAuth 网页授权登录（授权窗口 → 拦截回调 → token 换取 → 账号显示昵称/邮箱），access token 过期自动刷新，凭证经保活续期（2026-12-10 用户决定暂缓：待真实使用中发现问题再处理）
- [x] v0.3 新增：咪咕手机号 + 短信验证码登录（验证码发送、错误提示、登录后账号卡片显示）；pacmtoken 轮换自动续期（2026-12-10 真机账号实测通过，`tests/live/miguLive.test.ts` 8/8）
- [ ] v0.3 新增：Spotify 拉取歌单列表与歌曲、搜索、建单/加歌/删歌/重命名/删除歌单（含 ISRC 标识入库）；同步到 Spotify 的歌曲匹配与写入（同上，暂缓）
- [x] v0.3 新增：咪咕拉取歌单列表与歌曲、搜索、建单/加歌/删歌/重命名/删除歌单（2026-12-10 真机账号实测通过，`tests/live/miguLive.test.ts` 8/8；§3.3「待实测」标注已勾销）

**文本创建与解析**
- [x] 混排两种顺序、分享文本、m3u/csv/lrc/json 粘贴均能自动识别并解析正确
- [x] TAG 编辑：多行粘贴、回车/退格、点标签编辑、Esc 取消、删除；忽略行可见可恢复
- [x] 重复歌曲灰调标记与创建去重；歌单名留空时「日期 + 风格」自动命名
- [x] 含 Live/Remix 版本差异与翻唱文本的候选确认与同版本优先

**同步与任务中心**
- [x] 真平台端到端同步：搜索匹配 → 建单 → 加歌；同名不同作者进入选择面板并确认写入
- [x] 大歌单并发同步不触发 405 风控；限流冷却后自动恢复
- [x] 运行中任务「停止 / 跳过当前歌曲」生效；重启后明细与 stopped 状态保持
- [x] 同步中心状态多选筛选、空态与重置、来源 → 目标平台 logo 展示
- [x] 匹配率抽样 ≥ 90%（PRD 验收项）
- [x] 1000 首歌曲同步无崩溃且有完整日志（PRD 验收项）

**歌单与列表**
- [x] 平台歌单与本地歌单的重命名、删除（两步确认）、增删歌曲
- [x] 添加歌曲搜索分页（提前 200px 预取）、三态按钮、失焦收起；歌单卡片歌曲数即时同步
- [x] 酷狗/网易云仅显示自有歌单；固定表头列宽对齐、缺失列同步隐藏
- [x] 拖拽框选、多选右键「同步到」、右键菜单键盘导航 / 边缘翻转 / 滚动关闭 / 浅色主题阴影
- [x] 文件导入（m3u/csv/txt/lrc/json）与导出（m3u/csv）
- [x] v0.2 新增：六平台歌单右键「保存到本地歌单」均成功，首次保存歌曲顺序/数量与平台一致，本地歌单面板自动刷新（重复保存走增量规则：旧顺序保留、上游已删歌曲不移除）
- [x] v0.2 新增：导出后本地歌单保留来源平台 id 与次级唯一标识（网易云 albumId/原曲 id、QQ mid、酷狗 fileid/mixsongid/album_id、Apple librarySongId、Spotify isrc），日志无原始凭证
- [x] v0.2 新增：导入的本地歌单显示平台封面；手工歌单首次添加带封面歌曲后显示派生封面；封面不可达时回退占位图标
- [x] v0.2 新增：同一平台歌单多次保存到本地不会重复建单，第二次仅提示新增/更新数量且歌曲不重复（内容不变的二次保存更新计 0）；合并到已有歌单后本地列表显示两个平台 logo
- [x] v0.2 新增：本地歌单右键菜单的重命名、同步到、导出 m3u/csv、删除均作用于右键目标歌单（非当前选中项），无歌曲时同步/导出禁用
- [x] v0.2 新增：平台歌单与本地歌单的歌曲列表均可用鼠标点选/Shift 连选/拖拽多选/全选并一次批量删除，Apple Music 无删除端点时批量按钮置灰并提示原因；删除后剩余歌曲序号与歌单歌曲数正确（列头未选中时也有全选入口）

> 注（2026-12-10）：以上 6 项按代码审计 + 自动化测试勾选，未经真机人工验收；网易云大歌单截断、QQ 5000 首上限等仍需真机验证。

**设置与缓存**
- [x] 主题三态（浅色 / 深色 / 跟随系统）随系统切换，重启后保持；原生菜单与界面一致
- [x] 设置搜索命中展开高级区；阈值预设与滑块防抖回写；开关失败回滚
- [x] 代理「先测后用」：未测通过时 Apply 禁用 + 悬浮 Tooltip、Enter 拦截、测试通过后应用
- [x] 清空歌曲缓存两步确认后列表重新拉取；缓存 TTL 与令牌桶冷却行为符合预期
- [x] 异常统一右上角 toast，不暴露状态码/堆栈等代码性报错；慢加载提示与超时提示正确

**桌面与打包**
- [x] 快捷键 `Cmd/Ctrl+1..5`、`Cmd/Ctrl+N`、`Cmd/Ctrl+,`；开发包刷新与 DevTools 可用，正式包不可用
- [x] 单实例、窗口状态记忆、开机启动、系统通知、崩溃恢复、自动更新（GitHub Releases）
- [x] v0.1.2 更新安装全平台实测（2026-11-26）：检查到新版本后按平台下载 dmg/exe/AppImage、sha512 校验、存入「下载」并打开或定位，「重新打开安装包」按钮与通知文案正确
- [x] macOS dmg/zip 与 Windows nsis 安装包产出、安装与首次启动
- [x] 未签名安装包在 macOS（右键打开）与 Windows（仍要运行）的放行路径可完成安装与首次启动

---

## 6. 决策记录（ADR，当前状态）

| 编号 | 决策 | 当前状态 |
|---|---|---|
| ADR-001 | 桌面壳选 Electron 而非 Tauri v2 | 已采用；core 层保持平台无关 |
| ADR-002 | core 层纯 TS、不依赖 Electron | 已采用 |
| ADR-003 | 凭证用 Electron `safeStorage` 加密落盘 | 已采用（keytar 未引入） |
| ADR-004 | 先做文本解析，再接平台同步 | 已完成 |
| ADR-005 | 字段顺序不使用本地词典，由平台搜索验证裁决 | 已采用；强结构信号 + 投票仅决定预览默认顺序 |
| ADR-006 | 发布前迁移压缩为单一基线 `version=6` | 已采用；正式发布后仅追加（现有 v7~v13，后续 ≥14），每条迁移须幂等且对全新库安全 |
| ADR-007 | 缓存手动刷新限流用令牌桶替代固定间隔 | 已采用（3 个令牌 / 10s 补充） |
| ADR-008 | 自动更新只用 GitHub Releases，不设备用源 | 已采用（Gitee 单文件 100MB 配额无法托管安装包） |
| ADR-009 | 发布由 `v*` tag 触发，先产出 draft release 人工复核再转正式 | 已采用；回滚必须发更高版本 |
| ADR-010 | 不购买代码签名/公证证书，发布未签名包，用户按平台指引放行 | 已决定；工作流不校验也不提示签名凭据 |

---

## 7. 风险与边界

| 风险 | 缓解 |
|---|---|
| 平台 API 变更 / 风控 | 适配器接口解耦；全局限速 + 限流冷却 + 指数退避；文件导入作为降级通道 |
| native 模块 rebuild 失败 | 安装后 `npx electron-builder install-app-deps`；npm 11 需先 `npm install-scripts approve <pkg>` |
| AI 生成代码引入安全漏洞 | ESLint + typecheck 作为提交门禁；凭证/输入校验集中处理并人工审查 |
| 文档与代码腐烂 | `CLAUDE.md` 文档同步清单逐项核对；易腐化数字（平台数/表数/常量/测试数/工具链版本）改完即核对 |
| 测试自证 | 验收用例由人（或独立测试 agent）先写，实现 agent 不得修改测试文件 |
| 未签名包安装门槛 | macOS 右键打开、Windows「仍要运行」；在 `README.md` 与发布说明中给出指引，不购买签名/公证证书 |
| 坏版本无法降级 | 只发 draft 供人工复核后再转正式；回滚必须发更高版本（electron-updater 不降级） |

---

## 8. 发布流程（当前）

- **触发**：`git tag v<version>` 推送后触发 `.github/workflows/release.yml`；`workflow_dispatch` 仅做构建预演（不发布）
- **校验**：tag 必须与 `package.json` 的 `version` 一致；不校验签名凭据（本项目不购买签名/公证证书，构建不提示）
- **构建**：mac（dmg/zip）、win（nsis）、linux（AppImage）三平台独立 job，均执行 lint/typecheck/test/build 后 `electron-builder --<target> --publish never`（`CSC_IDENTITY_AUTO_DISCOVERY: 'false'`），上传安装包与 `latest*.yml` 到 Artifacts
- **draft release**：汇总 Artifacts、校验 `latest.yml`/`latest-mac.yml`/`latest-linux.yml` 三份更新元数据齐全，创建 GitHub draft release；release notes 从 `CHANGELOG.md` 对应版本章节自动提取（前缀未签名安装提示；不用 `--generate-notes`，本项目直推 main 无 PR 元数据会生成空文本）；人工复核安装包与元数据后转正式
- **更新源**：仅 GitHub Releases（`electron-builder.yml` 的 `publish`），未配置备用源（Gitee 单文件 100MB 配额无法托管安装包）；客户端按 `v<version>/<asset>` 固定地址下载对应平台安装包，不调用 GitHub API `/releases/latest`（未认证限流 60 次/小时）
- **用户安装**：未签名包在 macOS 需右键打开，在 Windows 需选择「仍要运行」（见 `README.md`「发布流程」）
- **版本记录**：`CHANGELOG.md` 随版本更新；回滚只发更高版本，不重发同版本
- **工具链边界**：当前 electron-builder 26.18.0 不强制更新清单签名；升级到 27 时发布构建需 `electron-builder create-update-key` 生成的 Ed25519 key（`ELECTRON_BUILDER_UPDATE_SIGN_KEY`），不在发布窗口升级

---

## 9. 下一版本待办（Backlog）

> 已记录待优化的用户反馈与前端架构评审问题（2026-11-28 评审，下版本更新前处理），尚未动手。修复时同步核对「文档同步清单」。

1. ✅ **应用图标外围白底**（已解决 2026-11-29）：`scripts/generate-icns.sh` 主渲染路径改为 Chrome/Edge headless（`--default-background-color=00000000`，Blink 完整支持 SVG `<filter>` 且保留透明通道），`qlmanage` 降为带警告的末位后备；已重新导出 `build/icon.png`（hasAlpha: yes）、`build/icon.icns` 与 `build/icons/` 十规格 PNG。Dock 白环效果待真机安装复核。
2. ✅ **账号页红绿灯语义**（已解决 2026-11-29）：主进程新增 `platform:has-credential` IPC（只查凭证有无、不校验有效性），`LoginSection` 渲染三态——绿（已授权）/ 红（曾登录但凭证失效）/ 灰（从未登录或查询中），新文案 `login.expiredStatus`（中英）。
3. **调研：平台自带「文本导入 / 外部歌单导入」接口**（2026-11-28 已调研；网易云 `local` 元数据导入已于 2026-12-10 实施，酷狗/QQ 见后文）：
   - **网易云 ✅ 本地库已内置，最有复用价值**：`NeteaseCloudMusicApi@4.34.1` 自带 `playlist_import_name_task_create`（`/api/playlist/import/name/task/create`）与 `playlist_import_task_status`（`/api/playlist/import/task/status/v2`），即官方「导入外部歌单」接口。三种模式：`local` 元数据导入（`[{name, artist, album}]` → 服务端 `{songName, artistName, albumName}` 匹配）、`text` 原始文本导入（`rpc://playlist/import?text=`）、`link` 跨平台歌单链接导入；另有 `importStarPlaylist`。异步任务模型：建任务 → 轮询状态。可让平台服务端做匹配建单，绕过本地逐首搜索的 405 风控。**已实施（2026-12-10）**：适配器 `NeteaseAdapter.importPlaylistFromMetadata`（建任务 → 2s 轮询、120s 超时 → 回读歌单对账，响应结构防御性解析）；`SyncTarget.serverImport` + `syncWithOptionalServerImport` 编排（失败回落本地搜索匹配，报告带 `serverImport` 标记）；TextCreator 文本建单默认先走服务端导入（2026-12-10 去掉开关：原「服务端导入」开关默认关闭、偏好持久化已移除，改为目标支持时一律先走服务端，失败自动回落，用户无感知；回落原因与成功/去重/删错配/补齐状态仍在报告区提示），回落时界面提示 + 日志记录；单测 21 项（适配器 8 / 核心 13）。**真机验证（2026-12-10，用户真号，8 首歌）**：建任务约 1 秒完成，状态响应为 `data.tasks[0]`（`status:"COMPLETE"`、`playlistId`、`succCount`、`taskProcess`）；歌单原子建成（首次查到时 8 首已全在，非先建空单再慢慢加歌）；服务端 local 模式忽略传入的歌单名、默认命名为“{昵称}的本地音乐歌单”，故成功后需改名；轮询约三分之一请求瞬时失败（socket hang up / 502），须容忍连续失败。上述结论已落实为修复：解析 `data.tasks` 数组与 `COMPLETE` 状态词、成功后改名（失败只记 warn）、单次查询失败容忍（连续 5 次才抛错）、轮询进度（已等待时间 + 上游 `taskProcess` 文本）接进任务进度显示；单测补 8 项（适配器 5 / 核心 2 / 渲染 1）；随后重复对账又补 3 项（对账 2 / 执行 1），错配清理补 4 项（对账 leftover 1 / 执行 3），改名重试与 IMPORTING 终态各补 1 项，本地搜索补齐补 5 项（执行），歌单名截断补 1 项（适配器），总数 797 项。**长单验证（2026-12-10，用户真号，45 首：32 首可匹配 + 6 首重复 + 7 首不存在/错歌手）**：建任务后首次轮询见 `IMPORTING`（`taskProcess: "1个歌单正在导入中：0/1"`，`succCount: 0`，`playlistId: 0`）、约 3–8 秒后 `COMPLETE`，`succCount: 38`，歌单 `trackCount: 38`；`0/1` 是歌单级进度（0/1 个歌单），逐首进度服务端不给，`succCount` 在终态才跳变。重复输入服务端去重（同首歌只写一次，不计入 `succCount`）；不存在的歌服务端不返回“未找到”，而是模糊匹配到近似歌曲（6 首错配进歌单，如不存在的歌名 → 邓紫棋《不存在的存在》），仅 1 首真正失败；服务端只给成功数，不给逐首失败清单。未导入的歌靠对账记录：回读歌单后逐首比对，缺失的进报告 `failed`、界面逐首列出；重复条目此前被误记为 `no-match`，现改为 `skipped`（报告 `skippedDuplicate`，界面提示“其中 N 首重复，已去重”），不进失败清单；回读重试放宽到 5 次（实测突发抖动可持续约 25 秒）。**错配自动清理（2026-12-10，用户选定）**：对账后歌单里未被任何输入命中的歌曲（服务端模糊错配塞进来的）自动删掉（`SyncTarget.removeSongs`，网易云经 `playlist_tracks` del 实现，流水线已接线），报告记 `serverImportRemovedMismatch`、界面提示“已删掉 N 首服务端错配的歌曲”，删除失败只记 warn、不影响任务（报告 `serverImportRemoveFailed`、界面提示手动检查）。**真机实测又挖出一个解析 bug**：长单首次轮询常返回 `IMPORTING`（`playlistId: 0` 占位、`succCount: 0`），旧解析器因“出现歌单 id 即成功”的兜底把 0 当成真 id，第一轮就判成功，随后改名/回读都撞上 404（`歌单不存在`）；已修复：`extractImportPlaylistId` 忽略 0/空串占位，`IMPORTING` 等进行中状态一律继续轮询；改名本身也加了 3 次重试（幂等）。**真机全链路验证通过（2026-12-10，用户真号，45 首长单走 `runServerImport`）**：导入 32 首、7 首未匹配、6 首重复去重、6 首错配自动删掉，改名成功，最终歌单恰好 32 首期望歌曲（无错配、无重复），临时歌单已删。另注：服务端 `succCount` 偶有不准（一次 8 首导入曾报 38），只作参考口径，对账以歌单实际内容为准，`count-mismatch` 告警即为此设。**本地搜索补齐（2026-12-10，用户提议并验证可行）**：服务端导入后未匹配的歌再走一次本地搜索匹配（只补失败的那几首，不是整单重搜——既绕过了 405 风控的大头，又能捞回服务端漏掉的真歌；编造的歌本地也找不到，仍留在失败清单；歧义候选不自动选；已在歌单里的匹配结果不再重复写入，记 skipped；补齐写入失败则恢复成失败，不影响已建成歌单；补齐阶段用户停止以上报服务端导入已完成的部分为准）。报告记 `serverImportSupplemented`、界面提示“另有 N 首经本地搜索补齐”。单测 5 项（补回/搜不到/已在歌单/写入失败/停止）。**真机验证（2026-12-10，用户真号，48 首：45 首旧单 + 2 首无歌手真歌 + 1 首错专辑真歌）**：服务端直接匹配了全部 35 首真歌（含无歌手与错专辑——服务端忽略专辑、按歌名可匹配无歌手输入），补齐本次为 0（无真歌可补，编造的 7 首本地也找不到，删掉的 6 首错配未被重新加回）；最终歌单恰好 35 首期望歌曲，临时歌单已删。**歌单名长度上限（2026-12-10，实测发现）**：网易云建单/改名都限 40 字数（ASCII 计 1、全角/CJK 计 2；40 字 ASCII 与 20 字中文可过，41 字 ASCII 与 21 字中文返回 400“标题字数异常”），超限时适配器建单/改名前先截到 40 字数，宁可名字稍短也不让整单失败；单测 1 项。
   - **酷狗 ✅ 本地库已内置（链接/截图）**：`kugoumusicapi` 自带 `import_playlist.js`：`add_task`（`task_type=0` 传 `url` 链接导入；`task_type≠0` 传 `listid`）、`submit_img`（`img_base64` 截图导入）、`query_task_status` / `query_task`（`show_missed` 含未匹配歌曲，`/pubsongs/v1/query_task`）。走 android 加密网关 `gateway.kugou.com/assetservice/import/v1/*`。无纯文本/元数据导入模式。**已实施（2026-12-10）**：平台歌单 → 酷狗同步加速——源歌单是网易云/QQ 且有分享链接时，`KugouAdapter.importPlaylistFromLink`（建任务 → 2s 轮询、120s 超时、连续 5 次查询失败才抛错 → `query_task` 分页读回歌曲与未匹配清单 → 歌单名不一致时改名，3 次重试 best-effort）走服务端链接导入，失败自动回落本地逐首搜索；对账/删错配/本地补齐复用网易云服务端导入链路；仅 music.163.com / y.qq.com（含 m.y.qq.com）歌单链接放行，其余抛错回落；`source` 参数沿用库默认值 3。**未经真机验证**：add_task 的任务 id 字段名、status 响应字段路径、query_task 的歌曲/未匹配/歌单名字段均为按库文档推断，解析全部防御性进行（只认明确终态信号：数值状态 3=成功、>=10=失败；0/空串歌单 id 不算成功；解析不到数字只返回 playlistId、不编造数量），需用户在 App 里用网易云歌单同步到酷狗实测。单测 10 项（成功全流程/QQ 链接/直接返回歌单 id/状态失败/轮询超时/非法 URL/建任务无 taskId/读回结构异常/改名失败/URL 准入），总数 807 项。
   - **QQ ⚠️ 官方有功能、无现成封装**：官方网页导入页 `y.qq.com/y/static/mymusic/songlist_import.html` 支持粘贴文本匹配（虾米/网易云格式）与上传 `.kgl`/`.kwl` 列表文件，客户端另有链接导入；但 `qq-music-api` 社区库未封装该通道，需自行抓包 `u.y.qq.com` RPC（加密参数与反爬成本高）。
   - **Apple Music ❌ 无平台侧接口可借**：官方 MusicKit 无「粘贴文本/链接建单」端点；第三方迁移工具（TuneMyMusic/Soundiiz 等）全部走「搜索 + 建单」实现——即本项目现有链路，无额外接口可复用。
   - **落地建议（已定）**：网易云 `local` 元数据导入已实施（见上）；酷狗链接导入已实施于平台歌单 → 酷狗同步加速（见上）；`link` 模式可用于跨平台歌单链接直达、文本导入里粘贴的分享链接与本地歌单 → 酷狗（有来源链接时），列为后续项；QQ 需抓包暂缓；Apple 维持现状。注意上游随时可能关通道，现有搜索匹配链路保留作兜底。
4. **调研：高价值新平台接入评估**（2026-11-28 已调研并**实施：Spotify + 咪咕已接入**，接入细节见 §3.3；汽水/酷我/千千等结论如下，未实施）：
   - **Spotify（高价值，接入路径已明确）**：
     - **登录**：OAuth 2.0 Authorization Code + PKCE（官方桌面应用推荐流，无需 client secret、发 refresh token、用户授权一次长期有效）；scope 用 `playlist-modify-public/playlist-modify-private/playlist-read-private/user-library-read` 等。重定向走回环 `http://localhost:<port>/callback` 或自定义 scheme（必须在 dashboard 注册），可复用本项目 Apple Music 网页登录的隐藏窗口经验（Spotify 是标准 OAuth，比 Apple 抓 cookie 更规范）。
     - **写接口（官方端点已确认）**：`POST /me/playlists`（Create Playlist，每用户上限 11000 歌单）、`POST /playlists/{id}/tracks`（Add Items，新版端点，旧的 add-tracks-to-playlist 已废弃）、`DELETE /playlists/{id}/tracks`（删歌）、`GET /me/playlists`、`GET /search`（2026-02 起单次返回减少，需分页）。
     - **匹配金标准**：Track 对象带 ISRC/EAN/UPC，搜索支持 `isrc:xxx` 精确查询——ISRC 是其他三平台都不提供的真金标准，同步到 Spotify 的匹配准确率会显著更高。
     - **注意**：直接 REST 调用即可，无需第三方库；2026-02 起免费应用 Dev Mode 下仅 app owner 可用，对外发布需在 dashboard 提交 Quota Extension（配额审批）；国内用户需代理。
   - **咪咕音乐（高价值，接入路径已明确，写接口待实测）**：
     - **登录**：`migu-api-enhanced` 提供「手机号登录、短信登录、一键登录、帐密登录」（`@migu-api-enhanced/login` 的 `loginNP` 等），**无扫码**——桌面端需新增「手机号 + 短信验证码」登录表单形态（本项目目前只有扫码与网页登录两种）。
     - **读接口**：搜索（歌曲/歌单/歌手/专辑/歌词）、歌单信息、歌单歌曲、歌单广场、推荐齐全；库为 `migu-api-enhanced`（NPM 包 + TS 类型 + `createClient` 工厂，较新维护）。
     - **写接口**：能力清单含「用户 - 自建歌单管理」与「歌单 - **匹配外部歌单**」（类似网易云的平台侧导入接口，可作本地解析链路的服务端替代）——接口明细未公开，建单/加歌端点的参数与登录态保活需实测验证后才可接。
   - **汽水音乐（字节跳动，已列入接入规划；接入路径调研 2026-11-28，结论如下）**：
     - **核心障碍：字节系签名**。PC 接口（`/luna/pc/track_v2` 等）服务端校验 `X-Helios`/`X-Medusa` 签名头，由官方客户端内置原生安全 SDK（`bdms.node` + `metasecml.dll`，N-API 专有二进制）生成，纯 JS 无法复刻；不带签名返回 200 + 空 body。逆向「六神」算法不可行（环境检测拦截模拟器/Frida、算法随客户端版本频繁更新）。**唯一可行签名路径是复用官方汽水桌面客户端自带的 `bdms.node`**（music-lib / mygo-music-qishui / Mineraudio 均走此路）：检测用户安装官方客户端 → 从 `resources/app.asar.unpacked` 加载 bdms.node 调 `generateHttpSignatureHeaders(url, headerLines)`（需 aid=386088、app_name=luna_pc、device_platform、version_code 等参数）。代价：用户需安装官方客户端、专有二进制不可随应用分发、参数随版本漂移需维护。
     - **登录（扫码）**：`qishui-api` 提供 `/auth/qrcode` → 需**抖音 App** 扫码确认（汽水 App 扫码可能不完成确认）→ `/auth/qrcode/status` 轮询拿 `auth.sessionid`；但 `go-music-dl` 反馈新版扫码「暂未调通」需手动 Cookie，`mygo-music-qishui` 改用「独立 Electron 会话 + 官方安全 SDK」辅助窗口扫码，各实现均不稳定。登录态凭证为 sessionid/Cookie。
     - **读接口**：可用性较好——公开歌单链接解析（含短链）、歌单详情、发现页推荐、搜索均已有验证；配置 Cookie/sessionid 后可读「我的歌单/收藏/喜欢」。
     - **写接口（建单/加歌）：社区无人验证过**（qishui-api 能力清单无创建歌单/添加歌曲端点）——这是「同步到汽水」的最大未知。
     - **建议接入形态（待定）**：先做「读」侧——汽水作为来源平台（公开歌单链接解析导入 + 可选 Cookie 读我的歌单），零登录零签名成本；「写」侧（建单/批量加歌）需先实测签名 + 写接口后再决策，签名依赖官方客户端安装，体验与分发均有风险。
   - **酷我音乐（中低价值，暂不接）**：TME 系与 QQ 音乐曲库高度重叠，社区库偏老（`kuwoMusicApi` 250 star 但 Node 8 时代），且无扫码登录、个人歌单接口弱；相对已接入的 QQ 音乐增量价值低。
   - **其余低价值**：千千音乐（百度系，衰落、无个人歌单接口）、YouTube Music（无官方 API，`ytmusicapi` 已收到 Google 警告，封号风险）、Deezer（官方 API 完善但中国区不可用、用户群在欧洲）。
   - **结论**：接入优先级 Spotify > 咪咕 > 汽水（先「读」侧）> 酷我不建议 > 千千/YouTube Music/Deezer 不建议。Spotify 走 OAuth 网页登录复用 Apple 模式，咪咕需新增手机号验证码登录形态，汽水先做公开歌单链接解析导入（零登录零签名），写侧待实测。
5. **架构健康重构清单（2026-11-30 评审，11/12 已解决，第 12 项为已知限制记录备查）**：评审发现 12 类设计问题，方案与实施状态如下：

   1. ✅ **schema 双轨漂移无检测**（已解决 2026-11-30）：新增 `tests/main/schemaDrift.test.ts`——「全新库路径」（Store DDL）与「最老内测库路径」（完整迁移链 + Store DDL）及「中途版本续跑路径」三路最终 schema 必须完全一致；漂移即测试失败。
   2. ✅ **`mappings:confirm` 死代码**（已解决 2026-11-30）：删除该 handler（同步确认路径的映射写缓存在 `confirm-sync` 内自动执行，不经该 IPC）。
   3. ✅ **`pendingResumeSnapshot` 隐式时序**（已解决 2026-11-30）：快照内聚为 `AppDatabase` 实例方法 `takePendingResumeTasks()`（一次性消费），时序约束从模块级隐式变为取实例显式。
   4. ✅ **`main/index.ts` 1710 行上帝文件**（已解决 2026-11-30）：按域拆分为 `main/ipc/` 六个模块（`appIpc`/`platformIpc`/`syncIpc`/`dataIpc`/`settingsIpc`/`encyclopediaIpc`），共享服务单例抽到 `main/services.ts`，窗口主题抽到 `main/windowTheme.ts`、跨窗口广播抽到 `main/broadcast.ts`；`index.ts` 缩为约 220 行组装文件，行为零变化（typecheck/lint/test/build 全绿）。
   5. ✅ **`useSyncRunner` 编排寄生 React hook**（已解决 2026-11-30）：编排抽 `core/sync/syncRunner.ts` 纯函数（`buildBaseTask`/`finalizeTaskOnReport` 四分支收敛/`finalizeTaskOnError` 异常收敛/`createConcurrencyGate` 并发在途计数），hook 变 IPC 接线薄壳；新增 `tests/core/syncRunner.test.ts` 9 项。
   6. ✅ **同步明细 JSON blob 全量重写**（已解决 2026-11-30）：v15 迁移建 `sync_task_items` 明细行表并回填存量 detail JSON；Store 三写路径分离——逐首高频 `upsertTaskItem` 单行 upsert、标量节流 `updateTaskFields` 不动行表、终态/恢复写回 `upsertTask` 全量替换主行+行表；读侧行表有行即权威、无行回退 detail JSON。IPC 协议 `SyncTaskRecord.detail` 不变，渲染层零改动。新增 `tests/main/syncTaskItems.test.ts` 6 项。
   7. ✅ **缓存 schema 版本全局单值**（已解决 2026-11-30）：`PLAYLIST_CACHE_SCHEMA_BASE_VERSION=7` + 平台级覆盖 `PLAYLIST_CACHE_SCHEMA_BY_PLATFORM`，service 经 `playlistCacheSchemaVersion(platform)` 取版本；单平台映射变化只该平台缓存重验。新增 `tests/core/cachePolicy.test.ts` 2 项。
   8. ✅ **`PlaylistSection.tsx` 1397 行**（已解决 2026-11-30）：数据加载层抽 `hooks/usePlaylistData.ts`（分页拉取/缓存兜底/后台刷新订阅/可见性刷新/行级高亮/管理操作就地修补），跨平台同步编排抽 `hooks/usePlaylistSync.ts`（多选各建各单 + 本地快照登记 + 空单跳过计数）；组件保留交互与渲染，**1397 → 970 行**（剩余主要为 JSX 与右键菜单交互）。
   9. ✅ **QQ 音乐进程内 Koa HTTP 服务（根基性，已解决 2026-11-30）**：Koa+MQTT 服务移入 Electron `utilityProcess` 子进程——`main/qqApiWorker.ts`（子进程入口：找端口/会话密钥/require 库/消息协议转发）经 electron-vite `?modulePath` 导入构建（产物 `out/main/chunks/qqApiWorker-*.js`，随 `out/**` 进 asar），主进程 `main/qqApiProcess.ts`（`startQqApiHost`）fork 并封装为 `HttpHandler`，经 `AdapterContext.forkRequestHost` 注入 qqmusic 适配器（平台代码仍不依赖 electron，测试注入通道保留）。消除：主进程 `process.env` 污染、进程内 HTTP 服务、崩溃面扩散（worker 崩了只挂子进程，in-flight 快速失败）。**验证**：`scripts/qq-worker-smoke.cjs` 冒烟（fork → ready → 真实匿名接口返回 200+unikey，exit 0）；打包形态实测（`electron-builder --dir` 产物运行：asar 内 fork 成功 + 正式凭证 `login.status` 真实请求完成）；修复过一处 ready Promise 懒创建竞态（ready 事件先到被吞 → 请求永久挂起，打包实测暴露）。剩余人工项：打包安装包内的扫码登录/写接口真机复核。
   10. ✅ **酷狗 github commit 直连依赖**（已解决 2026-11-30）：`npm pack` 固定 commit 产物为 `vendor/kugoumusicapi-1.6.3.tgz`（345KB，含 LICENSE）入库，`package.json` 依赖改 `file:vendor/...tgz`；可审计、断供不坏，适配器代码零改动。**升级方式**：新 commit 后重新 `npm pack ./node_modules/kugoumusicapi --pack-destination vendor` 并替换 tgz 与 package.json 引用。
   11. ✅ **错误兜底四层重复**（已解决 2026-11-30）：过滤逻辑收敛为 `core/ipcError.ts` 的 `userFacingErrorMessage` 单一实现——删除渲染层 `utils/ipcError.ts` 重复实现，5 处调用点（useSyncRunner/TaskRow/TaskCenter/ConfirmSyncDialog/sync helpers）与主进程 `failedDetailLines` 全部改走 core；历史数据兜底过滤（TaskRow 展示处）继续沿用同一函数。源头友好化：网易云/QQ/酷狗限流错误 message 直接产出可读文案（「XX音乐：操作太频繁，请稍后重试」，与 Apple/Spotify/咪咕既有模式对齐），技术细节由日志记录。四层兜底 → 一处实现 + 多处调用。
   12. **Apple Music 网页登录 DOM 抓取**：`webLoginService` 抓账号菜单 DOM/账户页 iframe 邮箱，Apple 改版即坏。无官方接口，属已知限制：保持现状 + 抓取失败照常登录的降级路径已覆盖；记录备查不实施。

6. **前端架构评审问题（2026-11-28 评审，2026-11-29 全部处理）**：
   - ✅ **zustand 声明未用，共享状态零方案**：新建 `renderer/src/stores/toastStore.ts`（通知栈，模块级函数签名保留）与 `appStore.ts`（view/平台/账号/任务表/搜索/待确认会话 + init/三写入口/确认会话 actions）；App.tsx 缩为 ~120 行布局薄壳，10 个组件改 store 订阅、props 下传清零；`useSyncRunner` 删回调直调 store；复杂流程 handler 下沉组件（ConfirmSyncDialog/SyncHistory）；数组型 selector 配 `useShallow`。测试：新增 toastStore 9 项 / appStore 15 项 / useSyncRunner 5 项 + mock/resetStores 基建，存量断言原样通过。设计文档 `docs/frontend-store-refactor.md`。
   - ✅ **TaskCenter 依赖兄弟 effect 挂载顺序**：ToastHost 改 store 订阅（`useToastStore`），TaskCenter 经 store 派发，与挂载顺序无关，顺序契约注释已删除。
   - ✅ **视图 keep-alive 用 display:none 常驻挂载**：新建 `components/KeepAlive.tsx`——已访问视图保持挂载、隐藏时 display:none，「隐藏即暂停」语义经 context 下发（`useKeepAliveActive()`）；`PlaylistSection` 的 `visible` prop 删除，改为从 context 读取；appStore 的 `visitedViews` 状态随之删除（visited 内聚在组件）。
   - ✅ **任务状态双写与闭包快照覆盖**：进度事件改为 `appStore.patchTask` 字段级合并；写入收敛为单一源三入口——`upsertTask` / `applyBroadcastTask`（终态防回滚、不落库）/ `patchTask`；`TERMINAL_STATUSES` 唯一存在于 appStore。回归用例：「进度事件不覆盖主进程改名」。
   - ✅ **任务 ID 用 `task-${Date.now()}`**：改为 `task-${crypto.randomUUID()}`。
   - ✅ **preload 位置参数拆装**：`syncPlaylist` 改为单个请求对象透传（9 个位置参数 → `{ taskId, queries, playlistName, ... }`），调用点 `undefined` 占位消除。
   - ✅ **图标/字体依赖 Google Fonts CDN**：Geist（5 分段）与 Material Symbols Outlined（variable）woff2 下载至 `renderer/src/assets/fonts/`，`fonts.css` 本地 @font-face，`index.html` 删除 CDN link；CSP 同步收紧（`style-src`/`font-src` 仅 `'self'`）。
   - ✅ **全局隐藏滚动条**：改为 6px 主题色细滚动条（thumb 用 `--sw-outline-variant`，hover 加深，track 透明），长列表恢复可滚动视觉反馈。
   - ✅ **accounts 三态语义缺失（加载竞态）**：`selectConfiguredPlatforms` 改 `!= null` 排除未查询（undefined）与未连接（null）；Sidebar/LoginSection 在线计数同步 `!= null`；三态语义（undefined 未查询 / null 未连接 / 对象已连接）注释固化在 appStore。
   - ✅ **巨型组件拆分（已全部处理，2026-11-29 完成）**：各文件行数对比——`SyncHistory` 700→319（抽 `TaskRow.tsx` 自包含行组件）、`EncyclopediaPopover` 772→430（抽 `SongDetailCard.tsx` 与 `encyclopediaUi.tsx` 共享 UI/类型，保持外部导出路径兼容 SongList）、`SettingsView` 808→487（行配置外提 `settingsRows.tsx` 工厂函数，ctx 注入状态与 handlers）、`LocalPlaylistPanel` 875→703（抽 `LocalSongSearchPanel.tsx`，key=playlistId 重挂载重置搜索会话）、`PlaylistSection` 1483→1339（抽 `SongSearchPanel.tsx` 平台加曲版，onAdded 回调更新计数）、App.tsx 602→~120。PlaylistSection/LocalPlaylistPanel 的数据加载层 hook 抽取（分页/缓存刷新订阅）未做，仍为单文件大组件，属后续可选项；行为不变（typecheck/lint/test 全绿）。
   - **拆分回归修复（2026-11-30）**：`SongSearchPanel` 的 `key={activeId}` 与兄弟 `SongList` 的 `key={activeId}` 同 key，React 兄弟 key 冲突导致面板被复制/叠加（「添加歌曲」工具条出现两行、切换平台后四行，console 报 "Encountered two children with the same key"）。修复：面板 key 改为带前缀的 `search-${activeId}`（LocalSongSearchPanel 同步加前缀防御），新增 `PlaylistSection.test.tsx` 回归测试（打开歌单/切换平台后面板唯一，2 项）。
   - ✅ **无 React ErrorBoundary**：新建 `components/ErrorBoundary.tsx`（根级，class 组件，崩溃展示中英双语提示 + 重载按钮，日志记录 componentStack），`main.tsx` 包裹 I18nProvider/App。
   - ✅ **双持久化通道**：`TextCreator` 草稿迁至主进程 settings（`textCreator.lines` JSON / `textCreator.draft`），异步恢复 + `restoredRef` 防空态覆盖，localStorage 通道移除。
   - **启动用 `ipcRenderer.sendSync`**：`settings:initial` 阻塞式同步 IPC 取语言/主题（可辩护的取舍，换取首帧无闪烁；记录备查，若无更优方案可保留）。
   - ✅ **prettier 无配置文件**：新增 `.prettierrc`（单引号/分号/trailingComma all/printWidth 100），全项目 `prettier --write` 统一风格（含 `ConfirmSyncDialog.tsx` 双引号混用文件）。
