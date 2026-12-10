/**
 * Spotify 真实网络验收（默认跳过，不影响常规测试与 CI）：
 *   1. 一次性登录（PKCE 公共客户端，无需 Client Secret）：
 *        node scripts/spotify-login.mjs
 *      按提示在浏览器里用 Wk 账号登录一次，refresh token 写入 .env.local。
 *   2. 运行本文件：
 *        LIVE_VERIFY=1 npx vitest run tests/live/spotifyLive.test.ts
 *
 * 覆盖 planning.md §5 v0.3 Spotify 验收项：登录态、歌单/歌曲拉取、搜索
 * （含 isrc: 精确搜索）、建单/加歌/重命名/删歌/删单、跨平台同步的 ISRC
 * 匹配、access token 过期自动刷新、日志无明文 token。
 *
 * 临时歌单命名唯一（SyncWave-Live-Test-<时间戳>），用例结束即删；
 * afterAll 另有兜底清理，即使中途失败也不污染账号。
 * 仍需人工完成的两件事：首次 OAuth 浏览器登录，以及界面视觉检查。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDefaultTransports } from '@core/logging';
import { FileLogTransport } from '../../src/main/logging/fileTransport';
import { SpotifyAdapter } from '../../src/platforms/spotify';
import type { HttpHandler } from '../../src/platforms/httpHandler';
import type { PlatformSong } from '@core/models/platform';
import { findBestMatch } from '@core/matcher/matchSong';
import { normalizeIsrc } from '@core/matcher/isrc';

const run = describe.skipIf(!process.env.LIVE_VERIFY);

/** 读 .env.local（KEY=VALUE 行）+ 环境变量；不引入 dotenv 依赖 */
function loadEnvLocal(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = join(process.cwd(), '.env.local');
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    if (key && value) out[key] = value;
  }
  return out;
}

const envLocal = loadEnvLocal();
const refreshToken = process.env.SPOTIFY_REFRESH_TOKEN ?? envLocal.SPOTIFY_REFRESH_TOKEN ?? '';
const hasCreds = Boolean(refreshToken);

/** 凭证串：有未过期 access token 就用它，否则用过期占位强制走刷新路径 */
function buildCredential(): string {
  const accessToken = process.env.SPOTIFY_ACCESS_TOKEN ?? envLocal.SPOTIFY_ACCESS_TOKEN ?? '';
  const expiresAt = Number(process.env.SPOTIFY_EXPIRES_AT ?? envLocal.SPOTIFY_EXPIRES_AT ?? 0);
  const usable = accessToken && Number.isFinite(expiresAt) && expiresAt > Date.now() + 60_000;
  return JSON.stringify({
    v: 1,
    accessToken: usable ? accessToken : 'expired-placeholder',
    refreshToken,
    expiresAt: usable ? expiresAt : 0,
  });
}

