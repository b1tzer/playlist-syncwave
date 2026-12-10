import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLogger,
  HTTP_ERROR_MAX_BODY_BYTES,
  logHttpError,
  setDefaultTransports,
  type LogEntry,
  type LogTransport,
} from '@core/logging';

/** 收集日志的内存传输 */
class MemoryTransport implements LogTransport {
  readonly name = 'memory';
  entries: LogEntry[] = [];
  write(entry: LogEntry): void {
    this.entries.push(entry);
  }
}

function setup(): MemoryTransport {
  const memory = new MemoryTransport();
  setDefaultTransports([memory]);
  return memory;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('logHttpError - 请求失败详情记录', () => {
  it('生产模式仅记录 method/url/status/durationMs 精简信息', () => {
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'POST',
      url: '/api/test',
      requestBody: { keyword: '测试', cookie: 'SECRET-COOKIE-VALUE' },
      requestHeaders: { authorization: 'Bearer TOKEN', 'x-qq-session': 'SESS' },
      status: 500,
      responseBody: { code: 500, message: 'server error' },
      durationMs: 123,
    });

    const entry = memory.entries[0];
    expect(entry.level).toBe('error');
    expect(entry.error?.message).toBe('boom');
    expect(entry.context).toEqual({
      method: 'POST',
      url: '/api/test',
      status: 500,
      durationMs: 123,
    });
    expect(entry.context).not.toHaveProperty('requestBody');
    expect(entry.context).not.toHaveProperty('requestHeaders');
    expect(entry.context).not.toHaveProperty('responseBody');
  });

  it('开发模式记录完整出入参，敏感字段脱敏、非敏感字段完整', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'POST',
      url: '/api/test',
      requestBody: { keyword: '周杰伦', cookie: 'MUSIC_A_T=1234567890abcdef' },
      requestHeaders: { authorization: 'Bearer abcdefgh', 'x-qq-session': 'sess-value' },
      status: 500,
      responseBody: { code: 500, message: 'server error' },
      durationMs: 123,
    });

    const context = memory.entries[0].context!;
    expect(context.method).toBe('POST');
    expect(context.url).toBe('/api/test');
    expect(context.status).toBe(500);
    expect(context.durationMs).toBe(123);

    // 出入参以脱敏 JSON 字符串落盘：敏感字段掩码、非敏感字段完整
    const requestBody = JSON.parse(context.requestBody as string) as Record<string, unknown>;
    expect(requestBody.keyword).toBe('周杰伦');
    expect(requestBody.cookie).toContain('****');

    const requestHeaders = JSON.parse(context.requestHeaders as string) as Record<string, unknown>;
    expect(requestHeaders.authorization).toContain('****');
    expect(requestHeaders['x-qq-session']).toContain('****');

    const responseBody = JSON.parse(context.responseBody as string) as Record<string, unknown>;
    expect(responseBody.code).toBe(500);
    expect(responseBody.message).toBe('server error');
  });

  it('超长响应体截断到上限，防止 error 日志膨胀', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'GET',
      url: '/api/large',
      responseBody: { songs: 'x'.repeat(HTTP_ERROR_MAX_BODY_BYTES + 100) },
    });

    const responseBody = memory.entries[0].context!.responseBody as string;
    expect(responseBody).toContain('(truncated)');
    expect(responseBody.length).toBeLessThanOrEqual(HTTP_ERROR_MAX_BODY_BYTES + 32);
  });

  it('入参为数组时保留数组结构', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'POST',
      url: '/api/list',
      requestBody: ['a', 'b'],
    });

    const requestBody = JSON.parse(memory.entries[0].context!.requestBody as string);
    expect(requestBody).toEqual(['a', 'b']);
  });

  it('不可序列化的出入参静默降级，绝不抛异常', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() =>
      logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
        method: 'GET',
        url: '/api/loop',
        requestBody: circular,
      }),
    ).not.toThrow();

    expect(memory.entries).toHaveLength(1);
    expect(memory.entries[0].level).toBe('error');
  });

  it('开发模式下字符串 JSON 正文先解析再脱敏，不再原样落盘', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'POST',
      url: '/api/login',
      requestBody: '{"token":"SECRET-TOKEN-1234567890","keyword":"周杰伦"}',
      status: 500,
    });

    const requestBody = JSON.parse(memory.entries[0].context!.requestBody as string) as Record<
      string,
      unknown
    >;
    expect(String(requestBody.token)).not.toContain('SECRET-TOKEN');
    expect(String(requestBody.token)).toContain('****');
    expect(requestBody.keyword).toBe('周杰伦');
  });

  it('开发模式下 form 表单字符串正文按 key=value 脱敏', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'POST',
      url: '/api/sms-login',
      requestBody: 'phone=13800138000&smsCode=123456&keyword=test',
      status: 500,
    });

    const requestBody = JSON.parse(memory.entries[0].context!.requestBody as string) as string;
    expect(requestBody).not.toContain('13800138000');
    expect(requestBody).not.toContain('123456');
    expect(requestBody).toContain('phone=***');
    expect(requestBody).toContain('smsCode=***');
    expect(requestBody).toContain('keyword=test');
  });

  it('开发模式下原始 cookie 串正文按 key=value 脱敏', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'GET',
      url: '/api/cookie',
      requestBody: 'pacmtoken=SECRET-PACM-1234567890; theme=dark',
      status: 500,
    });

    const requestBody = JSON.parse(memory.entries[0].context!.requestBody as string) as string;
    expect(requestBody).not.toContain('SECRET-PACM');
    expect(requestBody).toContain('pacmtoken=***');
    expect(requestBody).toContain('theme=dark');
  });

  it('无敏感键的字符串正文原样保留', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'GET',
      url: '/api/plain',
      requestBody: 'plain text, no secrets here',
      status: 500,
    });

    expect(JSON.parse(memory.entries[0].context!.requestBody as string)).toBe(
      'plain text, no secrets here',
    );
  });

  it('URL 查询参数中的敏感值被掩码，非敏感参数与 host/path 保留', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'GET',
      url: 'https://api.example.com/v1/search?access_token=SECRET1234567890&apiKey=KEY1234567890&q=test&page=2',
      status: 500,
    });

    const url = memory.entries[0].context!.url as string;
    expect(url).not.toContain('SECRET1234567890');
    expect(url).not.toContain('KEY1234567890');
    expect(url).toContain('https://api.example.com/v1/search');
    expect(url).toContain('access_token=***');
    expect(url).toContain('apiKey=***');
    expect(url).toContain('q=test');
    expect(url).toContain('page=2');
  });

  it('生产模式下 URL 查询参数同样脱敏', () => {
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', new Error('boom'), {
      method: 'GET',
      url: '/api/search?access_token=SECRET1234567890&keyword=abc',
      status: 500,
    });

    const url = memory.entries[0].context!.url as string;
    expect(url).not.toContain('SECRET1234567890');
    expect(url).toContain('access_token=***');
    expect(url).toContain('keyword=abc');
  });

  it('非 Error 异常原样传给 logger，由日志层归一记录', () => {
    const memory = setup();
    const log = createLogger({ module: 'test.http' });

    logHttpError(log, 'http.call', '请求失败', '纯字符串错误', {
      method: 'GET',
      url: '/api/fail',
      status: 502,
    });

    expect(memory.entries[0].error).toEqual({ name: 'Error', message: '纯字符串错误' });
  });
});
