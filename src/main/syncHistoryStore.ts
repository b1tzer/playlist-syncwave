import type { MatchQuery } from '@core/models/match';
import type { SyncItemResult, SyncTaskRecord, SyncTaskStatus } from '@core/models/sync';
import { withTransaction, type SqliteDb } from './sqlite';

interface TaskRow {
  id: string;
  name: string;
  target_platform: string;
  source: string;
  status: SyncTaskStatus;
  total: number;
  added: number;
  failed: number;
  created_at: string;
  created_at_ms: number;
  progress: number;
  failed_detail: string;
  detail: string;
  raw_input: string;
  playlist_id: string;
  source_local_playlist_id: string | null;
}

interface ItemRow {
  task_id: string;
  position: number;
  status: string;
  reason: string | null;
  message: string | null;
  song_id: string | null;
  query_json: string;
  matched_json: string | null;
}

const INTERRUPTED_DETAIL = ['任务中断：应用在同步完成前退出'];

const UPSERT_SQL = `
INSERT INTO sync_tasks
  (id, name, target_platform, source, status, total, added, failed, created_at, created_at_ms, progress, failed_detail, detail, raw_input, playlist_id, source_local_playlist_id)
VALUES
  (@id, @name, @targetPlatform, @source, @status, @total, @added, @failed, @createdAt, @createdAtMs, @progress, @failedDetail, @detail, @rawInput, @playlistId, @sourceLocalPlaylistId)
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  target_platform = excluded.target_platform,
  source = CASE
    WHEN excluded.source = '' THEN source
    ELSE excluded.source
  END,
  status = excluded.status,
  total = excluded.total,
  added = excluded.added,
  failed = excluded.failed,
  created_at = excluded.created_at,
  created_at_ms = excluded.created_at_ms,
  progress = excluded.progress,
  failed_detail = excluded.failed_detail,
  detail = excluded.detail,
  raw_input = excluded.raw_input,
  playlist_id = CASE
    WHEN excluded.playlist_id = '' THEN playlist_id
    ELSE excluded.playlist_id
  END,
  source_local_playlist_id = CASE
    WHEN excluded.source_local_playlist_id IS NULL THEN source_local_playlist_id
    ELSE excluded.source_local_playlist_id
  END
`;

const INSERT_ITEM_SQL = `
INSERT OR REPLACE INTO sync_task_items
  (task_id, position, status, reason, message, song_id, query_json, matched_json)
VALUES (@taskId, @position, @status, @reason, @message, @songId, @queryJson, @matchedJson)
`;

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch {
    // 历史脏数据按空处理
  }
  return [];
}

function parseDetail(raw: string | undefined): SyncItemResult[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as SyncItemResult[];
  } catch {
    // 历史脏数据按空处理
  }
  return [];
}

function parseRawInput(raw: string | undefined): MatchQuery[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as MatchQuery[];
  } catch {
    // 历史脏数据按空处理
  }
  return [];
}

/** 明细行表 → 领域对象（读侧主路径：逐首落库后 detail JSON 列可能陈旧） */
function itemRowToItem(row: ItemRow): SyncItemResult {
  let query: MatchQuery = { title: '', artist: '' };
  try {
    const parsed: unknown = JSON.parse(row.query_json);
    if (typeof parsed === 'object' && parsed !== null) query = parsed as MatchQuery;
  } catch {
    // 行损坏按最小查询处理（展示降级，不抛）
  }
  const item: SyncItemResult = {
    index: row.position,
    query,
    status: row.status as SyncItemResult['status'],
  };
  if (row.reason) item.reason = row.reason as SyncItemResult['reason'];
  if (row.message) item.message = row.message;
  if (row.song_id) item.songId = row.song_id;
  if (row.matched_json) {
    try {
      const parsed: unknown = JSON.parse(row.matched_json);
      if (typeof parsed === 'object' && parsed !== null) {
        item.matchedSong = parsed as SyncItemResult['matchedSong'];
      }
    } catch {
      // 忽略损坏的匹配信息
    }
  }
  return item;
}

