import type { PlatformPlaylist, PlatformSong } from '@core/models/platform';
import type { SqliteDb } from './sqlite';

interface PlaylistRow {
  id: string;
  name: string;
  /** 平台未提供歌曲数时为 NULL（如 Apple Music 资料库歌单） */
  song_count: number | null;
  cover_url: string | null;
  web_url: string | null;
  app_url: string | null;
  updated_at: number;
}

interface SongRow {
  song_id: string;
  title: string;
  artist: string;
  album: string | null;
  cover_url: string | null;
  duration_ms: number | null;
  genre: string | null;
  identifiers: string | null;
}

/** 宽容解析 JSON 列（损坏/空值回退 undefined，不阻塞缓存读取） */
function parseIdentifiers(raw: string | null): PlatformSong['identifiers'] {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PlatformSong['identifiers'];
    }
  } catch {
    // 损坏数据按缺失处理
  }
  return undefined;
}

/**
 * 歌单列表与歌单歌曲的本地缓存存储（SQLite，整单替换写入）。
 * 缓存永不清空：失效操作只标记过期（updated_at 置 0），数据保留供兜底展示，
 * 下次读取先返回缓存、后台重新验证后覆盖更新。
 */
export function createPlaylistCacheStore(db: SqliteDb) {
  db.exec(`
CREATE TABLE IF NOT EXISTS playlist_cache_schema (
  scope TEXT NOT NULL PRIMARY KEY,
  version INTEGER NOT NULL
);
-- 清理早期版本残留的全局作用域行（现按 platform 隔离）
DELETE FROM playlist_cache_schema WHERE scope NOT LIKE '%:%';
CREATE TABLE IF NOT EXISTS playlist_cache (
  platform TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  song_count INTEGER,
  cover_url TEXT,
  web_url TEXT,
  app_url TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (platform, id)
);
CREATE TABLE IF NOT EXISTS playlist_song_cache (
  platform TEXT NOT NULL,
  playlist_id TEXT NOT NULL,
  song_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT,
  cover_url TEXT,
  duration_ms INTEGER,
  genre TEXT,
  identifiers TEXT,
  PRIMARY KEY (platform, playlist_id, song_id)
);
CREATE TABLE IF NOT EXISTS playlist_song_meta (
  platform TEXT NOT NULL,
  playlist_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (platform, playlist_id)
);
`);

  /** 缓存 schema 版本是否匹配；不匹配视为过期（数据仍兜底返回，立即重新验证覆盖） */
  function schemaMatches(scope: string, version: number): boolean {
    const row = db
      .prepare('SELECT version FROM playlist_cache_schema WHERE scope = ?')
      .get(scope) as { version: number } | undefined;
    return row !== undefined && row.version === version;
  }

  function setSchemaVersion(scope: string, version: number): void {
    db.prepare(
      `INSERT INTO playlist_cache_schema (scope, version) VALUES (?, ?)
       ON CONFLICT(scope) DO UPDATE SET version = excluded.version`,
    ).run(scope, version);
  }

  return {
    /** 平台歌单列表缓存；无缓存返回 null。schema 版本不匹配时数据仍兜底返回（updatedAt 置 0 视为过期） */
    listPlaylists(
      platform: string,
      schemaVersion?: number,
    ): { list: PlatformPlaylist[]; updatedAt: number } | null {
      const versionMismatch =
        schemaVersion !== undefined && !schemaMatches(`playlists:${platform}`, schemaVersion);
      const rows = db
        .prepare('SELECT * FROM playlist_cache WHERE platform = ? ORDER BY rowid')
        .all(platform) as unknown as PlaylistRow[];
      if (rows.length === 0) return null;
      const updatedAt = versionMismatch
        ? 0
        : rows.reduce((max, r) => Math.max(max, r.updated_at), 0);
      return {
        list: rows.map((r) => ({
          id: r.id,
          name: r.name,
          songCount: r.song_count ?? undefined,
          coverUrl: r.cover_url ?? undefined,
          webUrl: r.web_url ?? undefined,
          appUrl: r.app_url ?? undefined,
        })),
        updatedAt,
      };
    },

    /** 整份替换某平台的歌单列表缓存（有更新才调用；服务层判断无变化时只 touch） */
    savePlaylists(
      platform: string,
      list: PlatformPlaylist[],
      now: number,
      schemaVersion?: number,
    ): void {
      if (schemaVersion !== undefined) setSchemaVersion(`playlists:${platform}`, schemaVersion);
      db.prepare('DELETE FROM playlist_cache WHERE platform = ?').run(platform);
      const insert = db.prepare(
        `INSERT INTO playlist_cache
          (platform, id, name, song_count, cover_url, web_url, app_url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const p of list) {
        insert.run(
          platform,
          p.id,
          p.name,
          // 平台未提供歌曲数时存 NULL（better-sqlite3 不绑定 undefined）
          p.songCount ?? null,
          p.coverUrl ?? null,
          p.webUrl ?? null,
          p.appUrl ?? null,
          now,
        );
      }
    },

    /** 重命名后就地同步缓存中的歌单名（数据更新而非清空，避免旧名兜底闪回） */
    updatePlaylistName(platform: string, playlistId: string, name: string): void {
      db.prepare('UPDATE playlist_cache SET name = ? WHERE platform = ? AND id = ?').run(
        name,
        platform,
        playlistId,
      );
    },

    /** 删除歌单后同步移除缓存行（业务数据变更，非缓存清空） */
    removePlaylist(platform: string, playlistId: string): void {
      db.prepare('DELETE FROM playlist_cache WHERE platform = ? AND id = ?').run(
        platform,
        playlistId,
      );
    },

    /** 标记平台全部歌单列表缓存过期（数据保留，下次读取先兜底再后台重新验证） */
    markStalePlaylists(platform: string): void {
      db.prepare('UPDATE playlist_cache SET updated_at = 0 WHERE platform = ?').run(platform);
    },

    /** 歌单歌曲缓存；无缓存返回 null。schema 版本不匹配时数据仍兜底返回（updatedAt 置 0 视为过期） */
    listSongs(
      platform: string,
      playlistId: string,
      schemaVersion?: number,
    ): { songs: PlatformSong[]; updatedAt: number } | null {
      const versionMismatch =
        schemaVersion !== undefined && !schemaMatches(`songs:${platform}`, schemaVersion);
      const rows = db
        .prepare(
          'SELECT * FROM playlist_song_cache WHERE platform = ? AND playlist_id = ? ORDER BY rowid',
        )
        .all(platform, playlistId) as unknown as SongRow[];
      if (rows.length === 0) return null;
      const meta = db
        .prepare('SELECT updated_at FROM playlist_song_meta WHERE platform = ? AND playlist_id = ?')
        .get(platform, playlistId) as { updated_at: number } | undefined;
      const updatedAt = versionMismatch ? 0 : (meta?.updated_at ?? 0);
      return {
        songs: rows.map((r) => ({
          id: r.song_id,
          title: r.title,
          artist: r.artist,
          album: r.album ?? undefined,
          coverUrl: r.cover_url ?? undefined,
          durationMs: r.duration_ms ?? undefined,
          genre: r.genre ?? undefined,
          identifiers: parseIdentifiers(r.identifiers),
        })),
        updatedAt,
      };
    },

    /** 整单替换歌单歌曲缓存（先删后插，保持平台顺序；有更新才调用） */
    saveSongs(
      platform: string,
      playlistId: string,
      songs: PlatformSong[],
      now: number,
      schemaVersion?: number,
    ): void {
      if (schemaVersion !== undefined) setSchemaVersion(`songs:${platform}`, schemaVersion);
      db.prepare('DELETE FROM playlist_song_cache WHERE platform = ? AND playlist_id = ?').run(
        platform,
        playlistId,
      );
      const insert = db.prepare(
        `INSERT INTO playlist_song_cache
          (platform, playlist_id, song_id, title, artist, album, cover_url, duration_ms, genre, identifiers)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of songs) {
        insert.run(
          platform,
          playlistId,
          s.id,
          s.title,
          s.artist,
          s.album ?? null,
          s.coverUrl ?? null,
          s.durationMs ?? null,
          s.genre ?? null,
          s.identifiers ? JSON.stringify(s.identifiers) : null,
        );
      }
      db.prepare(
        `INSERT INTO playlist_song_meta (platform, playlist_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(platform, playlist_id) DO UPDATE SET updated_at = excluded.updated_at`,
      ).run(platform, playlistId, now);
    },

    /** 标记歌单歌曲缓存过期（数据保留，下次读取先兜底再后台重新验证） */
    markStaleSongs(platform: string, playlistId: string): void {
      db.prepare(
        'UPDATE playlist_song_meta SET updated_at = 0 WHERE platform = ? AND playlist_id = ?',
      ).run(platform, playlistId);
    },

    /** 接口返回无变化：仅刷新歌单列表时间参数（updated_at），不动数据 */
    touchPlaylists(platform: string, now: number): void {
      db.prepare('UPDATE playlist_cache SET updated_at = ? WHERE platform = ?').run(now, platform);
    },

    /** 接口返回无变化：仅刷新歌单歌曲时间参数（updated_at），不动数据 */
    touchSongs(platform: string, playlistId: string, now: number): void {
      db.prepare(
        'UPDATE playlist_song_meta SET updated_at = ? WHERE platform = ? AND playlist_id = ?',
      ).run(now, platform, playlistId);
    },

    /**
     * 清空全部歌单/歌曲缓存与 schema 版本记录（设置页「数据」危险区操作）。
     * 与 markStale 不同：这里是物理删除，下次访问无兜底数据、直接重新拉取。
     */
    clearAll(): { playlists: number; songs: number } {
      const playlists = db.prepare('DELETE FROM playlist_cache').run().changes;
      const songs = db.prepare('DELETE FROM playlist_song_cache').run().changes;
      db.prepare('DELETE FROM playlist_song_meta').run();
      db.prepare('DELETE FROM playlist_cache_schema').run();
      return { playlists, songs };
    },
  };
}

export type PlaylistCacheStore = ReturnType<typeof createPlaylistCacheStore>;
