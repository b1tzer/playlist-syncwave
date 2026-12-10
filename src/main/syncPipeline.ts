import { BrowserWindow } from 'electron';
import {
  choiceNeededReport,
  executeSync,
  findSameNamePlaylist,
  planSync,
  playlistConflictReport,
  resumeSync,
  suggestNewPlaylistName,
  syncWithOptionalServerImport,
} from '@core/sync/syncPlaylist';
import { normalize } from '@core/matcher/matchSong';
import { errorMessage } from '@core/logging';
import {
  SearchError,
  SyncAbortedError,
  type PlaylistConflict,
  type PlaylistConflictDecision,
  type ServerImportPollInfo,
  type SyncCheckpoint,
  type SyncFailedItem,
  type SyncItemResult,
  type SyncMatchedResource,
  type SyncOptions,
  type SyncPlan,
  type SyncReport,
  type SyncTarget,
  type SyncTaskRecord,
} from '@core/models/sync';
import type { MatchQuery } from '@core/models/match';
import { getPlatform, resolveAdapter } from './platformRegistry';
import { findMappings, saveAutoMapping } from './mappingService';
import { deriveTaskCounts, markTaskDetailFailed } from '@core/sync/taskStats';
import { getDatabase } from './appDatabase';
import { withTimeout as withTimeoutCore } from './withTimeout';
import { getSetting, syncTuning } from './settingsService';
import { userFacingErrorMessage } from '@core/ipcError';
import { notifySyncResult, notifySyncStopped } from './notifications';
import { logCenter } from './logging/logCenter';

const log = logCenter.logger('sync-pipeline');

/** 待确认的同步会话公共字段（同步发起与恢复执行共用） */
interface PendingSyncBase {
  platform: string;
  target: SyncTarget;
  playlistName: string;
  batchSize?: number;
  /** 来源本地歌单 id：确认写入成功后登记反向关联 */
  sourceLocalPlaylistId?: string;
}

/** 逐首候选待选择：planSync 已落定，确认后直接向已建歌单写入 */
export interface PendingChoiceSession extends PendingSyncBase {
  kind: 'choices';
  plan: SyncPlan;
  /** 先建单流程：目标歌单已创建，确认后直接写入该歌单 */
  playlistId: string;
  /** 增量更新的已有歌曲 id（复用歌单路径 diff 结果）：确认写入时继续跳过，只写新增 */
  skipExistingSongIds?: string[];
}

/** 同名歌单冲突待决策：建单前挂起，用户选「增量更新 / 新建」后继续 */
export interface PendingConflictSession extends PendingSyncBase {
  kind: 'playlist-conflict';
  queries: MatchQuery[];
  engineOptions: SyncOptions;
  conflict: PlaylistConflict;
}

export type PendingSyncSession = PendingChoiceSession | PendingConflictSession;

/** 待确认的同步会话：choice-needed 后缓存上下文，等待用户决策（同步发起与恢复执行共用） */
export const pendingSyncs = new Map<string, PendingSyncSession>();

/** 执行中的同步任务：支持停止（abort）与跳过当前歌曲（skip 标志，一次性消耗） */
export interface RunningSync {
  abort: AbortController;
  skip: { requested: boolean };
}
const runningSyncs = new Map<string, RunningSync>();

/** 注册运行中的同步任务并构建引擎控制选项（abort / skip），渲染发起与恢复执行共用 */
export function beginRunningSync(taskId: string): {
  signal: AbortSignal;
  skipCheck: () => boolean;
  done: () => void;
} {
  const ctrl = new AbortController();
  const skip = { requested: false };
  runningSyncs.set(taskId, { abort: ctrl, skip });
  return {
    signal: ctrl.signal,
    skipCheck: () => {
      const requested = skip.requested;
      skip.requested = false;
      return requested;
    },
    done: () => runningSyncs.delete(taskId),
  };
}

/** 停止运行中的任务（stop-sync IPC 使用） */
export function abortRunningSync(taskId: string): boolean {
  const running = runningSyncs.get(taskId);
  if (running) {
    running.abort.abort();
    return true;
  }
  return false;
}

/** 请求跳过当前正在处理的歌曲（skip-sync IPC 使用） */
export function skipRunningSync(taskId: string): boolean {
  const running = runningSyncs.get(taskId);
  if (running) {
    running.skip.requested = true;
    return true;
  }
  return false;
}

/**
 * 当前活跃同步任务 id 集合：执行中（runningSyncs）∪ 等待用户确认（pendingSyncs）。
 * 同步历史读取时用于归因：不在集合中的 running 记录是「终态写回丢失」的残留，应归为 interrupted，
 * 否则用户打开同步历史会看到永不结束的「进行中」。
 */
export function activeSyncTaskIds(): Set<string> {
  return new Set([...runningSyncs.keys(), ...pendingSyncs.keys()]);
}