run('Spotify 真实链路验收', () => {
  let spotify: SpotifyAdapter;
  let userId = '';
  /** 本轮刷新拿到的真实 access token（仅内存中持有，用于断言日志脱敏，绝不输出） */
  let liveAccessToken = '';
  /** 记录到的 refresh_token 换取调用次数 */
  let refreshCalls = 0;
  /** 当天日志落盘目录（FileLogTransport 与应用主进程同款） */
  let logDir = '';
  /** 临时歌单 id（afterAll 兜底清理） */
  let tempPlaylistId = '';
  /** isrc: 搜索命中的歌曲（供建单加歌复用） */
  let matchedTrack: PlatformSong | null = null;

  beforeAll(() => {
    if (!hasCreds) return;
    logDir = mkdtempSync(join(tmpdir(), 'syncwave-spotify-live-'));
    const fileTransport = new FileLogTransport(logDir);
    fileTransport.init();
    setDefaultTransports([fileTransport]);

    const handler: HttpHandler = async (request) => {
      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
      };
      if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = await request.arrayBuffer();
      }
      const res = await fetch(request.url, init);
      if (request.url.startsWith('https://accounts.spotify.com/api/token')) {
        refreshCalls += 1;
        try {
          const data = JSON.parse(await res.clone().text()) as { access_token?: unknown };
          if (typeof data.access_token === 'string') liveAccessToken = data.access_token;
        } catch {
          // token 响应解析失败不影响主流程
        }
      }
      return res;
    };
    spotify = new SpotifyAdapter(handler, {});
  }, 60_000);

  afterAll(async () => {
    if (tempPlaylistId) {
      try {
        await spotify.deletePlaylist(buildCredential(), tempPlaylistId);
      } catch {
        // 兜底清理失败不掩盖用例结果；用户可在 Spotify 里手动删除
      }
      tempPlaylistId = '';
    }
    setDefaultTransports([]);
    if (logDir) rmSync(logDir, { recursive: true, force: true });
  });

  it('无凭证时提示配置方式（其余用例跳过）', () => {
    if (!hasCreds) {
      console.info(
        'Spotify live 测试已跳过：未找到 SPOTIFY_REFRESH_TOKEN。' +
          '先运行 node scripts/spotify-login.mjs 登录一次，再执行 ' +
          'LIVE_VERIFY=1 npx vitest run tests/live/spotifyLive.test.ts',
      );
    }
    expect(true).toBe(true);
  });

  it.skipIf(!hasCreds)(
    '登录态：/v1/me 返回 Wk 账号昵称/邮箱',
    async () => {
      const account = await spotify.getLoginStatus(buildCredential());
      expect(account).not.toBeNull();
      expect(account!.userId).toBeTruthy();
      expect(account!.nickname).toBeTruthy();
      userId = account!.userId;
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '过期 access token 自动刷新并拿到新 token',
    async () => {
      const before = refreshCalls;
      const account = await spotify.getLoginStatus(buildCredential());
      expect(account).not.toBeNull();
      expect(refreshCalls).toBeGreaterThan(before);
      expect(liveAccessToken).toBeTruthy();
      expect(liveAccessToken).not.toBe('expired-placeholder');
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '拉取歌单列表：非空且字段形状正确',
    async () => {
      const playlists = await spotify.getUserPlaylists(buildCredential(), userId);
      expect(playlists.length).toBeGreaterThan(0);
      expect(playlists[0].id).toBeTruthy();
      expect(playlists[0].name).toBeTruthy();
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '拉取歌单歌曲：取首个非空歌单，歌曲带标题/歌手',
    async () => {
      const playlists = await spotify.getUserPlaylists(buildCredential(), userId);
      const target = playlists.find((p) => (p.songCount ?? 0) > 0) ?? playlists[0];
      const songs = await spotify.getPlaylistSongs(buildCredential(), target.id);
      expect(songs.length).toBeGreaterThan(0);
      expect(songs[0].id).toBeTruthy();
      expect(songs[0].title).toBeTruthy();
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '搜索：标题+歌手命中，isrc: 精确搜索命中同一首',
    async () => {
      const results = await spotify.searchSongs(buildCredential(), '晴天 周杰伦', 10);
      expect(results.length).toBeGreaterThan(0);
      const top = results.find((s) => s.title.includes('晴天')) ?? results[0];
      expect(top.artist).toContain('周杰伦');
      const isrc = top.identifiers?.isrc;
      expect(normalizeIsrc(isrc)).toBeTruthy();
      const exact = await spotify.searchSongs(buildCredential(), `isrc:${isrc}`, 10);
      expect(exact.some((s) => s.id === top.id)).toBe(true);
      matchedTrack = top;
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '跨平台同步匹配：网易云歌曲 → Spotify 候选，匹配器选中带 ISRC 的同一录音',
    async () => {
      const require = createRequire(import.meta.url);
      const { NeteaseAdapter } = await import('../../src/platforms/netease');
      const ncm = require('NeteaseCloudMusicApi') as Record<
        string,
        (q?: unknown) => Promise<unknown>
      >;
      const netease = new NeteaseAdapter(ncm);
      const source = await netease.searchSongs('', '晴天 周杰伦', 5);
      expect(source.length).toBeGreaterThan(0);
      const query = source[0];
      const candidates = await spotify.searchSongs(
        buildCredential(),
        `${query.title} ${query.artist}`,
        10,
      );
      expect(candidates.length).toBeGreaterThan(0);
      const best = findBestMatch(
        { title: query.title, artist: query.artist },
        candidates.map((c) => ({
          id: c.id,
          title: c.title,
          artist: c.artist,
          album: c.album,
          durationMs: c.durationMs,
        })),
      );
      expect(best).not.toBeNull();
      expect(best!.matched).toBe(true);
      const winner = candidates.find((c) => c.id === best!.candidate.id)!;
      expect(normalizeIsrc(winner.identifiers?.isrc)).toBeTruthy();
      matchedTrack = winner;
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '建单/加歌/重命名/删歌/删单：临时歌单全流程，结束即删',
    async () => {
      const name = `SyncWave-Live-Test-${Date.now()}`;
      const playlistId = await spotify.createPlaylist(buildCredential(), name);
      tempPlaylistId = playlistId;
      try {
        const seeds = await spotify.searchSongs(buildCredential(), '晴天 周杰伦', 5);
        const picks = [
          ...(matchedTrack ? [matchedTrack] : []),
          ...seeds.filter((s) => s.id !== matchedTrack?.id),
        ].slice(0, 3);
        expect(picks.length).toBe(3);
        await spotify.addSongsToPlaylist(
          buildCredential(),
          playlistId,
          picks.map((s) => s.id),
        );
        let songs = await spotify.getPlaylistSongs(buildCredential(), playlistId);
        expect(songs).toHaveLength(3);

        const renamed = `${name}-renamed`;
        await spotify.renamePlaylist(buildCredential(), playlistId, renamed);
        const playlists = await spotify.getUserPlaylists(buildCredential(), userId);
        expect(playlists.find((p) => p.id === playlistId)?.name).toBe(renamed);

        await spotify.removeSongsFromPlaylist(buildCredential(), playlistId, [picks[0].id]);
        songs = await spotify.getPlaylistSongs(buildCredential(), playlistId);
        expect(songs).toHaveLength(2);
        expect(songs.some((s) => s.id === picks[0].id)).toBe(false);
      } finally {
        await spotify.deletePlaylist(buildCredential(), playlistId);
        tempPlaylistId = '';
        const playlists = await spotify.getUserPlaylists(buildCredential(), userId);
        expect(playlists.some((p) => p.id === playlistId)).toBe(false);
      }
    },
    120_000,
  );

  it.skipIf(!hasCreds)(
    '日志脱敏：当日日志文件不含明文 access/refresh token',
    async () => {
      expect(liveAccessToken).toBeTruthy();
      const pad = (n: number): string => String(n).padStart(2, '0');
      const d = new Date();
      const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const logFile = join(logDir, `app-${today}.log`);
      expect(existsSync(logFile)).toBe(true);
      const content = readFileSync(logFile, 'utf-8');
      expect(content).not.toContain(liveAccessToken);
      expect(content).not.toContain(refreshToken);
    },
    30_000,
  );
});