function itemToRow(taskId: string, item: SyncItemResult): Record<string, unknown> {
  return {
    taskId,
    position: item.index,
    status: item.status,
    reason: item.reason ?? null,
    message: item.message ?? null,
    songId: item.songId ?? null,
    queryJson: JSON.stringify(item.query),
    matchedJson: item.matchedSong ? JSON.stringify(item.matchedSong) : null,
  };
}

export function createSyncHistoryStore(db: SqliteDb) {
  db.exec(`
CREATE TABLE IF NOT EXISTS sync_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  target_platform TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  total INTEGER NOT NULL,
  added INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL DEFAULT 0,
  progress REAL NOT NULL,
  failed_detail TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '[]',
  raw_input TEXT NOT NULL DEFAULT '[]',
  playlist_id TEXT NOT NULL DEFAULT '',
  source_local_playlist_id TEXT
);
CREATE TABLE IF NOT EXISTS sync_task_items (
  task_id TEXT NOT NULL REFERENCES sync_tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  message TEXT,
  song_id TEXT,
  query_json TEXT NOT NULL,
  matched_json TEXT,
  PRIMARY KEY (task_id, position)
);
CREATE INDEX IF NOT EXISTS idx_sync_task_items_task ON sync_task_items (task_id);
`);

  const upsertStmt = db.prepare(UPSERT_SQL);
  const insertItemStmt = db.prepare(INSERT_ITEM_SQL);
  const deleteItemsStmt = db.prepare('DELETE FROM sync_task_items WHERE task_id = ?');

  /** 主行 + 明细行表全量替换（事务内） */
  const replaceTaskTx = (task: SyncTaskRecord): void => {
    upsertStmt.run({
      id: task.id,
      name: task.name,
      targetPlatform: task.targetPlatform,
      source: task.source,
      status: task.status,
      total: task.total,
      added: task.added,
      failed: task.failed,
      createdAt: task.createdAt,
      createdAtMs: task.createdAtMs ?? 0,
      progress: task.progress,
      failedDetail: JSON.stringify(task.failedDetail),
      detail: JSON.stringify(task.detail),
      rawInput: JSON.stringify(task.rawInput ?? []),
      playlistId: task.playlistId ?? '',
      sourceLocalPlaylistId: task.sourceLocalPlaylistId ?? null,
    });
    deleteItemsStmt.run(task.id);
    for (const item of task.detail) {
      insertItemStmt.run(itemToRow(task.id, item));
    }
  };

  /** 明细读取：行表有该任务的行即为权威（逐首落库只写行表）；无行回退 detail JSON（迁移前老任务） */
  const loadDetail = (taskId: string, detailJson: string): SyncItemResult[] => {
    const itemRows = db
      .prepare('SELECT * FROM sync_task_items WHERE task_id = ? ORDER BY position')
      .all(taskId) as ItemRow[];
    if (itemRows.length > 0) return itemRows.map(itemRowToItem);
    return parseDetail(detailJson);
  };

  return {
    /** 新增或更新一条任务记录（主行 + 明细行表全量替换，事务内） */
    upsertTask(task: SyncTaskRecord): void {
      withTransaction(db, () => replaceTaskTx(task));
    },

    /**
     * 单行明细落库（同步执行中的逐首高频路径）：
     * 只写行表一行，不再整列重写 detail JSON；主行进度等字段由调用方节流写。
     */
    upsertTaskItem(taskId: string, item: SyncItemResult): void {
      insertItemStmt.run(itemToRow(taskId, item));
    },

    /**
     * 只更新主行标量字段（进度/计数/状态等节流路径）：
     * 不写 detail JSON 列、不动明细行表，避免进度节流落库退化为全量重写。
     */
    updateTaskFields(task: SyncTaskRecord): void {
      db.prepare(
        `UPDATE sync_tasks SET
           name = @name, status = @status, total = @total, added = @added, failed = @failed,
           created_at = @createdAt, created_at_ms = @createdAtMs, progress = @progress,
           failed_detail = @failedDetail, raw_input = @rawInput, playlist_id = @playlistId,
           source_local_playlist_id = @sourceLocalPlaylistId
         WHERE id = @id`,
      ).run({
        id: task.id,
        name: task.name,
        status: task.status,
        total: task.total,
        added: task.added,
        failed: task.failed,
        createdAt: task.createdAt,
        createdAtMs: task.createdAtMs ?? 0,
        progress: task.progress,
        failedDetail: JSON.stringify(task.failedDetail),
        rawInput: JSON.stringify(task.rawInput ?? []),
        playlistId: task.playlistId ?? '',
        sourceLocalPlaylistId: task.sourceLocalPlaylistId ?? null,
      });
    },

    /** 按 id 查询单条任务（不存在返回 null） */
    getTask(id: string): SyncTaskRecord | null {
      const row = db.prepare('SELECT * FROM sync_tasks WHERE id = ?').get(id) as
        | TaskRow
        | undefined;
      if (!row) return null;
      return rowToTask(row);
    },

    /**
     * 按创建时间倒序返回全部任务：
     * 精确时间戳优先（新任务），缺失的旧数据（0）以 created_at 兜底排后。
     */
    listTasks(): SyncTaskRecord[] {
      const rows = db
        .prepare('SELECT * FROM sync_tasks ORDER BY created_at_ms DESC, created_at DESC')
        .all() as TaskRow[];
      return rows.map(rowToTask);
    },

    /** 删除单条任务（明细行表显式删除：better-sqlite3 默认不开启外键级联） */
    removeTask(id: string): void {
      withTransaction(db, () => {
        db.prepare('DELETE FROM sync_task_items WHERE task_id = ?').run(id);
        db.prepare('DELETE FROM sync_tasks WHERE id = ?').run(id);
      });
    },

    /** 清空全部任务 */
    clearTasks(): void {
      withTransaction(db, () => {
        db.prepare('DELETE FROM sync_task_items').run();
        db.prepare('DELETE FROM sync_tasks').run();
      });
    },

    /** 把「running」残留状态（上次异常退出）归为 interrupted，并写入中断原因 */
    finalizeInterrupted(): number {
      return this.finalizeStaleRunning(new Set());
    },

    /**
     * 把 running 且不在活跃任务集合中的记录归为 interrupted：
     * - 应用启动时调用（activeTaskIds 为空 = 全部归因）；
     * - 同步历史读取时调用（排除正在执行/等待确认的任务，只归因「终态写回丢失」的残留，
     *   覆盖渲染进程 reload 后主进程不重启、finalizeInterrupted 不再执行的场景）。
     */
    finalizeStaleRunning(activeTaskIds: ReadonlySet<string>): number {
      const staleIds = (
        db
          .prepare('SELECT id FROM sync_tasks WHERE status = ?')
          .all('running') as Array<{ id: string }>
      )
        .map((row) => row.id)
        .filter((id) => !activeTaskIds.has(id));
      if (staleIds.length === 0) return 0;
      const placeholders = staleIds.map(() => '?').join(',');
      const result = db
        .prepare(
          `UPDATE sync_tasks
             SET status = 'interrupted',
                 failed_detail = CASE
                   WHEN failed_detail = '[]' THEN ?
                   ELSE failed_detail
                 END
           WHERE id IN (${placeholders})`,
        )
        .run(JSON.stringify(INTERRUPTED_DETAIL), ...staleIds);
      return result.changes;
    },
  };

  function rowToTask(row: TaskRow): SyncTaskRecord {
    return {
      id: row.id,
      name: row.name,
      targetPlatform: row.target_platform,
      source: row.source,
      status: row.status,
      total: row.total,
      added: row.added,
      failed: row.failed,
      createdAt: row.created_at,
      createdAtMs: row.created_at_ms,
      progress: row.progress,
      failedDetail: parseStringArray(row.failed_detail),
      detail: loadDetail(row.id, row.detail),
      rawInput: parseRawInput(row.raw_input),
      playlistId: row.playlist_id || undefined,
      sourceLocalPlaylistId: row.source_local_playlist_id || undefined,
    };
  }
}

export type SyncHistoryStore = ReturnType<typeof createSyncHistoryStore>;
