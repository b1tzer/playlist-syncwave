import { afterEach, describe, it, expect, vi } from 'vitest';
import { setDefaultTransports } from '@core/logging';
import { SpotifyAdapter } from '../../src/platforms/spotify';
import type { HttpHandler } from '../../src/platforms/httpHandler';

afterEach(() => {
  vi.unstubAllEnvs();
  setDefaultTransports([]);
});

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers });
}

/** 记录请求并返回预设响应的 handler */
function makeHandler(responder: (method: string, url: URL, body?: unknown) => Response): {
  handler: HttpHandler;
  calls: Array<{ method: string; url: URL; body?: unknown; headers: Headers }>;
} {
  const calls: Array<{ method: string; url: URL; body?: unknown; headers: Headers }> = [];
  const handler: HttpHandler = async (request) => {
    const url = new URL(request.url);
    const body =
      request.body && request.method !== 'GET' && request.method !== 'HEAD'
        ? await request.json().catch(() => undefined)
        : undefined;
    calls.push({ method: request.method, url, body, headers: request.headers });
    return responder(request.method, url, body);
  };
  return { handler, calls };
}

/** 有效凭证（access token 1 小时后过期） */
function credential(): string {
  return JSON.stringify({
    v: 1,
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 3600_000,
  });
}

const ME = { id: 'user-1', display_name: '小明', email: 'xiaoming@example.com' };
const TRACK = {
  id: 'track-1',
  name: '晴天',
  artists: [{ id: 'artist-1', name: '周杰伦' }],
  album: { id: 'album-1', name: '叶惠美', images: [{ url: 'https://i.scdn.co/image/x' }] },
  duration_ms: 269000,
  external_ids: { isrc: 'TWA531234567' },
};

