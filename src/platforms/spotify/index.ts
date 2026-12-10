import type { PlatformPlaylist, PlatformSong } from '@core/models/platform';
import { SearchError } from '@core/models/sync';
import { logHttpError } from '@core/logging';
import type { PlatformModule } from '../meta';
import type { HttpHandler } from '../httpHandler';
import {
  BasePlatformAdapter,
  type KeepAliveResult,
  type LoginStatusRaw,
  type QrCheckRaw,
} from '../base';
import { artistNames, asArray, asObject, compactIdentifiers, pickString, toHttps } from '../json';
import type { JsonObject } from '../json';

/** 官方 Web API 根地址 */
const API_HOST = 'https://api.spotify.com';
/** OAuth token 端点 */
const TOKEN_HOST = 'https://accounts.spotify.com';
/**
 * Spotify 应用凭据：Playlist-SyncWave 应用（账号 Wk，2026-12-10 在
 * https://developer.spotify.com/dashboard 注册），回调已加入 Redirect URIs。
 * Client ID 不是密钥，可随代码提交；Client Secret 绝不写入代码。
 */
const CLIENT_ID = '3b825766d9d941ca9c859693b065062d';
/** 本地拦截用回调地址（无需真实可达，主进程在窗口导航时拦截提取授权码） */
const REDIRECT_URI = 'http://127.0.0.1:8898/callback';
/** 登录授权 scope：读写歌单 + 读取邮箱（账号页展示登录邮箱） */
const SCOPES = [
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-public',
  'playlist-modify-private',
  'user-read-email',
].join(' ');

/** 搜索结果每页上限（官方上限 50） */
const SEARCH_LIMIT_CAP = 50;
/** 歌单列表/歌曲分页大小 */
const PAGE_SIZE = 50;
/** token 提前 60s 视为过期，避免临界时刻恰好失效 */
const TOKEN_SKEW_MS = 60 * 1000;

/** 凭证结构（JSON 字符串，整体存入通用加密凭证库，主进程不解析内容） */
interface SpotifyCredential {
  accessToken: string;
  refreshToken: string;
  /** access token 过期时间（epoch ms） */
  expiresAt: number;
}

function parseCredential(credential: string): SpotifyCredential {
  try {
    const obj = asObject(JSON.parse(credential) as unknown);
    const accessToken = pickString(obj.accessToken);
    const refreshToken = pickString(obj.refreshToken);
    const expiresAt = Number(obj.expiresAt);
    if (!accessToken || !refreshToken || !Number.isFinite(expiresAt)) throw new Error();
    return { accessToken, refreshToken, expiresAt };
  } catch {
    throw new Error('Spotify：登录凭证无效，请重新登录');
  }
}

function serializeCredential(c: SpotifyCredential): string {
  return JSON.stringify({
    v: 1,
    accessToken: c.accessToken,
    refreshToken: c.refreshToken,
    expiresAt: c.expiresAt,
  });
}

/** 用户凭证失效（refresh 后仍 401/403）：登录态明确下线 */
class SpotifyAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpotifyAuthError';
  }
}

/** PKCE code_verifier/challenge 生成（RFC 7636，S256） */
function buildPkce(): { verifier: string; challenge: string } {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = new Uint8Array(64);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  const verifier = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  const digest = createSha256Base64url(verifier);
  return { verifier, challenge: digest };
}

/** 平台模块运行于主进程 Node 环境，SHA-256 用 node:crypto */
import { createHash } from 'node:crypto';

