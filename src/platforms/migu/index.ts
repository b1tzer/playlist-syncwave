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
import { miguRsaEncrypt } from './rsa';

/** passport 登录域（验证码/公钥） */
const PASSPORT_HOST = 'https://passport.migu.cn';
/** 业务接口域（H5/app 通道） */
const APP_HOST = 'https://app.c.nf.migu.cn';
/** token 校验域 */
const GATEWAY_HOST = 'https://c.musicapp.migu.cn';
/** 图片资源根地址（接口返回相对路径时拼接） */
const IMG_HOST = 'https://d.musicapp.migu.cn';

/** 业务接口响应成功码 */
const SUCCESS_CODE = '000000';

/** 浏览器 UA：业务接口按 H5 通道伪装 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 凭证即 pacmtoken 字符串（业务接口经 Cookie 注入，登录态由上游轮换） */

/**
 * 咪咕音乐适配器（H5/app 接口通道）：
 * - 登录为手机号 + 短信验证码（passport 动态密码通道，RSA 加密表单）；
 * - 凭证为 pacmtoken：登录 token 经 token-validate 换取，业务请求经 Cookie 注入，
 *   上游会经 Set-Cookie 轮换新 token，适配器内存暂存并经保活持久化；
 * - 读写接口齐全（搜索/歌单/建单/加歌/删歌），来源为社区库接口清单与实测响应样本。
 */
export class MiguAdapter extends BasePlatformAdapter {
  readonly platform = 'migu';
  protected readonly platformLabel = '咪咕音乐';

  /** 上游轮换出的最新 pacmtoken（带 Cookie 的响应 Set-Cookie 回读），保活时持久化 */
  private latestToken: string | null = null;

  constructor(
    private readonly handle: HttpHandler,
    private readonly env: Record<string, string>,
  ) {
    super();
  }

  // ==============================
  // 扫码登录：咪咕无扫码接口，直接不支持
  // ==============================

  override async createQrLogin(_channel?: string): Promise<never> {
    throw new Error('咪咕音乐不支持扫码登录，请使用手机号验证码登录');
  }

  override async checkQrLogin(_key: string): Promise<never> {
    throw new Error('咪咕音乐不支持扫码登录，请使用手机号验证码登录');
  }

  protected async qrCreateKey(_channel?: string): Promise<string> {
    throw new Error('咪咕音乐不支持扫码登录，请使用手机号验证码登录');
  }

  protected async qrBuildImage(_key: string): Promise<string | undefined> {
    throw new Error('咪咕音乐不支持扫码登录，请使用手机号验证码登录');
  }

  protected async qrCheckStatus(_key: string): Promise<QrCheckRaw> {
    throw new Error('咪咕音乐不支持扫码登录，请使用手机号验证码登录');
  }

  // ==============================
  // 短信验证码登录
  // ==============================

  async sendSmsCode(phone: string): Promise<void> {
    const { modulus, exponent } = await this.fetchPublicKey();
    const encrypted = miguRsaEncrypt(phone, modulus, exponent);
    const params = new URLSearchParams({
      isAsync: 'true',
      msisdn: encrypted,
      captcha: '',
      sourceID: '220029',
      imgcodeType: '2',
      fingerPrint: randomHex32(),
      fingerPrintDetail: randomHex32(),
      _: String(Date.now()),
    });
    const res = await this.handle(
      new Request(`${PASSPORT_HOST}/login/dynamicpassword?${params.toString()}`, {
        headers: passportHeaders(),
      }),
      this.env,
    );
    const data = asObject(await parseJson(res));
    const status = pickString(data.status, data.code);
    if (!res.ok || status !== '2000') {
      const message = pickString(data.msg, data.message, data.info) ?? '验证码发送失败';
      const error = new Error(`咪咕音乐：${message}`);
      logHttpError(this.log, 'login.sms.send-failed', '咪咕验证码发送失败', error, {
        method: 'GET',
        url: `${PASSPORT_HOST}/login/dynamicpassword`,
        status: res.status,
        responseBody: data,
      });
      throw error;
    }
    this.log.info('login.sms.code-sent', '验证码已发送（手机号不记录）');
  }

