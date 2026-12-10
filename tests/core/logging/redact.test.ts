import { describe, expect, it } from 'vitest';
import { isSensitiveKey, sanitizeContext, sanitizeValue } from '@core/logging';

/**
 * 日志脱敏 - 敏感键名扩展：
 * 覆盖代码里实际出现或开发模式请求日志里可能出现的凭证/PII 键名。
 * 其中 apiKey/accessKey/privateKey 形态、bearer/skey/csrf/xsrf/otp 在
 * src 里无字面出现（酷狗注释提到 accesskey、咪咕测试用 privateKey），
 * 作为通用凭证键形防御性覆盖；其余均在 src 里有实际出处：
 * - accesskey：酷狗歌词接口（src/platforms/kugou/index.ts 注释）
 * - ticket/qrBase64/qrcode：扫码登录票据（QrLoginTicket、LoginSection）
 * - smsCode/phone/mobile：咪咕短信登录（LoginSection、migu smsLogin/sendSmsCode）
 * - msisdn：咪咕请求里加密后的手机号字段（migu params / 响应回读）
 * - verifyCode/verificationCode：短信验证码的通用键形
 * 刻意不加裸 `key`（翻译键/缓存键）、裸 `code`（业务 code）、裸 `auth`
 * （会误伤歌曲 author 字段），以下测试同时锁定这一点。
 */
describe('脱敏 - 敏感键名', () => {
  const secretCases: Array<[string, string]> = [
    ['apiKey', 'APIKEY-SECRET-1234567890'],
    ['api_key', 'APIKEY-SECRET-1234567890'],
    ['api-key', 'APIKEY-SECRET-1234567890'],
    ['accessKey', 'ACCESSKEY-SECRET-1234567890'],
    ['accesskey', 'ACCESSKEY-SECRET-1234567890'],
    ['access_key', 'ACCESSKEY-SECRET-1234567890'],
    ['privateKey', 'PRIVATEKEY-SECRET-1234567890'],
    ['private_key', 'PRIVATEKEY-SECRET-1234567890'],
    ['bearer', 'BEARER-SECRET-1234567890'],
    ['skey', 'SKEY-SECRET-1234567890'],
    ['ticket', 'TICKET-SECRET-1234567890'],
    ['qrBase64', 'data:image/png;base64,iVBORSECRET1234567890'],
    ['qrcode', 'QRCODE-SECRET-1234567890'],
    ['csrf', 'CSRF-SECRET-1234567890'],
    ['xsrf', 'XSRF-SECRET-1234567890'],
    ['csrfToken', 'CSRF-SECRET-1234567890'],
    ['otp', 'OTP-SECRET-1234567890'],
    ['smsCode', 'SMSCODE-SECRET-1234567890'],
    ['verifyCode', 'VERIFYCODE-SECRET-1234567890'],
    ['verificationCode', 'VERIFICATIONCODE-SECRET-1234567890'],
    ['phone', '13800138000'],
    ['mobile', '13800138000'],
    ['msisdn', 'MSISDN-ENCRYPTED-1234567890'],
  ];

  it.each(secretCases)('敏感键 %s 的值被掩码', (key, secret) => {
    expect(isSensitiveKey(key)).toBe(true);
    const masked = sanitizeContext({ [key]: secret })[key];
    expect(masked).toBeDefined();
    expect(String(masked)).not.toContain(secret);
    expect(String(masked)).toContain('****');
  });

  it('数字型验证码/token 不再明文泄漏', () => {
    expect(sanitizeContext({ otp: 123456 })['otp']).toBe('***');
    expect(sanitizeContext({ smsCode: 123456 })['smsCode']).toBe('***');
    expect(sanitizeContext({ verifyCode: 987654 })['verifyCode']).toBe('***');
    expect(sanitizeContext({ token: 123456789 })['token']).toBe('***');
    expect(sanitizeContext({ count: 10 })['count']).toBe(10);
  });

  it('布尔型敏感值被掩码', () => {
    expect(sanitizeContext({ otp: true })['otp']).toBe('***');
  });

  it('非敏感字段原样保留（不误杀）', () => {
    expect(isSensitiveKey('songId')).toBe(false);
    expect(isSensitiveKey('author')).toBe(false);
    expect(isSensitiveKey('keyword')).toBe(false);
    expect(isSensitiveKey('code')).toBe(false);
    expect(isSensitiveKey('auth')).toBe(false);
    expect(isSensitiveKey('key')).toBe(false);
    expect(isSensitiveKey('cacheKey')).toBe(false);
    expect(isSensitiveKey('apiVersion')).toBe(false);

    const kept = sanitizeContext({
      songId: '12345',
      author: '周杰伦',
      keyword: '周杰伦',
      code: 500,
      count: 10,
      cacheKey: 'playlist:abc123',
      apiVersion: 'v1',
      authType: 'oauth',
      keyId: 'k1',
    });
    expect(kept).toEqual({
      songId: '12345',
      author: '周杰伦',
      keyword: '周杰伦',
      code: 500,
      count: 10,
      cacheKey: 'playlist:abc123',
      apiVersion: 'v1',
      authType: 'oauth',
      keyId: 'k1',
    });
  });
});

describe('脱敏 - 嵌套敏感值', () => {
  it('敏感键下的字符串数组逐项掩码，不再逗号拼接明文泄漏', () => {
    const masked = sanitizeContext({
      tokens: ['SECRET-TOKEN-AAAA1111', 'SECRET-TOKEN-BBBB2222'],
    })['tokens'] as unknown[];
    expect(masked).toHaveLength(2);
    for (const item of masked) {
      expect(String(item)).not.toContain('SECRET-TOKEN');
      expect(String(item)).toContain('****');
    }
  });

  it('非敏感键嵌套对象里的敏感数组同样逐项掩码', () => {
    const masked = sanitizeValue({
      auth: { tokens: ['SECRET-TOKEN-AAAA1111', 'SECRET-TOKEN-BBBB2222'] },
    }) as { auth: { tokens: unknown[] } };
    expect(masked.auth.tokens).toHaveLength(2);
    for (const item of masked.auth.tokens) {
      expect(String(item)).not.toContain('SECRET-TOKEN');
      expect(String(item)).toContain('****');
    }
  });

  it('敏感键下的嵌套对象逐项掩码', () => {
    const masked = sanitizeContext({
      session: { cookie: 'SECRET-COOKIE-1234567890', id: 'sess-1' },
    })['session'] as Record<string, unknown>;
    expect(String(masked['cookie'])).not.toContain('SECRET-COOKIE');
    expect(String(masked['cookie'])).toContain('****');
  });

  it('深层嵌套的敏感字段仍被掩码', () => {
    const masked = sanitizeValue({
      l1: { l2: { l3: { l4: { token: 'DEEP-SECRET-1234567890' } } } },
    }) as { l1: { l2: { l3: { l4: { token: unknown } } } } };
    expect(String(masked.l1.l2.l3.l4.token)).not.toContain('DEEP-SECRET');
    expect(String(masked.l1.l2.l3.l4.token)).toContain('****');
  });
});