function createSha256Base64url(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

/**
 * Spotify 适配器（官方 Web API）：
 * - 登录为 OAuth 2.0 Authorization Code + PKCE（桌面应用推荐流），
 *   主进程开登录窗口、拦截 redirect_uri 导航取授权码，再经 webLoginSetup 换 token；
 * - access token 1 小时有效，过期自动用 refresh token 换新（新凭证经保活持久化）；
 * - 歌曲带官方 ISRC（external_ids.isrc），写入 identifiers 供跨平台匹配。
 */
export class SpotifyAdapter extends BasePlatformAdapter {
  readonly platform = 'spotify';
  protected readonly platformLabel = 'Spotify';

  /** PKCE verifier：webLoginPrepare 生成、webLoginSetup 消费后清除（登录中一次性材料） */
  private pendingVerifier: string | null = null;

  constructor(
    private readonly handle: HttpHandler,
    private readonly env: Record<string, string>,
  ) {
    super();
  }

  // ==============================
  // 扫码登录：Spotify 无扫码接口，直接不支持
  // ==============================

  override async createQrLogin(_channel?: string): Promise<never> {
    throw new Error('Spotify 不支持扫码登录，请使用网页登录');
  }

  override async checkQrLogin(_key: string): Promise<never> {
    throw new Error('Spotify 不支持扫码登录，请使用网页登录');
  }

  protected async qrCreateKey(_channel?: string): Promise<string> {
    throw new Error('Spotify 不支持扫码登录，请使用网页登录');
  }

  protected async qrBuildImage(_key: string): Promise<string | undefined> {
    throw new Error('Spotify 不支持扫码登录，请使用网页登录');
  }

  protected async qrCheckStatus(_key: string): Promise<QrCheckRaw> {
    throw new Error('Spotify 不支持扫码登录，请使用网页登录');
  }

  // ==============================
  // OAuth 登录：PKCE 材料生成 + 授权码换 token
  // ==============================

  async webLoginPrepare(): Promise<{ url: string; redirectUri: string }> {
    if (CLIENT_ID.startsWith('REPLACE_')) {
      throw new Error(
        'Spotify：尚未配置 Client ID，请在 src/platforms/spotify/index.ts 填入注册应用的凭据',
      );
    }
    const { verifier, challenge } = buildPkce();
    this.pendingVerifier = verifier;
    const params = new URLSearchParams({
      client_id: CLIENT_ID,
      response_type: 'code',
      redirect_uri: REDIRECT_URI,
      scope: SCOPES,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      show_dialog: 'true',
    });
    return { url: `${TOKEN_HOST}/authorize?${params.toString()}`, redirectUri: REDIRECT_URI };
  }

  async webLoginSetup(sessionValue: string): Promise<string> {
    const verifier = this.pendingVerifier;
    this.pendingVerifier = null;
    if (!verifier) throw new Error('Spotify：登录流程已失效，请重试');
    const credential = await this.exchangeCode(sessionValue, verifier);
    this.log.info('login.web.success', '授权码已换取 token（不记录字段值）');
    return serializeCredential(credential);
  }

  /** 授权码 → token（grant_type=authorization_code） */
  private async exchangeCode(code: string, verifier: string): Promise<SpotifyCredential> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    });
    const res = await this.handle(
      new Request(`${TOKEN_HOST}/api/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }),
      this.env,
    );
    const data = asObject(await parseJson(res));
    if (!res.ok || !pickString(data.access_token)) {
      const httpInfo = {
        method: 'POST',
        url: `${TOKEN_HOST}/api/token`,
        status: res.status,
        responseBody: data,
      };
      const error = new Error(
        `Spotify：登录授权失败${res.status ? ` (${res.status})` : ''}，请重试`,
      );
      logHttpError(
        this.log,
        'login.web.token-failed',
        'Spotify 授权码换 token 失败',
        error,
        httpInfo,
      );
      throw error;
    }
    const accessToken = pickString(data.access_token) ?? '';
    const refreshToken = pickString(data.refresh_token);
    if (!refreshToken) {
      throw new Error('Spotify：登录响应缺少刷新凭证，请重试');
    }
    const expiresIn = Number(data.expires_in) || 3600;
    return { accessToken, refreshToken, expiresAt: Date.now() + expiresIn * 1000 };
  }

  // ==============================
  // 统一调用：Bearer 认证 + 过期自动刷新
  // ==============================

  private async call(
    method: string,
    path: string,
    credential: string,
    body?: unknown,
  ): Promise<JsonObject> {
    const current = await this.ensureAccessToken(credential);
    const attempt = await this.rawCall(method, path, current.credential, body);
    const res = attempt.res;
    let data: JsonObject = asObject(await parseJson(res));
    if (res.status === 401) {
      // access token 可能被提前回收：强制刷新一次后重试
      const refreshed = await this.refreshToken(parseCredential(current.credential));
      const retry = await this.rawCall(method, path, serializeCredential(refreshed), body);
      if (retry.res.status === 401) {
        const error = new SpotifyAuthError('Spotify：登录已失效，请重新登录');
        const httpInfo = {
          method: retry.method,
          url: retry.url,
          status: retry.res.status,
          responseBody: data,
          durationMs: retry.durationMs,
        };
        logHttpError(this.log, 'http.call', 'Spotify 请求失败', error, httpInfo);
        throw error;
      }
      data = asObject(await parseJson(retry.res));
      if (!retry.res.ok) throw this.httpError(method, retry.url, retry.res.status, data);
      return data;
    }
    if (!res.ok) throw this.httpError(method, attempt.url, res.status, data);
    return data;
  }

  /** 非 401 错误统一转义：429 限流、其余带状态码（供 doSearch 分类可重试性） */
  private httpError(method: string, url: string, status: number, data: JsonObject): Error {
    const errorObj = asObject(asObject(data.error));
    const detail = pickString(errorObj.message) ?? `请求失败 (${status})`;
    const httpInfo = { method, url, status, responseBody: data };
    if (status === 429) {
      const error = new SearchError('Spotify：请求过于频繁，请稍后再试', false, true);
      logHttpError(this.log, 'http.call', 'Spotify 请求失败', error, httpInfo);
      return error;
    }
    const error = new Error(`${detail} (${status})`);
    logHttpError(this.log, 'http.call', 'Spotify 请求失败', error, httpInfo);
    return error;
  }

  private async rawCall(
    method: string,
    path: string,
    credential: string,
    body?: unknown,
  ): Promise<{ res: Response; method: string; url: string; durationMs: number }> {
    const url = path.startsWith('http') ? path : `${API_HOST}${path}`;
    const { accessToken } = parseCredential(credential);
    const headers: Record<string, string> = { authorization: `Bearer ${accessToken}` };
    const request = new Request(url, {
      method,
      headers: body !== undefined ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const start = Date.now();
    const res = await this.handle(request, this.env);
    const durationMs = Date.now() - start;
    this.log.debug('http.call', 'Spotify 请求', { method, path, status: res.status, durationMs });
    return { res, method, url, durationMs };
  }

  /** access token 在有效期内则原样返回，否则刷新并返回新凭证串 */
  private async ensureAccessToken(
    credential: string,
  ): Promise<{ credential: string; accessToken: string }> {
    const parsed = parseCredential(credential);
    if (parsed.expiresAt - Date.now() > TOKEN_SKEW_MS) {
      return { credential, accessToken: parsed.accessToken };
    }
    const refreshed = await this.refreshToken(parsed);
    return {
      credential: serializeCredential(refreshed),
      accessToken: refreshed.accessToken,
    };
  }

  /** refresh token 换新 access token */
  private async refreshToken(parsed: SpotifyCredential): Promise<SpotifyCredential> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: parsed.refreshToken,
      client_id: CLIENT_ID,
    });
    const res = await this.handle(
      new Request(`${TOKEN_HOST}/api/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }),
      this.env,
    );
    const data = asObject(await parseJson(res));
    if (!res.ok || !pickString(data.access_token)) {
      const error = new SpotifyAuthError('Spotify：刷新凭证失败，登录已失效');
      const httpInfo = {
        method: 'POST',
        url: `${TOKEN_HOST}/api/token`,
        status: res.status,
        responseBody: data,
      };
      logHttpError(this.log, 'http.call', 'Spotify 刷新 token 失败', error, httpInfo);
      throw error;
    }
    const accessToken = pickString(data.access_token) ?? '';
    const refreshToken = pickString(data.refresh_token) ?? parsed.refreshToken;
    const expiresIn = Number(data.expires_in) || 3600;
    return { accessToken, refreshToken, expiresAt: Date.now() + expiresIn * 1000 };
  }

  // ==============================
  // 读原语
  // ==============================

  protected async fetchLoginStatus(credential: string): Promise<LoginStatusRaw> {
    try {
      const res = await this.call('GET', '/v1/me', credential);
      const userId = pickString(res.id);
      if (!userId) return {};
      const nickname = pickString(res.display_name) ?? 'Spotify 用户';
      const email = pickString(res.email);
      return { userId, nickname, ...(email ? { account: email } : {}) };
    } catch (e) {
      // 用户凭证失效按未登录处理；网络异常继续上抛
      if (e instanceof SpotifyAuthError) {
        this.log.warn('login.status', '登录态校验失败', { message: e.message });
        return {};
      }
      throw e;
    }
  }

  protected async doKeepAlive(credential: string): Promise<KeepAliveResult> {
    try {
      const fresh = await this.ensureAccessToken(credential);
      await this.call('GET', '/v1/me', fresh.credential);
      // 发生过刷新时传回新凭证，主进程持久化
      if (fresh.credential !== credential) {
        this.log.info('keepalive.check', 'access token 已刷新，凭证续期');
        return { alive: true, cookie: fresh.credential };
      }
      return { alive: true };
    } catch (e) {
      if (e instanceof SpotifyAuthError) return { alive: false };
      throw e;
    }
  }

  protected async fetchPlaylists(credential: string, _userId: string): Promise<PlatformPlaylist[]> {
    const items: JsonObject[] = [];
    let next: string | undefined = `/v1/me/playlists?limit=${PAGE_SIZE}`;
    for (let page = 0; page < 220 && next; page++) {
      const res = await this.call('GET', next, credential);
      items.push(...asArray(res.items).map((p) => asObject(p)));
      next = pickString(res.next);
      if (!next || asArray(res.items).length === 0) break;
    }
    return items.map((item) => {
      const owner = asObject(item.owner);
      const externalUrls = asObject(item.external_urls);
      return {
        id: pickString(item.id) ?? '',
        name: pickString(item.name) ?? '未命名歌单',
        songCount:
          typeof asObject(item.tracks).total === 'number'
            ? (asObject(item.tracks).total as number)
            : undefined,
        coverUrl: toHttps(pickString(asObject(asArray(item.images)[0]).url)),
        webUrl: pickString(externalUrls.spotify),
        ownerId: pickString(owner.id),
      };
    });
  }

  protected async fetchPlaylistSongs(
    credential: string,
    playlistId: string,
  ): Promise<PlatformSong[]> {
    const items: JsonObject[] = [];
    let next: string | undefined =
      `/v1/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100`;
    for (let page = 0; page < 200 && next; page++) {
      const res = await this.call('GET', next, credential);
      items.push(...asArray(res.items).map((t) => asObject(t)));
      next = pickString(res.next);
      if (!next || asArray(res.items).length === 0) break;
    }
    return items.map((item) => mapSong(asObject(item.track)));
  }

  protected async doSearch(
    credential: string,
    keyword: string,
    limit: number,
    page = 1,
  ): Promise<PlatformSong[]> {
    const capped = Math.max(1, Math.min(limit, SEARCH_LIMIT_CAP));
    const offset = (page - 1) * capped;
    try {
      const res = await this.call(
        'GET',
        `/v1/search?q=${encodeURIComponent(keyword)}&type=track&limit=${capped}&offset=${offset}`,
        credential,
      );
      const tracks = asArray(asObject(res.tracks).items).map((t) => asObject(t));
      return tracks.map((t) => mapSong(t));
    } catch (e) {
      if (e instanceof SearchError) throw e;
      if (e instanceof SpotifyAuthError) throw new SearchError(e.message, false, false);
      const message = e instanceof Error ? e.message : '搜索请求失败';
      const statusMatch = message.match(/\((\d+)\)/);
      const status = statusMatch ? Number(statusMatch[1]) : undefined;
      const retryable = status === undefined || status >= 500;
      this.log.warn('search.songs', '搜索请求失败', { keyword, status, retryable, message });
      throw new SearchError(message, retryable, status === 429);
    }
  }

  // ==============================
  // 写原语（官方端点）
  // ==============================

  protected async doCreatePlaylist(credential: string, name: string): Promise<string> {
    const res = await this.call('POST', '/v1/me/playlists', credential, {
      name,
      public: false,
    });
    const id = pickString(res.id);
    if (!id) throw new Error('Spotify：创建歌单失败');
    return id;
  }

  protected async doAddSongs(
    credential: string,
    playlistId: string,
    songIds: string[],
  ): Promise<void> {
    // 官方单次上限 100 条，分批写入
    for (let i = 0; i < songIds.length; i += 100) {
      const batch = songIds.slice(i, i + 100);
      await this.call(
        'POST',
        `/v1/playlists/${encodeURIComponent(playlistId)}/tracks`,
        credential,
        { uris: batch.map((id) => `spotify:track:${id}`) },
      );
      this.log.debug('playlist.add-songs', '写入一批歌曲', { playlistId, batch: batch.length });
    }
  }

  protected async doRenamePlaylist(
    credential: string,
    playlistId: string,
    name: string,
  ): Promise<void> {
    await this.call('PUT', `/v1/playlists/${encodeURIComponent(playlistId)}`, credential, { name });
  }

  protected async doDeletePlaylist(credential: string, playlistId: string): Promise<void> {
    // 删除自己创建的歌单 = 取消关注
    await this.call(
      'DELETE',
      `/v1/playlists/${encodeURIComponent(playlistId)}/followers`,
      credential,
    );
  }

  protected async doRemoveSongs(
    credential: string,
    playlistId: string,
    songIds: string[],
  ): Promise<void> {
    for (let i = 0; i < songIds.length; i += 100) {
      const batch = songIds.slice(i, i + 100);
      await this.call(
        'DELETE',
        `/v1/playlists/${encodeURIComponent(playlistId)}/tracks`,
        credential,
        { uris: batch.map((id) => `spotify:track:${id}`) },
      );
    }
  }
}

