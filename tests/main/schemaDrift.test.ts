import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/main/migrations';
import { createSyncHistoryStore } from '../../src/main/syncHistoryStore';
import { createSettingsStore } from '../../src/main/settingsStore';
import { createMappingStore } from '../../src/main/mappingStore';
import { createPlaylistCacheStore } from '../../src/main/playlistCacheStore';
import { createLocalPlaylistStore } from '../../src/main/localPlaylistStore';
import { createEncyclopediaStore } from '../../src/main/encyclopediaStore';

/**
 * schema 双轨漂移检测：
 * 表结构定义分散在「各 Store 最新 DDL」（新用户建表）与「migrations.ts 增量补丁」
 * （老用户演进）两处。本测试把两条路径跑到终点后对比最终 schema——
 * 不一致即说明某次迁移的补丁与 Store DDL 漂移，改表结构时必须在两处同步修改。
 */

type ColumnShape = { name: string; type: string; notnull: number; dflt: string | null };

/** 业务表结构快照：表名 → 按列名排序的列形状（忽略物理列顺序，迁移补列总在尾部） */
function snapshotSchema(db: Database.Database): Record<string, ColumnShape[]> {
  const tables = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);
  const out: Record<string, ColumnShape[]> = {};
  for (const table of tables) {
    const cols = (db.pragma(`table_info(${table})`) as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>).map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value }));
    out[table] = cols.sort((a, b) => a.name.localeCompare(b.name));
  }
  return out;
}

/** 各 Store 建表（与 appDatabase.getDatabase 相同的顺序无关集合） */
function createAllStores(db: Database.Database): void {
  createSyncHistoryStore(db);
  createSettingsStore(db);
  createMappingStore(db);
  createPlaylistCacheStore(db);
  createLocalPlaylistStore(db);
  createEncyclopediaStore(db);
}

/** 模拟发布前最老的内测库形态：迁移链 v6~v14 的全部补丁路径都被覆盖 */
function createOldestLegacyDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
CREATE TABLE sync_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  target_platform TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  total INTEGER NOT NULL,
  added INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  progress REAL NOT NULL,
  failed_detail TEXT NOT NULL
);
-- 基线会 DROP 重建：旧缓存表（任意旧形态）
CREATE TABLE playlist_cache (
  platform TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  song_count INTEGER,
  PRIMARY KEY (platform, id)
);
CREATE TABLE local_playlists (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE local_playlist_songs (
  playlist_id TEXT NOT NULL REFERENCES local_playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '', album TEXT, duration_ms INTEGER,
  PRIMARY KEY (playlist_id, position)
);
CREATE TABLE playlist_song_cache (
  platform TEXT NOT NULL,
  playlist_id TEXT NOT NULL,
  song_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT,
  cover_url TEXT,
  duration_ms INTEGER,
  genre TEXT,
  PRIMARY KEY (platform, playlist_id, song_id)
);
`);
  return db;
}

describe('schema 漂移检测 — 迁移链与 Store DDL 终点一致', () => {
  it('旧库（完整迁移链 + Store DDL）与全新库（Store DDL）最终 schema 完全一致', () => {
    // 路径 A：全新库（新用户）
    const fresh = new Database(':memory:');
    runMigrations(fresh);
    createAllStores(fresh);
    const freshSchema = snapshotSchema(fresh);

    // 路径 B：最老内测库（老用户升级）
    const legacy = createOldestLegacyDb();
    runMigrations(legacy);
    createAllStores(legacy);
    const legacySchema = snapshotSchema(legacy);

    expect(Object.keys(legacySchema).sort()).toEqual(Object.keys(freshSchema).sort());

    for (const table of Object.keys(freshSchema)) {
      // 逐表对比给出可读的失败信息（哪个表哪一列漂移）
      expect(legacySchema[table], `表 ${table} 的列形状在两路径间漂移`).toEqual(
        freshSchema[table],
      );
    }

    fresh.close();
    legacy.close();
  });

  it('中途版本库（迁移链从既有版本续跑）与全新库最终 schema 一致', () => {
    // 模拟停在 v13 的存量库：全部业务表已是当时最新结构，回退 v14/v15 的效果
    // （schema_migrations 记录钉在 13、role 列删掉、明细行表删掉），
    // 再跑迁移让 v14/v15 补丁真实执行一次。
    const v13db = new Database(':memory:');
    runMigrations(v13db);
    createAllStores(v13db);
    v13db.exec(`
DELETE FROM schema_migrations WHERE version >= 14;
ALTER TABLE local_playlist_sources DROP COLUMN role;
DROP TABLE sync_task_items;
`);
    runMigrations(v13db);
    createAllStores(v13db);

    const fresh = new Database(':memory:');
    runMigrations(fresh);
    createAllStores(fresh);

    expect(snapshotSchema(v13db)).toEqual(snapshotSchema(fresh));
    v13db.close();
    fresh.close();
  });
});
