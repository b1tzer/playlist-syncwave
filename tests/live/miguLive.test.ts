/**
 * 咪咕音乐真实网络验收（默认跳过，不影响常规测试与 CI）：
 *   1. 一次性登录（手机号 + 短信验证码）：
 *        node scripts/migu-login.mjs [手机号]
 *      按提示输入手机号与短信验证码，pacmtoken 写入 .env.local。
 *   2. 运行本文件：
 *        LIVE_VERIFY=1 npx vitest run tests/live/miguLive.test.ts
 *
 * 覆盖 planning.md §5 v0.3 咪咕验收项：登录态、歌单/歌曲拉取、搜索、
 * 建单/加歌/重命名/删歌/删单、pacmtoken 保活轮换、日志无明文 pacmtoken。
 * 写接口来自社区清单，首次真机实测。
 *
 * 临时歌单命名唯一（SyncWave-Migu-Live-Test-<时间戳>），用例结束即删；
 * afterAll 另有兜底清理，即使中途失败也不污染账号。
 * 账号可能没有任何歌单：拉取歌单歌曲用例无歌单时先建临时歌单再取歌。
 * 仍需人工完成的两件事：首次短信验证码登录，以及界面视觉检查。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDefaultTransports } from '@core/logging';
import { FileLogTransport } from '../../src/main/logging/fileTransport';
import { MiguAdapter } from '../../src/platforms/migu';
import type { HttpHandler } from '../../src/platforms/httpHandler';
import type { PlatformSong } from '@core/models/platform';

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
const pacmtoken = process.env.MIGU_PACMTOKEN ?? envLocal.MIGU_PACMTOKEN ?? '';
const hasCreds = Boolean(pacmtoken);

run('咪咕音乐真实链路验收', () => {
  let migu: MiguAdapter;
  let userId = '';
  /** 保活轮换出的新 pacmtoken（仅内存中持有，用于断言日志脱敏，绝不输出） */
  let rotatedToken = '';
  /** 当天日志落盘目录（FileLogTransport 与应用主进程同款） */
  let logDir = '';
  /** 临时歌单 id（afterAll 兜底清理） */
  let tempPlaylistId = '';
  /** 搜索命中的歌曲（供建单加歌复用） */
  let matchedTracks: PlatformSong[] = [];

  beforeAll(() => {
    if (!hasCreds) return;
    logDir = mkdtempSync(join(tmpdir(), 'syncwave-migu-live-'));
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
      return fetch(request.url, init);
    };
    migu = new MiguAdapter(handler, {});
  }, 60_000);

  afterAll(async () => {
    if (tempPlaylistId) {
      try {
        await migu.deletePlaylist(pacmtoken, tempPlaylistId);
      } catch {
        // 兜底清理失败不掩盖用例结果；用户可在咪咕里手动删除
      }
      tempPlaylistId = '';
    }
    setDefaultTransports([]);
    if (logDir) rmSync(logDir, { recursive: true, force: true });
  });

  it('无凭证时提示配置方式（其余用例跳过）', () => {
    if (!hasCreds) {
      console.info(
        '咪咕 live 测试已跳过：未找到 MIGU_PACMTOKEN。' +
          '先运行 node scripts/migu-login.mjs 登录一次，再执行 ' +
          'LIVE_VERIFY=1 npx vitest run tests/live/miguLive.test.ts',
      );
    }
    expect(true).toBe(true);
  });

  it.skipIf(!hasCreds)(
    '登录态：网关校验通过，返回 userId/昵称（昵称抓不到时回退「咪咕用户」）',
    async () => {
      const account = await migu.getLoginStatus(pacmtoken);
      expect(account).not.toBeNull();
      expect(account!.userId).toBeTruthy();
      expect(account!.nickname).toBeTruthy();
      userId = account!.userId;
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '拉取歌单列表：返回数组（账号可能没有任何歌单）',
    async () => {
      const playlists = await migu.getUserPlaylists(pacmtoken, userId);
      expect(Array.isArray(playlists)).toBe(true);
      for (const p of playlists) {
        expect(p.id).toBeTruthy();
        expect(p.name).toBeTruthy();
      }
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '拉取歌单歌曲：无歌单时先建临时歌单再取歌',
    async () => {
      let targetId = '';
      let createdTemp = false;
      const playlists = await migu.getUserPlaylists(pacmtoken, userId);
      if (playlists.length > 0) {
        targetId = playlists[0].id;
      } else {
        const name = `SyncWave-Migu-Live-Test-${Date.now()}`;
        targetId = await migu.createPlaylist(pacmtoken, name);
        tempPlaylistId = targetId;
        createdTemp = true;
      }
      try {
        const songs = await migu.getPlaylistSongs(pacmtoken, targetId);
        expect(Array.isArray(songs)).toBe(true);
        if (songs.length > 0) {
          expect(songs[0].id).toBeTruthy();
          expect(songs[0].title).toBeTruthy();
        }
      } finally {
        if (createdTemp) {
          await migu.deletePlaylist(pacmtoken, targetId);
          tempPlaylistId = '';
        }
      }
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '搜索「晴天 周杰伦」：接口成功返回数组，有结果时首首带 id/标题/歌手',
    async () => {
      const results = await migu.searchSongs(pacmtoken, '晴天 周杰伦', 10);
      expect(Array.isArray(results)).toBe(true);
      if (results.length > 0) {
        expect(results[0].id).toBeTruthy();
        expect(results[0].title).toBeTruthy();
        const hit = results.find((s) => s.title.includes('晴天')) ?? results[0];
        expect(hit.artist).toBeTruthy();
        matchedTracks = results.slice(0, 3);
      }
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '建单/加歌/重命名/删歌/删单：临时歌单全流程，结束即删',
    async () => {
      const name = `SyncWave-Migu-Live-Test-${Date.now()}`;
      const playlistId = await migu.createPlaylist(pacmtoken, name);
      tempPlaylistId = playlistId;
      try {
        let picks = [...matchedTracks];
        if (picks.length === 0) {
          const seeds = await migu.searchSongs(pacmtoken, '晴天 周杰伦', 5);
          picks = seeds.slice(0, 3);
        }
        if (picks.length > 0) {
          await migu.addSongsToPlaylist(
            pacmtoken,
            playlistId,
            picks.map((s) => s.id),
          );
          let songs = await migu.getPlaylistSongs(pacmtoken, playlistId);
          if (!picks.every((p) => songs.some((s) => s.id === p.id))) {
            // 平台写入可能有秒级延迟：等 3 秒再读一次
            await new Promise((resolve) => setTimeout(resolve, 3000));
            songs = await migu.getPlaylistSongs(pacmtoken, playlistId);
          }
          expect(songs.map((s) => s.id)).toEqual(
            expect.arrayContaining(picks.map((p) => p.id)),
          );

          await migu.removeSongsFromPlaylist(pacmtoken, playlistId, [picks[0].id]);
          songs = await migu.getPlaylistSongs(pacmtoken, playlistId);
          expect(songs.some((s) => s.id === picks[0].id)).toBe(false);
        } else {
          console.info('咪咕搜索无结果，跳过加歌/删歌断言，仅验证建单/重命名/删单。');
        }

        const renamed = `${name}-renamed`;
        await migu.renamePlaylist(pacmtoken, playlistId, renamed);
        const playlists = await migu.getUserPlaylists(pacmtoken, userId);
        expect(playlists.find((p) => p.id === playlistId)?.name).toBe(renamed);
      } finally {
        await migu.deletePlaylist(pacmtoken, playlistId);
        tempPlaylistId = '';
        const playlists = await migu.getUserPlaylists(pacmtoken, userId);
        expect(playlists.some((p) => p.id === playlistId)).toBe(false);
      }
    },
    120_000,
  );

  it.skipIf(!hasCreds)(
    '保活：keepAlive 返回 alive:true，轮换出新 token 时记录（不断言具体值）',
    async () => {
      const result = await migu.keepAlive(pacmtoken);
      expect(result.alive).toBe(true);
      if (typeof result.cookie === 'string' && result.cookie) {
        rotatedToken = result.cookie;
      }
    },
    60_000,
  );

  it.skipIf(!hasCreds)(
    '日志脱敏：当日日志文件不含明文 pacmtoken',
    async () => {
      const pad = (n: number): string => String(n).padStart(2, '0');
      const d = new Date();
      const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const logFile = join(logDir, `app-${today}.log`);
      expect(existsSync(logFile)).toBe(true);
      const content = readFileSync(logFile, 'utf-8');
      expect(content).not.toContain(pacmtoken);
      if (rotatedToken) expect(content).not.toContain(rotatedToken);
    },
    30_000,
  );
});
