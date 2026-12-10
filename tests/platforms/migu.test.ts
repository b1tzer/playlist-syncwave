import { afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { setDefaultTransports } from '@core/logging';
import { generateKeyPairSync, privateDecrypt, publicEncrypt, constants } from 'node:crypto';
import { MiguAdapter } from '../../src/platforms/migu';
import { publicKeyPem } from '../../src/platforms/migu/rsa';
import type { HttpHandler } from '../../src/platforms/httpHandler';

afterEach(() => {
  vi.unstubAllEnvs();
  setDefaultTransports([]);
});

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers });
}

/** 记录请求并返回预设响应的 handler（body 兼容 JSON 与表单两种编码） */
function makeHandler(responder: (method: string, url: URL, body?: unknown) => Response): {
  handler: HttpHandler;
  calls: Array<{ method: string; url: URL; body?: unknown; headers: Headers }>;
} {
  const calls: Array<{ method: string; url: URL; body?: unknown; headers: Headers }> = [];
  const handler: HttpHandler = async (request) => {
    const url = new URL(request.url);
    let body: unknown;
    if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
      const raw = await request.text().catch(() => '');
      if (raw) {
        try {
          body = JSON.parse(raw) as unknown;
        } catch {
          body = raw;
        }
      }
    }
    calls.push({ method: request.method, url, body, headers: request.headers });
    return responder(request.method, url, body);
  };
  return { handler, calls };
}

// 测试用 RSA 密钥对：验证 PEM 构建与加密行为（公钥接口返回 hex modulus/exponent）
let privateKeyPem: string;
let modulusHex: string;
let exponentHex: string;

beforeAll(() => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  privateKeyPem = privateKey as string;
  // 从 SPKI PEM 解析 modulus/exponent（DER 结构：BIT STRING → RSAPublicKey → INTEGER×2）
  const der = Buffer.from(
    (publicKey as string).replace(/-----[^-]+-----/g, '').replace(/\s/g, ''),
    'base64',
  );
  const readLen = (pos: number): { len: number; next: number } => {
    const b = der[pos] as number;
    if (b < 0x80) return { len: b, next: pos + 1 };
    const count = b & 0x7f;
    let len = 0;
    for (let i = 0; i < count; i++) len = len * 256 + (der[pos + 1 + i] as number);
    return { len, next: pos + 1 + count };
  };
  const readInteger = (pos: number): { hex: string; next: number } => {
    // pos 指向 INTEGER tag（0x02），长度编码在其后
    const { len, next } = readLen(pos + 1);
    let start = next;
    let size = len;
    if (der[start] === 0) {
      start += 1;
      size -= 1;
    }
    return { hex: der.subarray(start, start + size).toString('hex'), next: next + len };
  };
  const bitIdx = der.indexOf(0x03);
  const bitLen = readLen(bitIdx + 1);
  let pos = bitLen.next + 1; // 跳过 unused-bits 字节
  const seq = readLen(pos + 1); // 跳过 SEQUENCE tag
  pos = seq.next;
  const modulus = readInteger(pos);
  const exponent = readInteger(modulus.next);
  modulusHex = modulus.hex;
  exponentHex = exponent.hex;
});

