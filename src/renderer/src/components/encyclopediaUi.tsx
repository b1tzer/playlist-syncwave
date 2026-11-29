import type { SyntheticEvent } from 'react';
import type { PlatformSong } from '@core/models/platform';
import type { EncyclopediaKind } from '@core/models/encyclopedia';
import { useI18n } from '../i18n';
import { formatDuration } from '../sync/helpers';
import PlatformLogo from './PlatformLogo';

/** 点击目标：歌曲详情卡（本地数据）或百科查询（歌手/专辑） */
export type EncyclopediaTarget =
  | {
      type: 'song';
      song: PlatformSong;
      /** 来源平台 id：提供时详情卡异步补充歌词/发行时间 */
      platform?: string;
      platformName?: string;
      /** 来源平台是否支持百科：决定详情卡内歌手/专辑是否可点 */
      encyclopedia?: boolean;
    }
  | {
      type: 'encyclopedia';
      platform: string;
      platformName: string;
      kind: EncyclopediaKind;
      name: string;
      id?: string;
      albumId?: string;
      albumMid?: string;
      /** 点击来源歌曲（本地歌单回写纠偏映射定位用，直接传引用避免按 id 反查） */
      song?: PlatformSong;
      /** 点击的歌手在 artist 文本中的下标（与 identifiers.singerIds 对齐） */
      singerIndex?: number;
    };

/**
 * 可点击文本（歌名/歌手/专辑）：
 * 鼠标点击与键盘（Tab + Enter/Space）等价，满足键盘可达性要求。
 */
export function EncyclopediaLink({
  label,
  onOpen,
}: {
  label: string;
  onOpen: (e: SyntheticEvent<HTMLElement>) => void;
}) {
  return (
    <span
      role="button"
      tabIndex={0}
      className="encyclopedia-link"
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(e);
        }
      }}
    >
      {label}
    </span>
  );
}

/**
 * 歌手名拆分为可点击片段（列表行与详情卡共用）：
 * 「A / B / C」按 artist 文本下标与 identifiers.singerIds 对齐；
 * clickable 为 false 时纯文本展示。
 */
export function ArtistLinks({
  artist,
  singerIds,
  clickable,
  onOpen,
}: {
  artist: string;
  singerIds?: string[];
  clickable: boolean;
  onOpen: (e: SyntheticEvent<HTMLElement>, part: string, idx: number, singerId?: string) => void;
}) {
  return (
    <>
      {artist.split(' / ').map((part, idx) => (
        <span key={idx}>
          {idx > 0 && ' / '}
          {clickable && part.trim() ? (
            <EncyclopediaLink
              label={part.trim()}
              onOpen={(e) => onOpen(e, part.trim(), idx, singerIds?.[idx])}
            />
          ) : (
            part
          )}
        </span>
      ))}
    </>
  );
}

/**
 * 浮窗底部来源栏（百科内容面板与歌曲详情卡共用模板）：
 * 平台 logo + 名称固定在左下角，「在平台打开」可选放右侧。
 * platformId 必须是平台 id（如 netease），PLATFORM_LOGOS 按其取品牌 logo。
 */
export function SourceBar({
  platformId,
  platformName,
  sourceUrl,
}: {
  platformId: string;
  platformName?: string;
  sourceUrl?: string;
}) {
  const { t } = useI18n();
  if (!platformName && !sourceUrl) return null;
  return (
    <div className="mt-3 flex items-center justify-between gap-2 border-t border-outline-variant pt-2">
      {platformName && (
        <span className="flex min-w-0 items-center gap-1.5 truncate font-label-sm text-label-sm text-on-surface-variant">
          <PlatformLogo
            platform={platformId}
            name={platformName}
            icon="public"
            size="h-3.5 w-3.5"
            iconSize="text-xs"
          />
          {platformName}
        </span>
      )}
      {sourceUrl && (
        <button
          type="button"
          onClick={() => void window.electronAPI.openExternal(sourceUrl)}
          className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-label-md text-label-md text-primary transition-colors hover:bg-primary/10"
        >
          <span className="material-symbols-outlined text-sm">open_in_new</span>
          {t('encyclopedia.openInPlatform')}
        </button>
      )}
    </div>
  );
}

/** 面板曲目行：有歌曲页链接时整行可点击跳平台；否则纯展示（无 hover 误导） */
export function TrackRow({ song, idx }: { song: PlatformSong & { webUrl?: string }; idx: number }) {
  const inner = (
    <>
      <span className="w-4 shrink-0 text-right font-label-mono text-label-mono text-outline">
        {idx + 1}
      </span>
      <span className="min-w-0 flex-1 truncate text-on-surface">{song.title}</span>
      {song.durationMs !== undefined && (
        <span className="shrink-0 font-label-mono text-label-mono text-outline">
          {formatDuration(song.durationMs)}
        </span>
      )}
    </>
  );
  if (song.webUrl) {
    return (
      <button
        type="button"
        aria-label={song.artist ? `${song.title} · ${song.artist}` : song.title}
        onClick={() => void window.electronAPI.openExternal(song.webUrl!)}
        className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs leading-5 transition-colors hover:bg-surface-container-high"
      >
        {inner}
      </button>
    );
  }
  return <div className="flex items-center gap-2 px-1.5 py-1 text-xs leading-5">{inner}</div>;
}