/** 搜索请求超时：正常 1~2s 内返回，收紧到 15s 快速失败进入退避重试（并发池下卡死请求不再长时间占坑） */
const SEARCH_TIMEOUT_MS = 15_000;
/** 建单/批量写入超时：批量操作平台端处理较慢，保留宽松上限 */
const MUTATION_TIMEOUT_MS = 60_000;
/** 增量 diff 拉取目标歌单已有歌曲的超时：与歌单歌曲拉取同档 */
const EXISTING_SONGS_TIMEOUT_MS = 30_000;
/**
 * 统一超时包装（withTimeout.ts）的同步引擎变体：超时错误包装成 SearchError(retryable)，
 * 供退避重试链路识别，不与其他调用方的通用文案混用。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return withTimeoutCore(
    promise,
    ms,
    (m) => new SearchError(`请求超时（${Math.round(m / 1000)}s），已放弃等待`, true),
  );
}

/** 引擎中止后收敛为 stopped 报告（已完成部分保留，渲染层据此归因任务状态） */
export function stoppedReport(
  partial: SyncAbortedError['partial'],
  playlistName: string,
): SyncReport {
  return {
    status: 'stopped',
    playlistName,
    playlistId: partial.playlistId ?? '',
    total: partial.total,
    matched: partial.matched ?? 0,
    added: partial.added ?? 0,
    failed: partial.failed,
    skippedExisting: 0,
    choices: [],
    items: partial.items,
  };
}