/** 解密适配器发出的 hex 密文，验证 RSA 加密链路 */
function decryptHex(hex: string): string {
  return privateDecrypt(
    { key: privateKeyPem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(hex, 'hex'),
  ).toString('utf-8');
}

const SONG = {
  contentId: '600902000001099154',
  songId: '1104958202',
  songName: '木乃伊',
  album: '编号89757',
  albumId: '8343',
  duration: 256,
  img1: '/data/oss/resource/00/2j/d3/9g.webp',
  singerList: [{ id: '266', name: '林俊杰' }],
};

describe('MiguAdapter — H5 接口', () => {
  it('rsa：hex 公钥构建 PEM 后加密可被对应私钥解密（登录链路密码学）', () => {
    const pem = publicKeyPem(modulusHex, exponentHex);
    expect(pem).toContain('BEGIN PUBLIC KEY');
    // 用构建的 PEM 加密 → 私钥解密还原明文
    const encrypted = publicEncrypt(
      { key: pem, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from('13800138000', 'utf-8'),
    );
    expect(
      privateDecrypt(
        { key: privateKeyPem, padding: constants.RSA_PKCS1_PADDING },
        encrypted,
      ).toString(),
    ).toBe('13800138000');
  });

  it('发送验证码：RSA 加密手机号走 dynamicpassword，成功码 2000', async () => {
    const { handler, calls } = makeHandler((_method, url) => {
      if (url.pathname === '/password/publickey') {
        return json({ result: { modulus: modulusHex, publicExponent: exponentHex } });
      }
      expect(url.pathname).toBe('/login/dynamicpassword');
      return json({ status: '2000' });
    });
    const adapter = new MiguAdapter(handler, {});
    await adapter.sendSmsCode('13800138000');
    const call = calls.find((c) => c.url.pathname === '/login/dynamicpassword');
    expect(call).toBeDefined();
    expect(decryptHex(call?.url.searchParams.get('msisdn') ?? '')).toBe('13800138000');
  });

  it('验证码登录：authn 返回 token → token-validate 换 pacmtoken 凭证', async () => {
    const { handler, calls } = makeHandler((_method, url, body) => {
      if (url.pathname === '/password/publickey') {
        return json({ result: { modulus: modulusHex, publicExponent: exponentHex } });
      }
      if (url.pathname === '/authn/dynamicpassword') {
        expect(typeof body).toBe('string');
        return json({ status: '2000', result: { token: 'passport-token-1' } });
      }
      if (url.pathname === '/user/h5/token-validate/v3.0') {
        expect(url.searchParams.get('token')).toBe('passport-token-1');
        return json({ code: '000000' }, 200, { 'set-cookie': 'pacmtoken=pacm-1; Path=/' });
      }
      return json({ code: '299996' }, 200);
    });
    const adapter = new MiguAdapter(handler, {});
    const credential = await adapter.smsLogin('13800138000', '123456');
    expect(credential).toBe('pacm-1');
    const authn = calls.find((c) => c.url.pathname === '/authn/dynamicpassword');
    expect(authn).toBeDefined();
    const form = new URLSearchParams(authn?.body as string);
    expect(decryptHex(form.get('dynamicPassword') ?? '')).toBe('123456');
  });

  it('登录态：网关校验 + 用户信息昵称', async () => {
    const { handler } = makeHandler((_method, url) => {
      if (url.pathname === '/mgateway/api/checkPacMtoken') return json({ code: '000000' });
      if (url.pathname === '/pc/user/h5/queryUserInfo/v1.0') {
        return json({ code: '000000', data: { userId: 'migu-1', nickName: '咪咕用户甲' } });
      }
      return json({ code: '299996' });
    });
    const adapter = new MiguAdapter(handler, {});
    const account = await adapter.getLoginStatus('pacm-1');
    expect(account).toEqual({ platform: 'migu', userId: 'migu-1', nickname: '咪咕用户甲' });
  });

  it('搜索：实测样本结构映射（时长秒→毫秒、相对封面拼 https）', async () => {
    const { handler } = makeHandler(() =>
      json({ code: '000000', data: { items: [{ song: SONG }] } }),
    );
    const adapter = new MiguAdapter(handler, {});
    const songs = await adapter.searchSongs('pacm-1', '木乃伊', 10);
    expect(songs).toEqual([
      {
        id: '600902000001099154',
        title: '木乃伊',
        artist: '林俊杰',
        album: '编号89757',
        coverUrl: 'https://d.musicapp.migu.cn/data/oss/resource/00/2j/d3/9g.webp',
        durationMs: 256000,
        identifiers: { albumId: '8343', singerIds: ['266'] },
      },
    ]);
  });

  it('歌单歌曲：songList 分页结构映射', async () => {
    const { handler } = makeHandler(() =>
      json({ code: '000000', data: { totalCount: 1, songList: [SONG] } }),
    );
    const adapter = new MiguAdapter(handler, {});
    const songs = await adapter.getPlaylistSongs('pacm-1', '225158198');
    expect(songs[0]).toMatchObject({ id: '600902000001099154', title: '木乃伊' });
  });

  it('歌单歌曲：albumId 与 singerIds 填入 identifiers', async () => {
    const { handler } = makeHandler(() =>
      json({ code: '000000', data: { totalCount: 1, songList: [SONG] } }),
    );
    const adapter = new MiguAdapter(handler, {});
    const songs = await adapter.getPlaylistSongs('pacm-1', '225158198');
    expect(songs[0].identifiers).toEqual({ albumId: '8343', singerIds: ['266'] });
  });

  it('写接口：建单/加歌/重命名/删歌请求体与端点', async () => {
    const { handler, calls } = makeHandler((_method, url, _body) => {
      if (url.pathname === '/pc/open/api/music-list/add/v2.0') {
        return json({ code: '000000', data: { id: 'new-list-1' } });
      }
      return json({ code: '000000' });
    });
    const adapter = new MiguAdapter(handler, {});
    const id = await adapter.createPlaylist('pacm-1', '新歌单');
    expect(id).toBe('new-list-1');
    await adapter.addSongsToPlaylist('pacm-1', id, ['c1', 'c2']);
    const addCall = calls.find((c) => c.url.pathname === '/pc/user/api/add-music-list-song/v1.0');
    expect(addCall?.body).toEqual({ id: 'new-list-1', contentIds: ['c1', 'c2'] });
    await adapter.renamePlaylist('pacm-1', id, '改个名');
    const renameCall = calls.find((c) => c.url.pathname === '/pc/user/h5-import-musiclist/v1.0');
    expect(renameCall?.body).toMatchObject({ title: '改个名', id: 'new-list-1', songflag: '0' });
    await adapter.removeSongsFromPlaylist('pacm-1', id, ['c1']);
    const delCall = calls.find(
      (c) =>
        c.url.pathname === '/pc/user/h5-import-musiclist/v1.0' &&
        c.body &&
        (c.body as { songflag?: string }).songflag === '2',
    );
    expect(delCall?.body).toMatchObject({ contentId: 'c1', id: 'new-list-1' });
  });

  it('建单：响应无 id（真机实测歌单实际已创建）→ 回读列表按名称找回 id', async () => {
    const { handler } = makeHandler((_method, url) => {
      if (url.pathname === '/pc/open/api/music-list/add/v2.0') {
        // 实测：HTTP 成功但响应不携带可解析的 id
        return json({ code: '000000', data: {} });
      }
      if (url.pathname === '/user/h5/my-music-list/v1.0') {
        return json({
          code: '000000',
          data: { list: [{ musicListId: 'fallback-1', title: '新歌单' }] },
        });
      }
      return json({ code: '000000' });
    });
    const adapter = new MiguAdapter(handler, {});
    await expect(adapter.createPlaylist('pacm-1', '新歌单')).resolves.toBe('fallback-1');
  });

  it('建单：首次回读未找到 → 延迟重试一次找回 id', async () => {
    vi.useFakeTimers();
    try {
      let listCalls = 0;
      const { handler } = makeHandler((_method, url) => {
        if (url.pathname === '/pc/open/api/music-list/add/v2.0') {
          return json({ code: '000000', data: {} });
        }
        if (url.pathname === '/user/h5/my-music-list/v1.0') {
          listCalls += 1;
          // 平台列表秒级同步延迟：第一次为空，第二次可见
          if (listCalls === 1) return json({ code: '000000', data: { list: [] } });
          return json({
            code: '000000',
            data: { list: [{ musicListId: 'fallback-2', title: '新歌单' }] },
          });
        }
        return json({ code: '000000' });
      });
      const adapter = new MiguAdapter(handler, {});
      const pending = adapter.createPlaylist('pacm-1', '新歌单');
      // 断言先挂载，避免 advanceTimers 触发 reject 时产生未处理的拒绝
      const assertion = expect(pending).resolves.toBe('fallback-2');
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('建单：响应无 id 且回读两次未找到 → 报创建失败', async () => {
    vi.useFakeTimers();
    try {
      const { handler } = makeHandler((_method, url) => {
        if (url.pathname === '/pc/open/api/music-list/add/v2.0') {
          return json({ code: '000000', data: {} });
        }
        if (url.pathname === '/user/h5/my-music-list/v1.0') {
          return json({ code: '000000', data: { list: [] } });
        }
        return json({ code: '000000' });
      });
      const adapter = new MiguAdapter(handler, {});
      const pending = adapter.createPlaylist('pacm-1', '新歌单');
      // 断言先挂载，避免 advanceTimers 触发 reject 时产生未处理的拒绝
      const assertion = expect(pending).rejects.toThrow('创建歌单失败');
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('建单：100001 名称已存在（同名检测漏网兜底）→ 回读列表复用已有歌单 id', async () => {
    const { handler } = makeHandler((_method, url) => {
      if (url.pathname === '/pc/open/api/music-list/add/v2.0') {
        return json({ code: '100001', info: '歌单名称已存在,换一个吧' });
      }
      if (url.pathname === '/user/h5/my-music-list/v1.0') {
        return json({
          code: '000000',
          data: { list: [{ musicListId: 'existing-1', title: '新歌单' }] },
        });
      }
      return json({ code: '000000' });
    });
    const adapter = new MiguAdapter(handler, {});
    // 幂等复用：同步不因重名失败，返回已有歌单继续增量写入
    await expect(adapter.createPlaylist('pacm-1', '新歌单')).resolves.toBe('existing-1');
  });

  it('建单：100001 且回读列表未找到同名 → 保持原错误抛出（不吞错）', async () => {
    vi.useFakeTimers();
    try {
      const { handler } = makeHandler((_method, url) => {
        if (url.pathname === '/pc/open/api/music-list/add/v2.0') {
          return json({ code: '100001', info: '歌单名称已存在,换一个吧' });
        }
        if (url.pathname === '/user/h5/my-music-list/v1.0') {
          return json({ code: '000000', data: { list: [] } });
        }
        return json({ code: '000000' });
      });
      const adapter = new MiguAdapter(handler, {});
      const pending = adapter.createPlaylist('pacm-1', '新歌单');
      // 断言先挂载，避免 advanceTimers 触发 reject 时产生未处理的拒绝
      const assertion = expect(pending).rejects.toThrow('(100001)');
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('token 轮换：响应 Set-Cookie 新 pacmtoken → keepAlive 返回续期凭证', async () => {
    const { handler } = makeHandler((_method, url) => {
      if (url.pathname === '/mgateway/api/checkPacMtoken') return json({ code: '000000' });
      if (url.pathname === '/pc/user/h5/queryUserInfo/v1.0') {
        return json({ code: '000000', data: { userId: 'migu-1' } }, 200, {
          'set-cookie': 'pacmtoken=pacm-2; Path=/',
        });
      }
      return json({ code: '299996' });
    });
    const adapter = new MiguAdapter(handler, {});
    const result = await adapter.keepAlive('pacm-1');
    expect(result.alive).toBe(true);
    expect(result.cookie).toBe('pacm-2');
  });

  it('搜索业务码错误：非 000000 抛 SearchError（不重试）', async () => {
    const { handler } = makeHandler(() => json({ code: '299996', info: '路由请求不支持' }));
    const adapter = new MiguAdapter(handler, {});
    await expect(adapter.searchSongs('pacm-1', '晴天', 10)).rejects.toMatchObject({
      name: 'SearchError',
      retryable: false,
    });
  });
});