  async smsLogin(phone: string, code: string): Promise<string> {
    const { modulus, exponent } = await this.fetchPublicKey();
    const params = new URLSearchParams({
      isAsync: 'true',
      msisdn: miguRsaEncrypt(phone, modulus, exponent),
      dynamicPassword: miguRsaEncrypt(code, modulus, exponent),
      captcha: '',
      appType: '',
      securityCode: '7619',
      sourceID: '220029',
      imgcodeType: '2',
      fingerPrint: randomHex32(),
      fingerPrintDetail: randomHex32(),
    });
    const res = await this.handle(
      new Request(`${PASSPORT_HOST}/authn/dynamicpassword`, {
        method: 'POST',
        headers: {
          ...passportHeaders(),
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      }),
      this.env,
    );
    const data = asObject(await parseJson(res));
    const status = pickString(data.status, data.code);
    const result = asObject(data.result);
    const token = pickString(result.token, data.token, result.pacmtoken, data.pacmtoken);
    if (!res.ok || status !== '2000' || !token) {
      const message = pickString(data.msg, data.message, data.info) ?? '登录失败，请检查验证码';
      const error = new Error(`咪咕音乐：${message}`);
      logHttpError(this.log, 'login.sms.failed', '咪咕验证码登录失败', error, {
        method: 'POST',
        url: `${PASSPORT_HOST}/authn/dynamicpassword`,
        status: res.status,
        responseBody: data,
      });
      throw error;
    }
    // passport token → pacmtoken（业务接口凭证），经 Set-Cookie 返回
    const pacmToken = await this.exchangePacmToken(token);
    if (!pacmToken) throw new Error('咪咕音乐：登录凭证换取失败，请重试');
    this.latestToken = pacmToken;
    this.log.info('login.sms.success', '验证码登录成功（凭证不记录）');
    return pacmToken;
  }

  /** 获取 passport RSA 公钥（十六进制 modulus/exponent） */
  private async fetchPublicKey(): Promise<{ modulus: string; exponent: string }> {
    const res = await this.handle(
      new Request(`${PASSPORT_HOST}/password/publickey`, {
        method: 'POST',
        headers: passportHeaders(),
      }),
      this.env,
    );
    const data = asObject(await parseJson(res));
    const result = asObject(data.result);
    const modulus = pickString(result.modulus);
    const exponent = pickString(result.publicExponent);
    if (!modulus || !exponent) {
      const error = new Error('咪咕音乐：获取登录公钥失败，请重试');
      logHttpError(this.log, 'login.sms.pubkey-failed', '获取咪咕登录公钥失败', error, {
        method: 'POST',
        url: `${PASSPORT_HOST}/password/publickey`,
        status: res.status,
        responseBody: data,
      });
      throw error;
    }
    return { modulus, exponent };
  }

  /** passport token → pacmtoken（token-validate 经 Set-Cookie 下发） */
  private async exchangePacmToken(token: string): Promise<string | undefined> {
    const url = `${GATEWAY_HOST}/user/h5/token-validate/v3.0?token=${encodeURIComponent(token)}&type=2&sourceId=220029&activityId=MUSIC-WWW`;
    const res = await this.handle(
      new Request(url, {
        headers: {
          'user-agent': BROWSER_UA,
          cookie: 'idmpauth=true@passport.migu.cn',
          origin: 'https://music.migu.cn',
          referer: 'https://music.migu.cn/',
        },
      }),
      this.env,
    );
    return readSetCookieToken(res.headers.get('set-cookie'));
  }

  // ==============================
  // 统一业务调用：Cookie 注入 + token 轮换回读
  // ==============================

  /**
   * 业务请求：pacmtoken 经 Cookie 注入，响应 Set-Cookie 可能轮换新 token。
   * 轮换出的新 token 存实例内存，由保活返回给主进程持久化。
   */
  private async call(
    method: string,
    url: string,
    credential: string,
    options: { body?: unknown; formHeaders?: boolean } = {},
  ): Promise<JsonObject> {
    const headers: Record<string, string> = {
      'user-agent': BROWSER_UA,
      referer: 'https://music.migu.cn/',
      cookie: `pacmtoken=${credential}`,
    };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const request = new Request(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const start = Date.now();
    const res = await this.handle(request, this.env);
    const durationMs = Date.now() - start;
    const rotated = readSetCookieToken(res.headers.get('set-cookie'));
    if (rotated) this.latestToken = rotated;
    const data = asObject(await parseJson(res));
    this.log.debug('http.call', '咪咕请求', { method, url, status: res.status, durationMs });
    if (!res.ok || pickString(data.code, data.status) !== SUCCESS_CODE) {
      const httpInfo = { method, url, status: res.status, responseBody: data };
      const code = pickString(data.code, data.status) ?? String(res.status);
      const message = pickString(data.info, data.message, data.msg) ?? '请求失败';
      if (res.status === 429) {
        const error = new SearchError('咪咕音乐：请求过于频繁，请稍后再试', false, true);
        logHttpError(this.log, 'http.call', '咪咕请求失败', error, httpInfo);
        throw error;
      }
      // 错误消息带状态码/业务码：doSearch 据此分类可重试性（5xx 重试）
      const error = new Error(`咪咕音乐：${message} (${code})`);
      logHttpError(this.log, 'http.call', '咪咕请求失败', error, httpInfo);
      throw error;
    }
    return data;
  }

  // ==============================
  // 读原语
  // ==============================

  protected async fetchLoginStatus(credential: string): Promise<LoginStatusRaw> {
    try {
      // 有效性校验：pacmtoken 网关直查
      const res = await this.handle(
        new Request(`${GATEWAY_HOST}/mgateway/api/checkPacMtoken`, {
          headers: { 'user-agent': BROWSER_UA, pacmtoken: credential },
        }),
        this.env,
      );
      const data = asObject(await parseJson(res));
      if (!res.ok || pickString(data.code, data.status) !== SUCCESS_CODE) {
        this.log.warn('login.status', '登录态校验失败', { status: res.status });
        return {};
      }
      // 昵称补充：用户信息接口（结构未实测，宽松兼容常见字段；抓不到回退默认昵称）
      const profile = await this.fetchProfile(credential);
      return {
        userId: profile.userId ?? 'migu-user',
        nickname: profile.nickname ?? '咪咕用户',
        ...(profile.account ? { account: profile.account } : {}),
      };
    } catch (e) {
      // 网络异常继续上抛；凭证失效按未登录处理
      if (e instanceof Error && !e.message.includes('(000000)') && isAuthFailure(e)) {
        return {};
      }
      throw e;
    }
  }

  /** 用户信息（昵称/账号）：失败静默，登录有效性不依赖此接口 */
  private async fetchProfile(
    credential: string,
  ): Promise<{ userId?: string; nickname?: string; account?: string }> {
    try {
      const data = await this.call('GET', `${APP_HOST}/pc/user/h5/queryUserInfo/v1.0`, credential);
      const info = asObject(data.data ?? data.result ?? data);
      const nickname = pickString(
        info.nickname,
        info.nickName,
        info.userNickname,
        info.nick,
        info.name,
      );
      const account = pickString(info.msisdn, info.phone, info.mobile);
      const userId = pickString(info.userId, info.uid, info.userid, info.miguId);
      return { userId, nickname, account };
    } catch {
      return {};
    }
  }

  protected async doKeepAlive(credential: string): Promise<KeepAliveResult> {
    try {
      // 校验登录态；上游轮换过 token 时把新凭证交还主进程持久化
      const raw = await this.fetchLoginStatus(credential);
      if (!raw.userId) return { alive: false };
      const rotated =
        this.latestToken && this.latestToken !== credential ? this.latestToken : undefined;
      if (rotated) this.log.info('keepalive.check', 'pacmtoken 已轮换，凭证续期');
      return { alive: true, cookie: rotated };
    } catch (e) {
      // 网络波动由模板方法兜底保持现状；凭证失效明确下线
      if (isAuthFailure(e)) return { alive: false };
      throw e;
    }
  }

  protected async fetchPlaylists(credential: string, _userId: string): Promise<PlatformPlaylist[]> {
    const items: JsonObject[] = [];
    // 防御上限 100 页，翻到空页为止
    for (let page = 1; page <= 100; page++) {
      const data = await this.call(
        'GET',
        `${APP_HOST}/user/h5/my-music-list/v1.0?queryType=0&pageNo=${page}&pageSize=50`,
        credential,
      );
      const list = extractList(data).map((item) => asObject(item));
      if (list.length === 0) break;
      items.push(...list);
      if (list.length < 50) break;
    }
    return items.map((item) => {
      const id = pickString(item.musicListId, item.playlistId, item.id);
      const cover = pickString(item.img, item.originalImgUrl, item.coverUrl, item.cover);
      return {
        id: id ?? '',
        name: pickString(item.title, item.name) ?? '未命名歌单',
        songCount: typeof item.musicNum === 'number' ? item.musicNum : undefined,
        coverUrl: resolveImgUrl(cover),
        ownerId: pickString(item.ownerId, item.userId),
      };
    });
  }

  protected async fetchPlaylistSongs(
    credential: string,
    playlistId: string,
  ): Promise<PlatformSong[]> {
    const songs: JsonObject[] = [];
    // 防御上限 100 页，翻到空页为止
    for (let page = 1; page <= 100; page++) {
      const data = await this.call(
        'GET',
        `${APP_HOST}/MIGUM3.0/resource/playlist/song/v2.0?pageNo=${page}&pageSize=100&playlistId=${encodeURIComponent(playlistId)}`,
        credential,
      );
      const list = asArray(asObject(data.data).songList).map((s) => asObject(s));
      if (list.length === 0) break;
      songs.push(...list);
      if (list.length < 100) break;
    }
    return songs.map(mapSong);
  }

  protected async doSearch(
    credential: string,
    keyword: string,
    _limit: number,
    page = 1,
  ): Promise<PlatformSong[]> {
    try {
      const data = await this.call(
        'GET',
        `${APP_HOST}/bmw/search/song/v1.0?pageNo=${page}&text=${encodeURIComponent(keyword)}`,
        credential,
      );
      const items = asArray(asObject(data.data).items).map((item) => {
        // 实测结构：data.items[].song；兼容条目直接为歌曲对象的协议变体
        const entry = asObject(item);
        const song = entry.song;
        return asObject(song ?? entry);
      });
      return items.map(mapSong);
    } catch (e) {
      if (e instanceof SearchError) throw e;
      const message = e instanceof Error ? e.message : '搜索请求失败';
      // 消息附带的 (NNN) 可能是业务码（6 位）或 HTTP 状态（3 位）：仅 HTTP 5xx 判可重试
      const statusMatch = message.match(/\((\d+)\)/);
      const status = statusMatch ? Number(statusMatch[1]) : undefined;
      const http5xx = status !== undefined && status >= 500 && status < 600;
      const retryable = status === undefined || http5xx;
      this.log.warn('search.songs', '搜索请求失败', { keyword, status, retryable, message });
      throw new SearchError(message, retryable, status === 429);
    }
  }

  // ==============================
  // 写原语（端点来自社区库接口清单，登录态行为待实测）
  // ==============================

  protected async doCreatePlaylist(credential: string, name: string): Promise<string> {
    try {
      const data = await this.call(
        'POST',
        `${APP_HOST}/pc/open/api/music-list/add/v2.0`,
        credential,
        { body: { title: name, channel: '23', type: 'self_build' } },
      );
      const inner = asObject(data.data ?? data.result);
      const id = pickString(inner.id, inner.musicListId, asObject(inner.result).id);
      if (!id) {
        // 真机实测：HTTP 成功（code=000000）但响应未携带可解析的歌单 id，歌单实际已创建
        // （重试同名会报 100001 名称已存在）。按酷狗同款策略回读歌单列表按名称兜底找回 id。
        this.log.warn('playlist.create-no-id', '建单响应未携带歌单 id，回读列表兜底', {
          name,
          sample: data,
        });
        const hit = await this.findPlaylistByName(credential, name);
        if (!hit?.id) {
          this.log.error('playlist.create-fallback-miss', '回读列表未找到刚创建的歌单', {
            name,
          });
          throw new Error('咪咕音乐：创建歌单失败');
        }
        this.log.info('playlist.create-fallback-hit', '回读列表找回歌单 id', {
          name,
          id: hit.id,
        });
        return hit.id;
      }
      return id;
    } catch (e) {
      // 名称已存在（100001）：同名检测漏网/竞态兜底——幂等复用已有歌单继续增量同步，
      // 不再让任务整体失败；回读不到时保持原错误抛出。
      if (e instanceof Error && e.message.includes('(100001)')) {
        this.log.warn('playlist.create-name-exists', '目标平台已存在同名歌单，回读列表复用', {
          name,
        });
        const hit = await this.findPlaylistByName(credential, name);
        if (hit?.id) {
          this.log.info('playlist.create-name-exists-reused', '复用已有歌单继续同步', {
            name,
            id: hit.id,
          });
          return hit.id;
        }
      }
      throw e;
    }
  }

  /** 按名称回读歌单列表找回 id（平台列表可能有秒级同步延迟：未找到时稍等重试一次） */
  private async findPlaylistByName(
    credential: string,
    name: string,
  ): Promise<PlatformPlaylist | undefined> {
    let rows = await this.fetchPlaylists(credential, '');
    let hit = rows.find((r) => r.name.trim() === name.trim());
    if (!hit) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      rows = await this.fetchPlaylists(credential, '');
      hit = rows.find((r) => r.name.trim() === name.trim());
    }
    if (!hit) {
      this.log.warn('playlist.name-lookup-miss', '按名称回读列表未找到歌单', {
        name,
        sample: rows.slice(0, 3).map((r) => r.name),
      });
    }
    return hit;
  }

  protected async doAddSongs(
    credential: string,
    playlistId: string,
    songIds: string[],
  ): Promise<void> {
    // 每批 100 个 contentId 写入（批量上限未公开，按保守值分批）
    for (let i = 0; i < songIds.length; i += 100) {
      const batch = songIds.slice(i, i + 100);
      await this.call('POST', `${APP_HOST}/pc/user/api/add-music-list-song/v1.0`, credential, {
        body: { id: playlistId, contentIds: batch },
      });
      this.log.debug('playlist.add-songs', '写入一批歌曲', { playlistId, batch: batch.length });
    }
  }

  protected async doRenamePlaylist(
    credential: string,
    playlistId: string,
    name: string,
  ): Promise<void> {
    await this.call('POST', `${APP_HOST}/pc/user/h5-import-musiclist/v1.0`, credential, {
      body: { title: name, channel: '23', id: playlistId, songflag: '0' },
    });
  }

  protected async doDeletePlaylist(credential: string, playlistId: string): Promise<void> {
    await this.call(
      'GET',
      `${APP_HOST}/pc/v1.0/user/deleteMusicList.do?channel=23&id=${encodeURIComponent(playlistId)}`,
      credential,
    );
  }

  protected async doRemoveSongs(
    credential: string,
    playlistId: string,
    songIds: string[],
  ): Promise<void> {
    // 删除接口单曲调用，逐个移除
    for (const songId of songIds) {
      await this.call('POST', `${APP_HOST}/pc/user/h5-import-musiclist/v1.0`, credential, {
        body: { channel: '23', songflag: '2', contentId: songId, id: playlistId },
      });
    }
  }
}

// ==============================
// 工具函数
// ==============================

function passportHeaders(): Record<string, string> {
  return {
    'user-agent': BROWSER_UA,
    host: 'passport.migu.cn',
    origin: 'https://passport.migu.cn',
    referer: 'https://passport.migu.cn/login',
  };
}

function randomHex32(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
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

/** 从 Set-Cookie 头提取 pacmtoken（token 轮换回读） */
function readSetCookieToken(setCookie: string | null): string | undefined {
  if (!setCookie) return undefined;
  const match = setCookie.match(/(?:^|,)\s*pacmtoken=([^;]+)/);
  if (!match) return undefined;
  const value = decodeURIComponent(match[1] ?? '');
  return value || undefined;
}

/** 凭证失效判定：网关校验失败或 HTTP 401/403 */
function isAuthFailure(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return /401|403/.test(e.message) || e.message.includes('登录');
}

/** 宽松提取列表响应中的数组（社区接口未实测，兼容多种包裹结构） */
function extractList(data: JsonObject): unknown[] {
  const inner = asObject(data.data ?? data.result ?? data);
  for (const key of ['list', 'items', 'musicList', 'playlists', 'myList']) {
    const value = inner[key];
    if (Array.isArray(value) && value.length > 0) return value;
  }
  return Array.isArray(inner) ? inner : [];
}

/** 封面相对路径 → 完整 https 地址 */
function resolveImgUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const full = url.startsWith('http') ? url : `${IMG_HOST}${url.startsWith('/') ? '' : '/'}${url}`;
  return toHttps(full);
}

function mapSong(item: JsonObject): PlatformSong {
  const singers = asArray(item.singerList).map((s) => asObject(s));
  const identifiers = {
    albumId: pickString(item.albumId),
    singerIds: singers.map((s) => pickString(s.id)).filter((id): id is string => Boolean(id)),
  };
  const durationSec = Number(item.duration);
  return {
    id: pickString(item.contentId, item.songId) ?? '',
    title: pickString(item.songName, item.name) ?? '未知歌曲',
    artist: artistNames(singers),
    album: pickString(item.album),
    coverUrl: resolveImgUrl(pickString(item.img1, item.img, item.coverUrl)),
    durationMs: Number.isFinite(durationSec) ? durationSec * 1000 : undefined,
    identifiers: compactIdentifiers(identifiers),
  };
}

/** 咪咕音乐平台插件模块（手机号短信验证码登录） */
const miguModule: PlatformModule = {
  meta: {
    id: 'migu',
    name: '咪咕音乐',
    icon: 'music_note',
    capabilities: { read: true, write: true },
    loginType: 'sms',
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
    return new MiguAdapter(handler, {});
  },
};

export default miguModule;
