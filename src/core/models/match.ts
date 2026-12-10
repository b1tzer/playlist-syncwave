export interface CandidateSong {
  /** 平台歌曲 ID */
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  /** 歌曲风格（流派），平台搜索结果提供；缺失时为 undefined */
  genre?: string;
}

export interface MatchQuery {
  title: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  /**
   * 来源歌曲的 ISRC（国际标准录音编码）：有则带上，缺失留空，不虚构。
   * 同步到支持 `isrc:` 精确搜索的目标（如 Spotify）时先试 ISRC 精确命中，
   * 无命中再回落到标题+歌手流程。
   */
  isrc?: string;
  /** 字段顺序歧义时的备选候选；主候选无匹配时逐个搜索验证 */
  alternatives?: Array<{ title: string; artist?: string }>;
}

export interface MatchResult {
  candidate: CandidateSong;
  /** 0~1 的匹配得分 */
  score: number;
  /** 是否达到可接受阈值 */
  matched: boolean;
  /** 命中的匹配因子，便于调试与展示 */
  reasons: string[];
}

export interface MatchOptions {
  /** 接受阈值，默认 0.6 */
  threshold?: number;
}
