import { describe, expect, it } from 'vitest';
import { isrcMatches, normalizeIsrc } from '@core/matcher/isrc';

describe('ISRC 归一化与比对', () => {
  it('标准 12 位编码原样通过（大写）', () => {
    expect(normalizeIsrc('TWA531234567')).toBe('TWA531234567');
    expect(normalizeIsrc('USRC17607839')).toBe('USRC17607839');
  });

  it('小写与连字符/空格写法归一化为同一编码', () => {
    expect(normalizeIsrc('us-rc1-76-07839')).toBe('USRC17607839');
    expect(normalizeIsrc('tw a53 12 34567')).toBe('TWA531234567');
  });

  it('长度不对或含非法字符视为无 ISRC', () => {
    expect(normalizeIsrc('USRC1234567')).toBeUndefined(); // 11 位，缺一位
    expect(normalizeIsrc('USRC176078390')).toBeUndefined(); // 13 位
    expect(normalizeIsrc('12-3456789012')).toBeUndefined(); // 国家码须为字母
    expect(normalizeIsrc('')).toBeUndefined();
    expect(normalizeIsrc(undefined)).toBeUndefined();
    expect(normalizeIsrc(null)).toBeUndefined();
  });

  it('比对：大小写/分隔符不敏感才算同一录音', () => {
    expect(isrcMatches('TWA531234567', 'twa53-12-34567')).toBe(true);
    expect(isrcMatches('USRC17607839', 'USRC17607839')).toBe(true);
  });

  it('比对：编码不同或任一不合法即不等', () => {
    expect(isrcMatches('TWA531234567', 'USRC17607839')).toBe(false);
    expect(isrcMatches('TWA531234567', undefined)).toBe(false);
    expect(isrcMatches('USRC1234567', 'USRC1234567')).toBe(false); // 11 位非法，不宽松匹配
  });
});
