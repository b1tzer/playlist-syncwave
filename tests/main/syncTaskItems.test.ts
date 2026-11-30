import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { createSyncHistoryStore } from '../../src/main/syncHistoryStore';
import { runMigrations } from '../../src/main/migrations';
import type { SyncItemResult, SyncTaskRecord } from '@core/models/sync';

function makeItem(overrides: Partial<SyncItemResult> = {}): SyncItemResult {
  return {
    index: 0,
    query: { title: '晴天', artist: '周杰伦' },
    status: 'matched',
    songId: '1',
    ...overrides,
  };
}

function makeTask(overrides: Partial<SyncTaskRecord> = {}): SyncTaskRecord {
  return {
    id: 'task-1',
    name: '测试歌单',
    targetPlatform: 'netease',
    source: '文本导入',
    status: 'running',
    total: 2,
    added: 0,
    failed: 0,
    createdAt: '2026-11-24T10:00:00.000Z',
    createdAtMs: 1764043200000,
    progress: 0,
    failedDetail: [],
    detail: [makeItem({ index: 0 }), makeItem({ index: 1, status: 'failed', reason: 'no-match' })],
    rawInput: [{ title: '晴天', artist: '周杰伦' }, { title: 'A' }],
    ...overrides,
  };
}

describe('sync_task_items — 明细行表', () => {
  let store: ReturnType<typeof createSyncHistoryStore>;
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    store = createSyncHistoryStore(db);
  });

  it('upsertTask：行表全量替换，读回与 detail 数组一致（含 matchedSong/query 往返）', () => {
    const task = makeTask({
      detail: [
        makeItem({ index: 0, matchedSong: { title: '晴天', artist: '周杰伦', album: '叶惠美' } }),
        makeItem({ index: 1, query: { title: 'A', artist: '' }, status: 'skipped' }),
      ],
    });
    store.upsertTask(task);
    const loaded = store.getTask('task-1');
    expect(loaded?.detail).toEqual(task.detail);
    expect(loaded?.detail[0].matchedSong).toEqual({ title: '晴天', artist: '周杰伦', album: '叶惠美' });
  });

  it('upsertTaskItem：单行覆盖（不重写 JSON 列），读回合并后明细', () => {
    store.upsertTask(makeTask({ detail: [makeItem({ index: 0 })] }));
    // 逐首高频路径：只写行表一行
    store.upsertTaskItem('task-1', makeItem({ index: 0, status: 'failed', reason: 'no-match' }));
    store.upsertTaskItem('task-1', makeItem({ index: 1, status: 'matched', songId: '2' }));
    const loaded = store.getTask('task-1');
    expect(loaded?.detail).toHaveLength(2);
    expect(loaded?.detail[0]).toMatchObject({ index: 0, status: 'failed', reason: 'no-match' });
    expect(loaded?.detail[1]).toMatchObject({ index: 1, status: 'matched', songId: '2' });
    // detail JSON 列未被逐首路径改写
    const row = db.prepare('SELECT detail FROM sync_tasks WHERE id = ?').get('task-1') as {
      detail: string;
    };
    expect(JSON.parse(row.detail)).toHaveLength(1);
  });

  it('updateTaskFields：只更新主行标量，不动行表', () => {
    store.upsertTask(makeTask({ detail: [makeItem({ index: 0 })] }));
    store.upsertTaskItem('task-1', makeItem({ index: 1, status: 'matched' }));
    store.updateTaskFields(
      makeTask({ progress: 0.5, status: 'running', detail: [makeItem({ index: 0 })] }),
    );
    const loaded = store.getTask('task-1');
    expect(loaded?.progress).toBe(0.5);
    // 行表仍是两行（未被 updateTaskFields 覆盖）
    expect(loaded?.detail).toHaveLength(2);
  });

  it('v15 回填：旧库 detail JSON 无行表时，迁移后行表数据可用且一致', () => {
    const legacy = new Database(':memory:');
    legacy.exec(`
CREATE TABLE sync_tasks (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, target_platform TEXT NOT NULL,
  source TEXT NOT NULL, status TEXT NOT NULL, total INTEGER NOT NULL,
  added INTEGER NOT NULL, failed INTEGER NOT NULL, created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL DEFAULT 0, progress REAL NOT NULL,
  failed_detail TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '[]',
  raw_input TEXT NOT NULL DEFAULT '[]', playlist_id TEXT NOT NULL DEFAULT '',
  source_local_playlist_id TEXT
);
INSERT INTO sync_tasks
  (id, name, target_platform, source, status, total, added, failed, created_at, progress, failed_detail, detail, raw_input)
VALUES ('old', '旧任务', 'netease', 'text-import', 'done', 2, 1, 1, '2026-11-01', 1, '[]',
  '[{"index":0,"query":{"title":"晴天","artist":"周杰伦"},"status":"matched","songId":"1"},{"index":1,"query":{"title":"A"},"status":"failed","reason":"no-match"}]',
  '[]');
`);
    runMigrations(legacy);
    const migrated = createSyncHistoryStore(legacy);
    const task = migrated.getTask('old');
    expect(task?.detail).toHaveLength(2);
    expect(task?.detail[0]).toMatchObject({ index: 0, status: 'matched', songId: '1' });
    expect(task?.detail[1]).toMatchObject({ index: 1, status: 'failed', reason: 'no-match' });
    const itemRows = legacy
      .prepare('SELECT COUNT(*) AS c FROM sync_task_items WHERE task_id = ?')
      .get('old') as { c: number };
    expect(itemRows.c).toBe(2);
    legacy.close();
  });

  it('removeTask / clearTasks：行表随之清理', () => {
    store.upsertTask(makeTask({ id: 'a' }));
    store.upsertTask(makeTask({ id: 'b' }));
    const itemCount = () =>
      (db.prepare('SELECT COUNT(*) AS c FROM sync_task_items').get() as { c: number }).c;
    expect(itemCount()).toBe(4);
    store.removeTask('a');
    expect(itemCount()).toBe(2);
    store.clearTasks();
    expect(itemCount()).toBe(0);
    expect(store.listTasks()).toHaveLength(0);
  });

  it('无行表的空明细任务：读回 detail 为空数组（JSON 列兜底）', () => {
    store.upsertTask(makeTask({ detail: [] }));
    expect(store.getTask('task-1')?.detail).toEqual([]);
  });
});
