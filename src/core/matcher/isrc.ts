/**
 * ISRC（国际标准录音编码）归一化与比对。
 * 标准格式为 12 位：国家码 2 位 + 登记码 3 位 + 年份 2 位 + 编号 5 位，
 * 常见写法带连字符/空格（如 US-RC1-76-07839），比对前统一去掉分隔符并转大写。
 * 格式不合法（长度/字符不对）时视为无 ISRC，不虚构、不宽松匹配，避免误判。
 */

/** ISRC 归一化：合法返回 12 位大写编码，否则返回 undefined */
export function normalizeIsrc(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const normalized = value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z]{2}[A-Z0-9]{3}\d{2}\d{5}$/.test(normalized) ? normalized : undefined;
}

/** 两个 ISRC 是否为同一录音（大小写/分隔符不敏感；任一不合法即不等） */
export function isrcMatches(a: string | undefined | null, b: string | undefined | null): boolean {
  const left = normalizeIsrc(a);
  const right = normalizeIsrc(b);
  return left !== undefined && left === right;
}
