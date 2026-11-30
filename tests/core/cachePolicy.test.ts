import { describe, it, expect } from 'vitest';
import {
  playlistCacheSchemaVersion,
  PLAYLIST_CACHE_SCHEMA_BASE_VERSION,
  PLAYLIST_CACHE_SCHEMA_BY_PLATFORM,
} from '../../src/core/cachePolicy';

describe('cachePolicy — 缓存 schema 版本按平台', () => {
  it('未覆盖平台使用基线版本', () => {
    expect(playlistCacheSchemaVersion('netease')).toBe(PLAYLIST_CACHE_SCHEMA_BASE_VERSION);
    expect(playlistCacheSchemaVersion('qqmusic')).toBe(PLAYLIST_CACHE_SCHEMA_BASE_VERSION);
  });

  it('覆盖登记为空时行为与旧全局单值一致', () => {
    expect(PLAYLIST_CACHE_SCHEMA_BY_PLATFORM).toEqual({});
  });
});