async function parseJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

function mapSong(track: JsonObject): PlatformSong {
  const album = asObject(track.album);
  const externalIds = asObject(track.external_ids);
  const artists = asArray(track.artists).map((a) => asObject(a));
  const identifiers = {
    isrc: pickString(externalIds.isrc),
    albumId: pickString(album.id),
    singerIds: artists.map((a) => pickString(a.id)).filter((id): id is string => Boolean(id)),
  };
  return {
    id: pickString(track.id) ?? '',
    title: pickString(track.name) ?? '未知歌曲',
    artist: artistNames(artists),
    album: pickString(album.name),
    coverUrl: toHttps(pickString(asObject(asArray(album.images)[0]).url)),
    durationMs: typeof track.duration_ms === 'number' ? track.duration_ms : undefined,
    identifiers: compactIdentifiers(identifiers),
  };
}

/** Spotify 平台插件模块（官方 Web API + OAuth PKCE 网页登录） */
const spotifyModule: PlatformModule = {
  meta: {
    id: 'spotify',
    name: 'Spotify',
    icon: 'queue_music',
    capabilities: { read: true, write: true },
    loginType: 'web',
    webLogin: {
      url: `${TOKEN_HOST}/authorize`,
      cookieName: '',
      cookieUrl: TOKEN_HOST,
      oauth: { redirectUri: REDIRECT_URI },
    },
  },
  createAdapter: () => {
    // 平台模块不依赖 electron：主进程 fetch 转发为注入的 HttpHandler，测试可替换
    const handler: HttpHandler = async (request) => {
      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
      };
      if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = await request.arrayBuffer();
      }
      return fetch(request.url, init);
    };
    return new SpotifyAdapter(handler, {});
  },
};

export default spotifyModule;