describe('SpotifyAdapter — 官方 Web API', () => {
  it('登录态：GET /me 映射账号（昵称 + 邮箱）', async () => {
    const { handler, calls } = makeHandler((_method, url) => {
      expect(url.pathname).toBe('/v1/me');
      return json(ME);
    });
    const adapter = new SpotifyAdapter(handler, {});
    const account = await adapter.getLoginStatus(credential());
    expect(account).toEqual({
      platform: 'spotify',
      userId: 'user-1',
      nickname: '小明',
      account: 'xiaoming@example.com',
    });
    expect(calls[0].headers.get('authorization')).toBe('Bearer at-1');
  });

  it('搜索：正确路径与参数，映射 ISRC 等字段', async () => {
    const { handler, calls } = makeHandler((_method, url) => {
      expect(url.pathname).toBe('/v1/search');
      expect(url.searchParams.get('q')).toBe('晴天 周杰伦');
      expect(url.searchParams.get('type')).toBe('track');
      expect(url.searchParams.get('limit')).toBe('10');
      expect(url.searchParams.get('offset')).toBe('10');
      return json({ tracks: { items: [TRACK] } });
    });
    const adapter = new SpotifyAdapter(handler, {});
    const songs = await adapter.searchSongs(credential(), '晴天 周杰伦', 10, 2);
    expect(songs).toEqual([
      {
        id: 'track-1',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        coverUrl: 'https://i.scdn.co/image/x',
        durationMs: 269000,
        identifiers: { isrc: 'TWA531234567', albumId: 'album-1', singerIds: ['artist-1'] },
      },
    ]);
    expect(calls[0].headers.get('authorization')).toBe('Bearer at-1');
  });

  it('token 过期：自动用 refresh token 换新，业务请求带新 token', async () => {
    const expired = JSON.stringify({
      v: 1,
      accessToken: 'at-old',
      refreshToken: 'rt-1',
      expiresAt: Date.now() - 1000,
    });
    const { handler, calls } = makeHandler((_method, url) => {
      if (url.hostname === 'accounts.spotify.com') {
        expect(url.pathname).toBe('/api/token');
        return json({ access_token: 'at-new', refresh_token: 'rt-2', expires_in: 3600 });
      }
      return json(ME);
    });
    const adapter = new SpotifyAdapter(handler, {});
    const account = await adapter.getLoginStatus(expired);
    expect(account?.userId).toBe('user-1');
    const tokenCall = calls.find((c) => c.url.hostname === 'accounts.spotify.com');
    expect(tokenCall).toBeDefined();
    const meCall = calls.find((c) => c.url.pathname === '/v1/me');
    expect(meCall?.headers.get('authorization')).toBe('Bearer at-new');
  });

  it('keepAlive：刷新后返回新凭证（续期持久化）', async () => {
    const expired = JSON.stringify({
      v: 1,
      accessToken: 'at-old',
      refreshToken: 'rt-1',
      expiresAt: Date.now() - 1000,
    });
    const { handler } = makeHandler((_method, url) => {
      if (url.hostname === 'accounts.spotify.com') {
        return json({ access_token: 'at-new', refresh_token: 'rt-1', expires_in: 3600 });
      }
      return json(ME);
    });
    const adapter = new SpotifyAdapter(handler, {});
    const result = await adapter.keepAlive(expired);
    expect(result.alive).toBe(true);
    const renewed = JSON.parse(result.cookie ?? '{}') as { accessToken: string };
    expect(renewed.accessToken).toBe('at-new');
  });

  it('401：强制刷新一次重试；仍 401 时登录态返回未登录', async () => {
    let meCalls = 0;
    const { handler } = makeHandler((_method, url) => {
      if (url.hostname === 'accounts.spotify.com') {
        return json({ error: { message: 'invalid_grant' } }, 400);
      }
      meCalls += 1;
      return meCalls === 1 ? json({ error: { message: 'token expired' } }, 401) : json(ME);
    });
    const adapter = new SpotifyAdapter(handler, {});
    // 第一次 401 → refresh 失败抛 SpotifyAuthError → 按未登录处理
    const account = await adapter.getLoginStatus(credential());
    expect(account).toBeNull();
  });

  it('歌单列表：GET /me/playlists 映射字段（含歌曲数/封面/链接/所有者）', async () => {
    const { handler } = makeHandler(() =>
      json({
        items: [
          {
            id: 'pl-1',
            name: '我的歌单',
            tracks: { total: 42 },
            images: [{ url: 'https://i.scdn.co/image/cover' }],
            external_urls: { spotify: 'https://open.spotify.com/playlist/pl-1' },
            owner: { id: 'user-1' },
          },
        ],
      }),
    );
    const adapter = new SpotifyAdapter(handler, {});
    const playlists = await adapter.getUserPlaylists(credential(), 'user-1');
    expect(playlists).toEqual([
      {
        id: 'pl-1',
        name: '我的歌单',
        songCount: 42,
        coverUrl: 'https://i.scdn.co/image/cover',
        webUrl: 'https://open.spotify.com/playlist/pl-1',
        ownerId: 'user-1',
      },
    ]);
  });

  it('歌单歌曲：GET /playlists/{id}/tracks 映射', async () => {
    const { handler } = makeHandler((_method, url) => {
      expect(url.pathname).toBe('/v1/playlists/pl-1/tracks');
      return json({ items: [{ track: TRACK }] });
    });
    const adapter = new SpotifyAdapter(handler, {});
    const songs = await adapter.getPlaylistSongs(credential(), 'pl-1');
    expect(songs[0]).toMatchObject({ id: 'track-1', title: '晴天', artist: '周杰伦' });
  });

  it('歌单歌曲：ISRC 与专辑 id、歌手 id 填入 identifiers', async () => {
    const { handler } = makeHandler((_method, url) => {
      expect(url.pathname).toBe('/v1/playlists/pl-1/tracks');
      return json({ items: [{ track: TRACK }] });
    });
    const adapter = new SpotifyAdapter(handler, {});
    const songs = await adapter.getPlaylistSongs(credential(), 'pl-1');
    expect(songs[0].identifiers).toEqual({
      isrc: 'TWA531234567',
      albumId: 'album-1',
      singerIds: ['artist-1'],
    });
  });

  it('写接口：建单 / 加歌（uris 前缀）/ 删除 / 重命名', async () => {
    const { handler, calls } = makeHandler((_method, url, _body) => {
      if (url.pathname === '/v1/me/playlists') return json({ id: 'new-pl' });
      return json({});
    });
    const adapter = new SpotifyAdapter(handler, {});
    const id = await adapter.createPlaylist(credential(), '新歌单');
    expect(id).toBe('new-pl');
    await adapter.addSongsToPlaylist(credential(), id, ['t1', 't2']);
    const addCall = calls.find(
      (c) => c.method === 'POST' && c.url.pathname === `/v1/playlists/${id}/tracks`,
    );
    expect(addCall?.body).toEqual({ uris: ['spotify:track:t1', 'spotify:track:t2'] });
    await adapter.removeSongsFromPlaylist(credential(), id, ['t1']);
    const delCall = calls.find((c) => c.method === 'DELETE');
    expect(delCall?.body).toEqual({ uris: ['spotify:track:t1'] });
    await adapter.renamePlaylist(credential(), id, '改个名');
    const renameCall = calls.find((c) => c.method === 'PUT');
    expect(renameCall?.body).toEqual({ name: '改个名' });
    await adapter.deletePlaylist(credential(), id);
    const removeCall = calls.find(
      (c) => c.method === 'DELETE' && c.url.pathname.endsWith('/followers'),
    );
    expect(removeCall).toBeDefined();
  });

  it('429：抛限流 SearchError（rateLimited）', async () => {
    const { handler } = makeHandler(() => json({ error: { message: 'rate limited' } }, 429));
    const adapter = new SpotifyAdapter(handler, {});
    await expect(adapter.searchSongs(credential(), '晴天', 10)).rejects.toMatchObject({
      name: 'SearchError',
      rateLimited: true,
    });
  });
});

describe('SpotifyAdapter — Client ID 配置与 isrc: 搜索透传', () => {
  it('webLoginPrepare：Client ID 已填入，不再报未配置，授权 URL 带正确参数', async () => {
    const adapter = new SpotifyAdapter(
      makeHandler(() => json({})).handler,
      {},
    );
    const { url, redirectUri } = await adapter.webLoginPrepare();
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://accounts.spotify.com/authorize');
    expect(parsed.searchParams.get('client_id')).toBe('3b825766d9d941ca9c859693b065062d');
    expect(parsed.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:8898/callback');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(redirectUri).toBe('http://127.0.0.1:8898/callback');
  });

  it('搜索：isrc: 关键词原样透传给 /v1/search，不二次改写', async () => {
    const { handler, calls } = makeHandler((_method, url) => {
      expect(url.pathname).toBe('/v1/search');
      expect(url.searchParams.get('q')).toBe('isrc:TWA531234567');
      expect(url.searchParams.get('type')).toBe('track');
      return json({ tracks: { items: [TRACK] } });
    });
    const adapter = new SpotifyAdapter(handler, {});
    const songs = await adapter.searchSongs(credential(), 'isrc:TWA531234567', 10);
    expect(songs).toHaveLength(1);
    expect(songs[0].identifiers?.isrc).toBe('TWA531234567');
    expect(calls).toHaveLength(1);
  });
});