/** 广播到所有窗口（渲染层按 taskId 过滤） */
export function broadcastSync(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

/**
 * 本地歌单 → 平台同步建单成功后：登记「本地歌单 → 平台歌单」反向关联并广播，
 * 本地列表据此点亮平台 logo。只写关系表，不覆盖本地歌单自身的来源/封面列。
 */
export function registerLocalPlaylistSyncTarget(
  sourceLocalPlaylistId: string | undefined,
  platform: string,
  playlistId: string,
): void {
  if (!sourceLocalPlaylistId || !playlistId) return;
  getDatabase().localPlaylists.linkSyncTarget(
    sourceLocalPlaylistId,
    platform,
    playlistId,
    new Date().toISOString(),
  );
  broadcastSync('local-playlist:changed', { id: sourceLocalPlaylistId });
}

/**
 * 失败明细行：`歌名 - 歌手（原因）`（主进程恢复执行终态写入用，与渲染层同格式）。
 * 原因经友好化过滤：与渲染层共用 core 的 userFacingErrorMessage，保证落库/广播内容可直接展示。
 */
export function failedDetailLines(failed: SyncFailedItem[]): string[] {
  const zh = getSetting<string>('language', 'zh-CN') !== 'en-US';
  const fallback = zh ? '同步失败' : 'Sync failed';
  return failed.map((f) => {
    const readable = userFacingErrorMessage(f.message ?? '', fallback);
    return `${f.query.title}${f.query.artist ? ` - ${f.query.artist}` : ''}（${readable}）`;
  });
}

/** 恢复输入清单：原始输入优先，旧任务缺失时按明细 index 重建 */
export function rebuildQueries(task: SyncTaskRecord): MatchQuery[] {
  if (task.rawInput.length > 0) return task.rawInput;
  return [...task.detail].sort((a, b) => a.index - b.index).map((d) => d.query);
}

/** 已匹配项复用映射：dupKey -> songId + 目标资源信息 */
export function buildReuseMatches(
  detail: SyncItemResult[],
): Array<{ key: string; songId: string; matchedSong?: SyncMatchedResource }> {
  return detail
    .filter((d) => d.status === 'matched' && typeof d.songId === 'string' && d.songId !== '')
    .map((d) => ({
      key: `${normalize(d.query.title)}|${normalize(d.query.artist ?? '')}`,
      songId: d.songId as string,
      matchedSong: d.matchedSong,
    }));
}

export interface RunSyncPipelineArgs {
  platform: string;
  taskId: string;
  queries: MatchQuery[];
  playlistName: string;
  /** 渲染层按当前语言格式化的今日日期：歌单名留空时与第一首歌风格拼成默认名 */
  autoNameDate?: string;
  batchSize?: number;
  /** 重新执行/恢复执行时复用上次已匹配结果：命中后跳过搜索 */
  reuseMatches?: Array<{ key: string; songId: string; matchedSong?: SyncMatchedResource }>;
  /** 来源本地歌单 id：目标平台建单成功后登记反向关联（本地列表点亮平台 logo） */
  sourceLocalPlaylistId?: string;
  /**
   * 优先尝试服务端导入（仅目标平台支持时生效，如网易云）：
   * 开启后先走服务端建单匹配，失败自动回落本地搜索匹配链路。
   */
  serverImport?: boolean;
  /**
   * 来源歌单分享链接（平台歌单 → 平台同步时由渲染层传入源歌单 webUrl）：
   * 目标平台支持链接导入（如酷狗）时优先走链接导入，否则走元数据导入；
   * 未传时行为与原来完全一致。
   */
  sourcePlaylistUrl?: string;
  /** 中断恢复：已创建的目标歌单，跳过匹配阶段直接续写剩余批次 */
  resumePlaylistId?: string;
  resumeAdded?: number;
  resumeDetail?: SyncItemResult[];
  /** 引擎控制（渲染发起时可用；恢复执行不传） */
  signal?: AbortSignal;
  skipCheck?: () => boolean;
  /** 逐首明细回调（调用方负责广播与持久化） */
  onStep: (item: SyncItemResult) => void;
  /** 进度回调（调用方负责广播） */
  onProgress: (ratio: number, stage: 'matching' | 'adding') => void;
  /** 检查点回调（调用方负责定期持久化） */
  onCheckpoint: (checkpoint: SyncCheckpoint) => void;
  /** 服务端导入轮询进度回调（调用方负责广播）：只传已等待时间与上游原样文本 */
  onServerImportPoll?: (info: ServerImportPollInfo) => void;
  /** choice-needed：主进程挂起会话等待用户选择（歌单已按先建单流程创建，playlistId 一并传入） */
  onChoiceNeeded: (
    plan: SyncPlan,
    finalName: string,
    target: SyncTarget,
    batchSize: number | undefined,
    playlistId: string,
    /** 增量更新的已有歌曲 id（复用歌单路径）：确认写入时继续 diff，避免逐首确认路径全量重复写入 */
    skipExistingSongIds?: string[],
  ) => void;
  /** 建单前检测到目标平台同名歌单：挂起会话等待用户决策（增量更新 / 新建） */
  onPlaylistConflict: (session: Omit<PendingConflictSession, 'kind' | 'platform'>) => void;
}

/**
 * 同步执行核心：凭证校验 → 构造 SyncTarget →（断点续写 | 匹配计划 → 建单写入）。
 * 渲染发起的同步与重启恢复执行共用；检查点/进度/明细经回调交给调用方广播与落库。
 */
export async function runSyncPipeline(args: RunSyncPipelineArgs): Promise<SyncReport> {
  const {
    platform,
    taskId,
    queries,
    playlistName,
    autoNameDate,
    batchSize,
    reuseMatches,
    sourceLocalPlaylistId,
    serverImport,
    sourcePlaylistUrl,
    resumePlaylistId,
    resumeAdded,
    resumeDetail,
    signal,
    skipCheck,
    onStep,
    onProgress,
    onCheckpoint,
    onServerImportPoll,
    onChoiceNeeded,
    onPlaylistConflict,
  } = args;

  const services = getPlatform(platform);
  const credential = services.getCredential();
  if (!credential) throw new Error('尚未登录目标平台');
  const adapter = await resolveAdapter(platform);

  const target: SyncTarget = {
    // Spotify 搜索支持 `isrc:` 精确查询：引擎先试 ISRC 精确命中，无命中再回落；
    // 其余平台不置此项，行为不变。
    supportsIsrcSearch: platform === 'spotify',
    searchSongs: (keyword, limit) =>
      withTimeout(adapter.searchSongs(credential, keyword, limit), SEARCH_TIMEOUT_MS),
    // 服务端导入（可选能力）：仅实现该方法的平台提供（如网易云元数据导入、
    // 酷狗链接导入），其余平台不置，引擎走现有本地搜索匹配链路；
    // 有来源歌单链接且目标支持链接导入时优先走链接导入（平台歌单 → 酷狗），
    // 否则走元数据导入（网易云现状不变）；服务端导入后逐首对账用歌单歌曲拉取。
    serverImport:
      sourcePlaylistUrl && adapter.importPlaylistFromLink
        ? (name, _queries, onPoll) =>
            adapter.importPlaylistFromLink!(
              credential,
              sourcePlaylistUrl,
              name,
              { onPoll },
            )
        : adapter.importPlaylistFromMetadata
          ? (name, queries, onPoll) =>
              adapter.importPlaylistFromMetadata!(
                credential,
                name,
                queries.map((q) => ({ name: q.title, artist: q.artist, album: q.album })),
                { onPoll },
              )
          : undefined,
    listPlaylistSongs: (playlistId) => adapter.getPlaylistSongs(credential, playlistId),
    createPlaylist: (name) =>
      withTimeout(adapter.createPlaylist(credential, name), MUTATION_TIMEOUT_MS),
    addSongs: (playlistId, songIds) =>
      withTimeout(adapter.addSongsToPlaylist(credential, playlistId, songIds), MUTATION_TIMEOUT_MS),
    // 服务端导入后清理错配歌曲用：未实现移除能力的平台调用时会抛「不支持」，
    // 引擎按 best-effort 处理（记 warn、报告标记，不影响任务）。
    removeSongs: (playlistId, songIds) =>
      withTimeout(
        adapter.removeSongsFromPlaylist(credential, playlistId, songIds),
        MUTATION_TIMEOUT_MS,
      ),
    // 同名检测：目标平台歌单列表（登录态校验失败时降级为空列表，检测失败不阻塞建单兜底）
    listPlaylists: async () => {
      try {
        const account = await adapter.getLoginStatus(credential);
        if (!account) return [];
        return await adapter.getUserPlaylists(credential, account.userId ?? '');
      } catch (e) {
        log.warn('pipeline.list-playlists-failed', '拉取目标平台歌单列表失败，跳过同名检测', {
          platform,
          message: errorMessage(e),
        });
        return [];
      }
    },
    // 增量更新 diff：目标歌单已有歌曲 id（拉取失败静默降级为全量写入）
    getExistingSongIds: async (playlistId) => {
      try {
        const songs = await withTimeout(
          adapter.getPlaylistSongs(credential, playlistId),
          EXISTING_SONGS_TIMEOUT_MS,
        );
        return songs.map((s) => s.id);
      } catch (e) {
        log.warn('pipeline.existing-songs-failed', '拉取目标歌单已有歌曲失败，按全量写入', {
          platform,
          playlistId,
          message: errorMessage(e),
        });
        return [];
      }
    },
    lookupMapping: (query) => {
      // 重新/恢复执行：上次任务已匹配到的目标资源直接命中复用，无需重新搜索
      if (reuseMatches && reuseMatches.length > 0) {
        const key = `${normalize(query.title)}|${normalize(query.artist ?? '')}`;
        const reused = reuseMatches.find((m) => m.key === key);
        if (reused) return { songId: reused.songId, confirmed: true, resource: reused.matchedSong };
      }
      const rows = findMappings(platform, query);
      const confirmed = rows.find((r) => r.confirmed === 1);
      if (confirmed) return { songId: confirmed.songId, confirmed: true };
      return null;
    },
    saveMapping: (query, songId) => {
      // 只缓存非人工确认的自动匹配（人工确认经 confirm-sync 单独写入）
      saveAutoMapping(
        platform,
        query,
        {
          id: songId,
          title: query.title,
          artist: query.artist ?? '',
        },
        1,
      );
    },
  };

  const engineOptions = {
    batchSize,
    ...syncTuning(),
    serverImport,
    signal,
    skipCheck,
    onStep,
    onProgress,
    onCheckpoint,
    onServerImportPoll,
  };

  // 断点续写：目标歌单已创建（上次中断），按检查点阶段决定恢复方式
  if (resumePlaylistId) {
    try {
      const detail = resumeDetail ?? [];
      // 匹配已完整落定（逐首终态覆盖全部输入）→ 跳过匹配直接续写剩余批次；
      // 匹配中断（先建单流程中建单后匹配未完）→ 复用已匹配结果补跑匹配后写入
      const matchingComplete =
        detail.length >= queries.length &&
        detail.every(
          (d) =>
            (d.status === 'matched' && typeof d.songId === 'string' && d.songId !== '') ||
            d.status === 'failed' ||
            d.status === 'skipped',
        );
      const report = matchingComplete
        ? await resumeSync(
            resumePlaylistId,
            resumeAdded ?? 0,
            detail,
            playlistName,
            target,
            engineOptions,
          )
        : await completeAfterCreate(
            queries,
            playlistName,
            resumePlaylistId,
            target,
            engineOptions,
            onChoiceNeeded,
            batchSize,
          );
      if (report.playlistId !== '') {
        getDatabase().playlistCache.markStalePlaylists(platform);
        registerLocalPlaylistSyncTarget(sourceLocalPlaylistId, platform, report.playlistId);
      }
      log.info('pipeline.resume-done', '恢复同步续写完成', {
        platform,
        taskId,
        playlistId: report.playlistId,
        added: report.added,
        failed: report.failed.length,
        matchingComplete,
      });
      notifySyncResult(playlistName, report.added, report.failed.length);
      return report;
    } catch (e) {
      if (e instanceof SyncAbortedError) {
        log.info('pipeline.resume-stopped', '恢复同步续写被用户停止', { platform, taskId });
        notifySyncStopped(playlistName);
        return stoppedReport(e.partial, playlistName);
      }
      throw e;
    }
  }

  // 常规路径：先建单，再匹配写入，或进入待确认
  try {
    // 歌单名留空时自动命名：先建单流程下无法预知第一首歌风格，仅用日期
    const finalName = (playlistName ?? '').trim() || autoNameDate || '未命名歌单';
    const report = await createThenSync(
      finalName,
      queries,
      target,
      engineOptions,
      onChoiceNeeded,
      batchSize,
      onPlaylistConflict,
      sourceLocalPlaylistId,
      platform,
    );
    // 目标平台新建了歌单：标记列表缓存过期，下次访问先兜底再重新验证
    if (report.playlistId !== '') {
      getDatabase().playlistCache.markStalePlaylists(platform);
      registerLocalPlaylistSyncTarget(sourceLocalPlaylistId, platform, report.playlistId);
    }
    log.info('pipeline.done', '同步完成', {
      platform,
      taskId,
      playlistName: finalName,
      playlistId: report.playlistId,
      total: report.total,
      added: report.added,
      failed: report.failed.length,
    });
    notifySyncResult(finalName, report.added, report.failed.length);
    return report;
  } catch (e) {
    if (e instanceof SyncAbortedError) {
      const fallbackName = (playlistName ?? '').trim() || autoNameDate || '未命名歌单';
      log.info('pipeline.stopped', '同步被用户停止', { platform, taskId });
      notifySyncStopped(fallbackName);
      // 停止前可能已建单并写入部分批次：歌单已存在于平台，同样登记反向关联
      registerLocalPlaylistSyncTarget(sourceLocalPlaylistId, platform, e.partial.playlistId ?? '');
      return stoppedReport(e.partial, fallbackName);
    }
    throw e;
  }
}

/**
 * 查来源本地歌单已登记的「该目标平台」同步目标（关系表 role='target' 行）：
 * 命中即上次同步过的目标歌单（改名也能识别），弹窗按「上次已同步」口径提示增量。
 * 目标歌单名从平台列表按 id 反查（展示用）；查询/拉取失败静默降级同名检测。
 */
async function findLinkedSyncTarget(
  sourceLocalPlaylistId: string,
  platform: string,
  finalName: string,
  target: SyncTarget,
): Promise<PlaylistConflict | undefined> {
  try {
    const linked = getDatabase()
      .localPlaylists.listSyncTargets(sourceLocalPlaylistId)
      .find((r) => r.platform === platform && r.playlistId);
    if (!linked) return undefined;
    let existingName = linked.playlistId;
    let suggestedName = suggestNewPlaylistName(finalName, []);
    if (target.listPlaylists) {
      try {
        const rows = await target.listPlaylists();
        const hit = rows.find((r) => r.id === linked.playlistId);
        if (!hit && rows.length > 0) {
          // 列表可拉到但不含已登记的目标歌单 id：目标歌单已在平台侧被删除。
          // 清理失效关系，降级同名检测（避免弹「增量更新到已删除歌单」后写入失败）
          log.info('pipeline.linked-target-gone', '已登记的目标歌单已不存在，清理失效关系', {
            platform,
            playlistId: linked.playlistId,
          });
          getDatabase().localPlaylists.removeSyncTarget(
            sourceLocalPlaylistId,
            platform,
            linked.playlistId,
          );
          return undefined;
        }
        // rows 为空可能是列表拉取失败/空账号（listPlaylists 失败已降级空数组）：
        // 无法确认删除，保守保持弹窗，名字用 id 兜底
        existingName = hit?.name ?? linked.playlistId;
        suggestedName = suggestNewPlaylistName(
          finalName,
          rows.map((r) => r.name),
        );
      } catch (e) {
        log.warn('pipeline.linked-name-lookup-failed', '反查目标歌单名失败，用歌单 id 展示', {
          platform,
          playlistId: linked.playlistId,
          message: errorMessage(e),
        });
      }
    }
    return {
      existingPlaylistId: linked.playlistId,
      existingPlaylistName: existingName,
      suggestedName,
      linkedFromSync: true,
    };
  } catch (e) {
    log.warn('pipeline.linked-target-query-failed', '查询已登记同步目标失败，降级同名检测', {
      sourceLocalPlaylistId,
      platform,
      message: errorMessage(e),
    });
    return undefined;
  }
}

/**
 * 先建单再匹配流程：关系命中/同名检测 → 建单 → planSync → choice-needed 挂起（歌单已建）或 executeSync 复用歌单写入。
 * 建单失败直接抛出（失败语义与「歌单不存在」严格一致）。
 * 来源本地歌单已同步过目标平台（关系表 role='target'）时优先按「上次已同步」提示增量，
 * 不受目标歌单改名影响；其次才是目标平台按名称的同名检测。
 */
async function createThenSync(
  finalName: string,
  queries: MatchQuery[],
  target: SyncTarget,
  options: SyncOptions,
  onChoiceNeeded: RunSyncPipelineArgs['onChoiceNeeded'],
  batchSize?: number,
  onPlaylistConflict?: RunSyncPipelineArgs['onPlaylistConflict'],
  sourceLocalPlaylistId?: string,
  platform = '',
): Promise<SyncReport> {
  if (onPlaylistConflict) {
    // 1) 关系命中：本地歌单已登记过该目标平台的同步目标（改名的目标歌单也能识别）
    let linkedConflict: PlaylistConflict | undefined;
    if (sourceLocalPlaylistId) {
      const linked = await findLinkedSyncTarget(sourceLocalPlaylistId, platform, finalName, target);
      if (linked) linkedConflict = linked;
    }
    // 2) 同名检测：目标平台已存在同名歌单（如上次同步建的单）
    // 检测失败（未提供能力/网络异常）静默跳过，由平台建单兜底（如咪咕 100001 复用已有歌单）
    if (!linkedConflict && target.listPlaylists) {
      const rows = await target.listPlaylists();
      const hit = findSameNamePlaylist(rows, finalName);
      if (hit && hit.id) {
        linkedConflict = {
          existingPlaylistId: hit.id,
          existingPlaylistName: hit.name ?? finalName,
          suggestedName: suggestNewPlaylistName(
            finalName,
            rows.map((r) => r.name),
          ),
        };
      }
    }
    if (linkedConflict) {
      const conflict = linkedConflict;
      log.info('pipeline.playlist-conflict', '目标平台存在同名/已同步歌单，等待用户决策', {
        playlistName: finalName,
        existingPlaylistId: conflict.existingPlaylistId,
        suggestedName: conflict.suggestedName,
        linkedFromSync: conflict.linkedFromSync === true,
      });
      onPlaylistConflict({
        target,
        playlistName: finalName,
        queries,
        engineOptions: options,
        batchSize,
        conflict,
      });
      return playlistConflictReport(finalName, queries.length, conflict);
    }
  }

  // 本地链路（兜底）：建单 → 逐首搜索匹配 → 写入；服务端导入失败时自动回落至此。
  // 同名冲突已在前置检查中处理：服务端导入只走全新创建路径，不触碰已有歌单。
  const localFlow = async (): Promise<SyncReport> => {
    const playlistId = await target.createPlaylist(finalName);
    log.info('pipeline.playlist-created', '目标歌单已创建', {
      playlistName: finalName,
      playlistId,
    });
    options.onCheckpoint?.({ stage: 'created', playlistId, added: 0 });

    const plan = await planSync(queries, target, options);
    if (plan.choices.length > 0) {
      log.info('pipeline.choice-needed', '同步需要用户确认', {
        playlistName: finalName,
        total: plan.total,
        matched: plan.matched.length,
        choices: plan.choices.length,
        failed: plan.failed.length,
      });
      onChoiceNeeded(plan, finalName, target, batchSize, playlistId);
      return choiceNeededReport(finalName, plan, playlistId);
    }
    return executeSync(plan, [], finalName, target, { ...options, existingPlaylistId: playlistId });
  };

  // 服务端导入优先：开启且目标支持时先走服务端建单匹配，失败回落本地链路；
  // 未开启或目标不支持时直接走本地链路，行为与原来完全一致。
  return syncWithOptionalServerImport(queries, finalName, target, options, localFlow);
}

/**
 * 同名歌单冲突决策后的继续执行：
 * - reuse：复用已有歌单（增量更新），跳过建单直接匹配写入
 * - new：以建议新名建单后匹配写入
 * 匹配产生候选时再次挂起逐首选择会话（playlistId 一并传入）。
 * runtimeOptions 覆盖原会话的引擎控制（signal/进度/检查点回调）：
 * 原会话挂起期间控制句柄已注销，确认后须换用新的运行控制与检查点。
 */
export async function continueAfterPlaylistConflict(
  session: PendingConflictSession,
  decision: PlaylistConflictDecision,
  onChoiceNeeded: RunSyncPipelineArgs['onChoiceNeeded'],
  runtimeOptions: Partial<SyncOptions> = {},
): Promise<SyncReport> {
  const { queries, target, engineOptions, conflict, batchSize } = session;
  const options: SyncOptions = { ...engineOptions, ...runtimeOptions };
  let playlistId: string;
  let finalName: string;
  if (decision === 'reuse') {
    playlistId = conflict.existingPlaylistId;
    finalName = conflict.existingPlaylistName;
    log.info('pipeline.conflict-reuse', '用户选择增量更新到已有歌单', {
      playlistName: finalName,
      playlistId,
    });
    // 增量 diff：先拉目标歌单已有歌曲，命中者跳过写入（只写新增）。
    // getExistingSongIds 失败已静默降级空数组 → 全量写入，不阻塞任务
    if (target.getExistingSongIds) {
      const ids = await target.getExistingSongIds(playlistId);
      if (ids.length > 0) {
        options.skipExistingSongIds = new Set(ids);
        log.info('pipeline.conflict-existing', '目标歌单已有歌曲 diff 完成', {
          playlistId,
          existing: ids.length,
        });
      }
    }
  } else {
    finalName = conflict.suggestedName;
    playlistId = await target.createPlaylist(finalName);
    log.info('pipeline.conflict-new', '用户选择新建歌单', {
      playlistName: finalName,
      playlistId,
    });
    options.onCheckpoint?.({ stage: 'created', playlistId, added: 0 });
  }

  const plan = await planSync(queries, target, options);
  if (plan.choices.length > 0) {
    log.info('pipeline.conflict-choice-needed', '决策后匹配产生待确认选择', {
      playlistName: finalName,
      choices: plan.choices.length,
    });
    // diff 结果随会话透传：逐首确认后写入时继续跳过已有歌曲（否则全量重复写入）
    onChoiceNeeded(
      plan,
      finalName,
      target,
      batchSize,
      playlistId,
      options.skipExistingSongIds ? [...options.skipExistingSongIds] : undefined,
    );
    return choiceNeededReport(finalName, plan, playlistId);
  }
  return executeSync(plan, [], finalName, target, {
    ...options,
    existingPlaylistId: playlistId,
  });
}

/** 恢复执行补匹配：复用已匹配项（lookupMapping 命中免搜索），匹配完成后写入已建歌单 */
async function completeAfterCreate(
  queries: MatchQuery[],
  playlistName: string,
  playlistId: string,
  target: SyncTarget,
  options: SyncOptions,
  onChoiceNeeded: RunSyncPipelineArgs['onChoiceNeeded'],
  batchSize?: number,
): Promise<SyncReport> {
  const plan = await planSync(queries, target, options);
  if (plan.choices.length > 0) {
    log.info('pipeline.resume-choice-needed', '恢复执行产生待确认选择', {
      playlistName,
      choices: plan.choices.length,
    });
    onChoiceNeeded(plan, playlistName, target, batchSize, playlistId);
    return choiceNeededReport(playlistName, plan, playlistId);
  }
  return executeSync(plan, [], playlistName, target, {
    ...options,
    existingPlaylistId: playlistId,
  });
}

/**
 * 执行中任务检查点持久化器：主进程侧兜底定期落库（不依赖渲染进程），
 * 每次写入后广播 sync-history:task-updated 让界面实时刷新。
 * 中断后（含进程崩溃），SQLite 中保留最近检查点：detail（逐首明细）+ playlistId + added。
 */
export function createTaskCheckpoint(taskId: string) {
  const store = getDatabase().syncHistory;
  const fallback: SyncTaskRecord = {
    id: taskId,
    name: '',
    targetPlatform: '',
    source: '',
    status: 'running',
    total: 0,
    added: 0,
    failed: 0,
    createdAt: '',
    createdAtMs: 0,
    progress: 0,
    failedDetail: [],
    detail: [],
    rawInput: [],
  };
  let current: SyncTaskRecord = store.getTask(taskId) ?? fallback;
  const detailRef: SyncItemResult[] = [...current.detail];
  // 进度类字段高频变化：节流写入，明细/阶段切换立即写入
  let lastProgressWrite = 0;
  const PROGRESS_WRITE_INTERVAL_MS = 2000;

  const persist = (patch: Partial<SyncTaskRecord>): void => {
    current = { ...current, ...patch };
    const store = getDatabase().syncHistory;
    if (patch.detail) {
      // 明细变化（终态/恢复写回）：主行 + 行表全量同步
      store.upsertTask(current);
    } else {
      // 标量变化（进度/计数/状态）：只写主行，不动明细行表
      store.updateTaskFields(current);
    }
    broadcastSync('sync-history:task-updated', current);
  };

  return {
    /**
     * 逐首明细实时落库（同 index 覆盖）：
     * 明细走行表单行 upsert（不再整列重写 detail JSON），
     * 主行字段（进度等）由 onProgress/onCheckpoint 节流写入；广播仍携带内存全量明细。
     */
    onStep(item: SyncItemResult): void {
      const idx = detailRef.findIndex((d) => d.index === item.index);
      if (idx === -1) detailRef.push(item);
      else detailRef[idx] = item;
      current = { ...current, detail: [...detailRef] };
      getDatabase().syncHistory.upsertTaskItem(taskId, item);
      broadcastSync('sync-history:task-updated', current);
    },
    /** 进度节流落库 */
    onProgress(ratio: number): void {
      const now = Date.now();
      if (now - lastProgressWrite < PROGRESS_WRITE_INTERVAL_MS) return;
      lastProgressWrite = now;
      persist({ progress: ratio });
    },
    /** 阶段切换 / 批次写入检查点立即落库（playlistId + added） */
    onCheckpoint(checkpoint: SyncCheckpoint): void {
      const patch: Partial<SyncTaskRecord> = { status: 'running' };
      if (checkpoint.playlistId !== undefined) patch.playlistId = checkpoint.playlistId;
      if (checkpoint.added !== undefined) patch.added = checkpoint.added;
      persist(patch);
    },
    /** 终态落库（done/failed/interrupted 等，含失败原因） */
    persistFinal(patch: Partial<SyncTaskRecord>): void {
      persist(patch);
    },
    /** 当前最新任务快照 */
    currentTask(): SyncTaskRecord {
      return current;
    },
  };
}

/**
 * 重启自动恢复：应用启动后对上次异常退出残留的 running 任务继续执行。
 * - 有 playlistId：跳过匹配，从已添加数量处续写剩余批次
 * - 无 playlistId：复用已匹配结果重新匹配（已匹配项跳过搜索），再次产生待选择时恢复确认会话
 * 无法恢复（未登录/服务不可用/无输入）时补写失败原因，任务保持 interrupted。
 */
export async function resumePendingSyncTask(task: SyncTaskRecord): Promise<void> {
  const checkpoint = createTaskCheckpoint(task.id);
  const markUnavailable = (reason: string): void => {
    log.warn('resume.unavailable', '任务无法自动恢复执行', { taskId: task.id, reason });
    const detail = task.failedDetail.includes(reason)
      ? task.failedDetail
      : [...task.failedDetail, reason];
    checkpoint.persistFinal({ failedDetail: detail });
  };

  // 恢复执行开始：任务重新进入 running（启动归因时已置 interrupted）
  checkpoint.persistFinal({ status: 'running', progress: 0 });

  const services = getPlatform(task.targetPlatform);
  if (!services.getCredential()) {
    markUnavailable('应用重启后无法自动继续：目标平台未登录');
    return;
  }
  try {
    await resolveAdapter(task.targetPlatform);
  } catch (e) {
    markUnavailable(`应用重启后无法自动继续：目标平台服务不可用（${errorMessage(e)}）`);
    return;
  }

  const queries = rebuildQueries(task);
  if (queries.length === 0) {
    markUnavailable('应用重启后无法自动继续：缺少原始输入与处理明细');
    return;
  }

  const reuseMatches = buildReuseMatches(task.detail);
  const resumePlaylistId = task.playlistId && task.playlistId !== '' ? task.playlistId : undefined;
  log.info('resume.start', '开始恢复执行同步任务', {
    taskId: task.id,
    platform: task.targetPlatform,
    queries: queries.length,
    reuse: reuseMatches.length,
    resumePlaylistId: resumePlaylistId ?? '',
    resumeAdded: task.added,
  });

  const notifyProgress = (ratio: number, stage: 'matching' | 'adding'): void => {
    checkpoint.onProgress(ratio);
    broadcastSync('sync:progress', {
      platform: task.targetPlatform,
      taskId: task.id,
      ratio,
      stage,
    });
  };

  // 恢复执行同样注册运行控制：用户可随时停止（引擎在检查点中止，已保存部分保留）
  const control = beginRunningSync(task.id);
  try {
    const report = await runSyncPipeline({
      platform: task.targetPlatform,
      taskId: task.id,
      queries,
      playlistName: task.name,
      reuseMatches,
      sourceLocalPlaylistId: task.sourceLocalPlaylistId,
      resumePlaylistId,
      resumeAdded: task.added,
      resumeDetail: task.detail,
      signal: control.signal,
      skipCheck: control.skipCheck,
      onStep: (item) => {
        broadcastSync('sync:step', { taskId: task.id, item });
        checkpoint.onStep(item);
      },
      onProgress: notifyProgress,
      onCheckpoint: checkpoint.onCheckpoint,
      onChoiceNeeded: (plan, finalName, target, batchSize, playlistId, skipExistingSongIds) => {
        pendingSyncs.set(task.id, {
          kind: 'choices',
          platform: task.targetPlatform,
          plan,
          target,
          playlistName: finalName,
          playlistId,
          batchSize,
          sourceLocalPlaylistId: task.sourceLocalPlaylistId,
          skipExistingSongIds,
        });
      },
      onPlaylistConflict: (session) => {
        pendingSyncs.set(task.id, {
          kind: 'playlist-conflict',
          platform: task.targetPlatform,
          ...session,
        });
      },
    });

    if (report.status === 'choice-needed') {
      // 再次产生待选择：任务保持 running，会话由渲染进程启动时恢复确认窗口
      checkpoint.persistFinal({
        status: 'running',
        name: report.playlistName,
        failed: report.failed.length,
        progress: 1,
        failedDetail: failedDetailLines(report.failed),
        detail: report.items,
      });
      log.info('resume.choice-needed', '恢复执行产生待确认选择', {
        taskId: task.id,
        choices: report.choices.length,
      });
      return;
    }

    if (report.status === 'stopped') {
      // 停止：已写入部分保留，计数用权威标量（部分 matched 尚未写入，明细派生会虚高）
      checkpoint.persistFinal({
        status: 'stopped',
        name: report.playlistName,
        playlistId: report.playlistId || undefined,
        added: report.added,
        failed: report.failed.length,
        progress: 1,
        failedDetail: failedDetailLines(report.failed),
        detail: report.items,
      });
      log.info('resume.stopped', '恢复执行被用户停止', { taskId: task.id });
      return;
    }

    // 先建单流程：歌单已创建即为成功（空歌单在明细与提示中如实呈现，不再虚报失败）
    const ok = report.playlistId !== '';
    // 终态计数以最终明细为权威口径，行摘要与展开明细保持一致
    const counts = deriveTaskCounts(report.items, {
      added: report.added,
      failed: report.failed.length,
    });
    checkpoint.persistFinal({
      status: ok ? 'done' : 'failed',
      name: report.playlistName,
      playlistId: report.playlistId || undefined,
      added: counts.added,
      failed: counts.failed,
      progress: 1,
      failedDetail: failedDetailLines(report.failed),
      detail: report.items,
    });
    log.info('resume.done', '恢复执行完成', {
      taskId: task.id,
      status: ok ? 'done' : 'failed',
      playlistId: report.playlistId,
      added: counts.added,
      failed: counts.failed,
    });
  } catch (e) {
    const msg = errorMessage(e);
    log.error('resume.failed', '恢复执行失败', e, { taskId: task.id });
    // 整体异常：明细收敛为全失败，与 failed=total 标量自洽（不再出现「失败 N / 展开成功 N 首」）
    const detail = markTaskDetailFailed(checkpoint.currentTask().detail, rebuildQueries(task), msg);
    checkpoint.persistFinal({
      status: 'failed',
      progress: 1,
      failed: detail.length || task.total,
      failedDetail: [msg],
      detail,
    });
  } finally {
    control.done();
  }
}
