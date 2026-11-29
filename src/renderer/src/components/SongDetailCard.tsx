import { useEffect, useMemo, useState } from 'react';
import type { EncyclopediaKind } from '@core/models/encyclopedia';
import type { SongDetailData } from '@core/models/songDetail';
import { useI18n } from '../i18n';
import { formatDuration } from '../sync/helpers';
import CoverImage from './CoverImage';
import {
  ArtistLinks,
  EncyclopediaLink,
  SourceBar,
  type EncyclopediaTarget,
} from './encyclopediaUi';

/** LRC/文本歌词 → 展示行：剥离时间戳、去空行（副歌重复行保留，忠实原文） */
export function lyricsLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) =>
      line
        .replace(/\[\d{1,2}:\d{2}([.:]\d{1,3})?\]/g, '')
        .replace(/\[(ti|ar|al|by|offset):[^\]]*\]/gi, '')
        .trim(),
    )
    .filter((line) => line.length > 0);
}

const LYRICS_PREVIEW_LINES = 6;

/** 歌曲详情卡：身份信息本地即时渲染，歌词/发行时间异步补充（失败静默保持本地信息） */
export default function SongDetailCard({
  target,
  onNavigate,
}: {
  target: Extract<EncyclopediaTarget, { type: 'song' }>;
  onNavigate?: (next: EncyclopediaTarget) => void;
}) {
  const { t } = useI18n();
  const [detail, setDetail] = useState<SongDetailData | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!target.platform) return;
    let cancelled = false;
    window.electronAPI.songDetail
      .lookup({
        platform: target.platform,
        // 本地歌单歌曲 id 是歌单内序号，平台详情查询用原始平台歌曲 id
        songId: target.song.sourceSongId ?? target.song.id,
        identifiers: target.song.identifiers,
        title: target.song.title,
        artist: target.song.artist,
      })
      .then((data) => {
        if (!cancelled && data) setDetail(data);
      })
      .catch(() => {
        // 补充信息失败静默：详情卡保持本地身份信息
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  /** 详情卡内点歌手/专辑 → 面板原地切换为百科查询（与列表点击行为一致） */
  const openEntity = (
    kind: EncyclopediaKind,
    name: string,
    opts: { id?: string; albumId?: string; albumMid?: string; singerIndex?: number },
  ): void => {
    if (!target.platform || !target.encyclopedia) return;
    onNavigate?.({
      type: 'encyclopedia',
      platform: target.platform,
      platformName: target.platformName ?? '',
      kind,
      name,
      id: opts.id,
      albumId: opts.albumId,
      albumMid: opts.albumMid,
      song: target.song,
      singerIndex: opts.singerIndex,
    });
  };

  // 歌词剥离时间戳按 detail 缓存：展开/收起等重渲染不重复处理全文
  const lines = useMemo(() => (detail?.lyrics ? lyricsLines(detail.lyrics) : []), [detail]);
  const overflow = lines.length > LYRICS_PREVIEW_LINES;
  const visible = expanded ? lines : lines.slice(0, LYRICS_PREVIEW_LINES);

  return (
    <div>
      <p className="pb-1 font-label-sm text-label-sm text-outline">
        {t('encyclopedia.songDetail')}
      </p>
      <div className="flex items-start gap-3">
        <CoverImage
          src={target.song.coverUrl}
          alt={target.song.title}
          size="lg"
          fallbackIcon="music_note"
        />
        <div className="min-w-0 flex-1">
          <p className="break-words font-body-md text-body-md font-semibold text-on-surface">
            {target.song.title}
          </p>
        </div>
      </div>
      {target.song.artist && (
        <p className="mt-3 font-body-sm text-body-sm text-on-surface-variant">
          <span className="text-on-surface">{t('encyclopedia.artist')}：</span>
          <ArtistLinks
            artist={target.song.artist}
            singerIds={target.song.identifiers?.singerIds}
            clickable={target.encyclopedia === true}
            onOpen={(_e, part, idx, singerId) =>
              openEntity('singer', part, { id: singerId, singerIndex: idx })
            }
          />
        </p>
      )}
      {target.song.album && (
        <p className="mt-1 font-body-sm text-body-sm text-on-surface-variant">
          <span className="text-on-surface">{t('encyclopedia.albumLabel')}：</span>
          {target.encyclopedia === true ? (
            <EncyclopediaLink
              label={target.song.album}
              onOpen={() =>
                openEntity('album', target.song.album!, {
                  albumId: target.song.identifiers?.albumId,
                  albumMid: target.song.identifiers?.albumMid,
                })
              }
            />
          ) : (
            target.song.album
          )}
        </p>
      )}
      {target.song.durationMs !== undefined && (
        <p className="mt-1 font-body-sm text-body-sm text-on-surface-variant">
          <span className="text-on-surface">{t('encyclopedia.duration')}：</span>
          {formatDuration(target.song.durationMs)}
        </p>
      )}
      {detail?.releaseDate && (
        <p className="mt-1 font-body-sm text-body-sm text-on-surface-variant">
          <span className="text-on-surface">{t('encyclopedia.releaseDate')}：</span>
          {detail.releaseDate}
        </p>
      )}
      {lines.length > 0 && (
        <div className="mt-3 border-t border-outline-variant pt-2">
          <p className="pb-1 flex items-center gap-1 font-label-sm text-label-sm text-outline">
            <span className="material-symbols-outlined text-sm">lyrics</span>
            {t('encyclopedia.lyrics')}
          </p>
          {/* 歌词独立排版：12px 小字号 + 宽行距，固定高度内部滚动 */}
          <div className="max-h-56 space-y-1 overflow-y-auto pr-1 text-xs leading-6 text-on-surface-variant">
            {visible.map((line, idx) => (
              <p key={`${idx}-${line}`} className="break-words">
                {line}
              </p>
            ))}
          </div>
          {overflow && (
            <button
              type="button"
              aria-label={
                expanded ? t('encyclopedia.collapseLyrics') : t('encyclopedia.expandLyrics')
              }
              onClick={() => setExpanded((v) => !v)}
              className="mt-1.5 flex w-full items-center justify-center rounded-md py-0.5 text-primary transition-colors hover:bg-primary/10"
            >
              <span className="material-symbols-outlined text-base">
                {expanded ? 'expand_less' : 'expand_more'}
              </span>
            </button>
          )}
        </div>
      )}
      {/* 底部来源栏：平台 logo 需平台 id（此前误传图标名导致 logo 缺失） */}
      <SourceBar
        platformId={target.platform ?? 'local'}
        platformName={target.platformName}
        sourceUrl={detail?.webUrl}
      />
    </div>
  );
}
