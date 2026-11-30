import { resolveAdapter, getPlatform } from './platformRegistry';
import { createPlaylistCacheService } from './playlistCacheService';
import { createEncyclopediaService } from './encyclopediaService';
import { createSongDetailService } from './songDetailService';
import { getDatabase } from './appDatabase';

/**
 * 主进程共享服务单例：index.ts 与各 IPC 域模块共用的实例统一在此创建，
 * 避免「谁先 import 谁创建」的隐式依赖。
 */

/** 歌单缓存服务：缓存兜底 + 后台重新验证（逐行 diff 更新）+ 单飞 + 手动刷新限流 */
export const playlistCache = createPlaylistCacheService(getDatabase().playlistCache);

/** 歌单缓存存储（IPC 层就地失效缓存用） */
export const playlistCacheStore = getDatabase().playlistCache;

/** 实体面板服务：映射缓存 → 搜索 → 消歧打分 → 详情（失败静默降级） */
export const encyclopediaService = createEncyclopediaService({
  store: getDatabase().encyclopedia,
  resolveAdapter,
  getCredential: (platform) => getPlatform(platform).getCredential(),
});

/** 歌曲详情补充：歌词/发行时间/平台跳转（失败静默返回 null） */
export const songDetailService = createSongDetailService({
  resolveAdapter,
  getCredential: (platform) => getPlatform(platform).getCredential(),
});
