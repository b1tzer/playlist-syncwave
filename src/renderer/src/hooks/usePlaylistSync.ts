import { useState } from 'react';
import type { PlatformMeta, PlatformPlaylist } from '@core/models/platform';
import type { MatchQuery } from '@core/models/match';
import { createRendererLogger } from '../logging/rendererLogger';
import { songDupKey } from '../sync/helpers';
import type { TranslateFn } from './usePlaylistData';
import { notify } from '../components/toast';

const log = createRendererLogger('renderer.playlist-sync');

export interface UsePlaylistSyncArgs {
  /** 来源平台 id（当前歌单页平台） */
  sourcePlatform: string;
  playlists: PlatformPlaylist[];
  /** 已连接平台（含目标候选） */
  platforms: PlatformMeta[];
  /** 交互互斥：同步进行中 / 已有待确认会话时不允许再发起 */
  locked: boolean;
  /** 发起单个同步任务（useSyncRunner 的 run） */
  run: (args: {
    targetPlatform: string;
    queries: MatchQuery[];
    name: string;
    source: string;
    sourceLocalPlaylistId?: string;
    /** 优先尝试服务端导入（仅目标平台支持时生效）：失败自动回落本地匹配 */
    serverImport?: boolean;
    /** 来源歌单分享链接：目标支持链接导入（如酷狗）时优先走链接导入 */
    sourcePlaylistUrl?: string;
  }) => void | Promise<void>;
  t: TranslateFn;
}

/**
 * 跨平台歌单同步编排（原内联在 PlaylistSection）：
 * 多选 = 每个歌单各自同步（并行准备歌曲 + 幂等保存本地快照，随后并发发起独立任务），
 * 空歌单/拉取失败的歌单跳过并计数提示。
 */
export function usePlaylistSync(args: UsePlaylistSyncArgs) {
  const { sourcePlatform, playlists, platforms, locked, run, t } = args;
  /** gathering 为拉取源歌单歌曲阶段（按钮/菜单置灰用） */
  const [gathering, setGathering] = useState(false);

  /**
   * 把所选歌单的歌曲同步到目标平台。
   * syncIds 由右键菜单构建时固化传入：点击菜单项时 state 里的 selectedIds 可能与右键时刻
   * 不一致（右键未选中行会异步变为唯一选中），读 state 会把同步范围算成空集。
   */
  const handleSyncTo = async (targetPlatform: string, syncIds: Set<string>) => {
    const selected = playlists.filter((p) => syncIds.has(p.id));
    if (selected.length === 0) {
      notify('error', t('playlist.syncNoSelection'));
      return;
    }
    if (gathering || locked) return;
    const targetMeta = platforms.find((p) => p.id === targetPlatform);
    if (!targetMeta) {
      notify('error', t('playlist.targetNotLoggedIn', { platform: targetPlatform }));
      return;
    }
    log.info('playlist.sync-to', '从歌单发起跨平台同步', {
      sourcePlatform,
      targetPlatform,
      playlistIds: selected.map((p) => p.id),
    });
    setGathering(true);
    try {
      // 多选 = 每个歌单各自同步（各建各的目标歌单），不合并：
      // 并行准备（拉歌曲 + 幂等保存本地快照），空歌单/拉取失败跳过，随后并发发起独立任务
      let skippedEmpty = 0;
      let skippedFailed = 0;
      const prepared = (
        await Promise.all(
          selected.map(
            async (
              p,
            ): Promise<{
              name: string;
              queries: MatchQuery[];
              localId?: string;
              sourceUrl?: string;
            } | null> => {
              try {
                const res = await window.electronAPI.platforms.playlistSongs(sourcePlatform, p.id);
                const seen = new Set<string>();
                const queries: MatchQuery[] = [];
                for (const s of res.data) {
                  const key = songDupKey(s);
                  if (seen.has(key)) continue;
                  seen.add(key);
                  queries.push({
                    title: s.title,
                    artist: s.artist,
                    isrc: s.identifiers?.isrc,
                  });
                }
                if (queries.length === 0) {
                  skippedEmpty += 1;
                  log.info('playlist.sync-skip-empty', '空歌单跳过同步', {
                    platform: sourcePlatform,
                    playlistId: p.id,
                  });
                  return null;
                }
                // 保存本地快照（幂等）：登记来源关系，建单成功后经 sourceLocalPlaylistId
                // 登记「本地 → 目标平台」关系，平台 → 平台链路闭环；
                // 保存失败不阻塞同步（降级为无关系记录的一次性同步）
                let localId: string | undefined;
                try {
                  const saved = await window.electronAPI.localPlaylists.importPlatformPlaylist(
                    sourcePlatform,
                    p,
                  );
                  if (saved) localId = saved.playlist.id;
                } catch (e) {
                  log.warn('playlist.sync-snapshot-failed', '保存本地快照失败，按无关系记录同步', {
                    platform: sourcePlatform,
                    playlistId: p.id,
                    error: e instanceof Error ? e.message : String(e),
                  });
                }
                return { name: p.name, queries, localId, sourceUrl: p.webUrl };
              } catch (e) {
                skippedFailed += 1;
                log.error('playlist.sync-gather-failed', '拉取歌单歌曲失败，该歌单跳过', e, {
                  sourcePlatform,
                  playlistId: p.id,
                });
                return null;
              }
            },
          ),
        )
      ).filter(
        (
          x,
        ): x is { name: string; queries: MatchQuery[]; localId?: string; sourceUrl?: string } =>
          x !== null,
      );

      if (prepared.length === 0) {
        notify(
          'error',
          skippedFailed > 0 ? t('playlist.fetchSongsFailed') : t('playlist.emptySyncSource'),
        );
        return;
      }
      if (skippedEmpty > 0 || skippedFailed > 0) {
        notify(
          'error',
          t('playlist.syncSkippedCount', { empty: skippedEmpty, failed: skippedFailed }),
        );
      }
      // 每个歌单独立任务（各建各的歌单）；useSyncRunner 内部并发计数，
      // 待确认会话按先到先弹排队，其余可从同步历史「去确认」恢复
      for (const item of prepared) {
        // 酷狗链接导入：源歌单是网易云/QQ 且有分享链接时，优先走酷狗服务端
        // 链接导入建单（失败自动回落本地逐首搜索）；其余情况行为与原来完全一致
        const useLinkImport =
          targetPlatform === 'kugou' &&
          (sourcePlatform === 'netease' || sourcePlatform === 'qq') &&
          Boolean(item.sourceUrl);
        void run({
          targetPlatform,
          queries: item.queries,
          name: item.name,
          // 携带来源平台 id：同步历史展示「A 平台 → B 平台」，而非笼统的「歌单导入」
          source: `playlist-import:${sourcePlatform}`,
          sourceLocalPlaylistId: item.localId,
          ...(useLinkImport
            ? { serverImport: true, sourcePlaylistUrl: item.sourceUrl }
            : {}),
        });
      }
    } catch (e) {
      log.error('playlist.sync-gather-failed', '拉取歌单歌曲失败', e, {
        sourcePlatform,
      });
      notify('error', t('playlist.fetchSongsFailed'));
    } finally {
      setGathering(false);
    }
  };

  return { gathering, handleSyncTo };
}
