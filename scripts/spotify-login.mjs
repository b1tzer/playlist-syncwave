/* global console, fetch, process, setTimeout, URL, URLSearchParams */
/**
 * Spotify 一次性登录（PKCE 公共客户端，无需 Client Secret）：
 *   node scripts/spotify-login.mjs
 *
 * 在浏览器里用 Wk 账号登录一次，授权后回调到本地
 * http://127.0.0.1:8898/callback，本脚本用授权码换 token，
 * 只把 refresh token 写入 .env.local（access token 1 小时过期，不存）。
 * 之后运行：
 *   LIVE_VERIFY=1 npx vitest run tests/live/spotifyLive.test.ts
 *
 * Client ID 与 src/platforms/spotify/index.ts 的 CLIENT_ID 一致：
 * 公开标识不是密钥，可随代码提交；全程不出现、不写入 Client Secret。
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CLIENT_ID = '3b825766d9d941ca9c859693b065062d';
const REDIRECT_URI = 'http://127.0.0.1:8898/callback';
const SCOPES = [
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-public',
  'playlist-modify-private',
  'user-read-email',
].join(' ');
const ENV_FILE = join(process.cwd(), '.env.local');

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function openBrowser(url) {
  const opener =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(opener, args, { stdio: 'ignore' }, (error) => {
    if (error) {
      console.log(`无法自动打开浏览器，请手动访问：\n${url}`);
    }
  });
}

/** 更新 .env.local：保留其他行，只替换/新增 SPOTIFY_REFRESH_TOKEN */
function writeRefreshToken(token) {
  const lines = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf-8').split('\n') : [];
  let replaced = false;
  const next = lines.map((line) => {
    if (/^\s*SPOTIFY_REFRESH_TOKEN\s*=/.test(line)) {
      replaced = true;
      return `SPOTIFY_REFRESH_TOKEN=${token}`;
    }
    return line;
  });
  if (!replaced) next.push(`SPOTIFY_REFRESH_TOKEN=${token}`);
  writeFileSync(ENV_FILE, `${next.join('\n').replace(/\n+$/, '')}\n`, 'utf-8');
}

async function main() {
  const verifier = base64url(randomBytes(64));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    show_dialog: 'true',
  });
  const authUrl = `https://accounts.spotify.com/authorize?${params.toString()}`;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', REDIRECT_URI);
    if (url.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (error || !code) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>登录失败</h1><p>未拿到授权码，请关闭本页后重新运行脚本。</p>');
      console.error(`授权失败：${error ?? '缺少授权码'}，请重新运行脚本。`);
      server.close();
      process.exitCode = 1;
      return;
    }
    try {
      const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT_URI,
          client_id: CLIENT_ID,
          code_verifier: verifier,
        }).toString(),
      });
      const data = await tokenRes.json();
      if (!tokenRes.ok || typeof data.refresh_token !== 'string') {
        throw new Error(`换 token 失败（${tokenRes.status}）`);
      }
      writeRefreshToken(data.refresh_token);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>登录成功</h1><p>refresh token 已写入 .env.local，可以关闭本页。</p>');
      console.log('登录成功：refresh token 已写入 .env.local（access token 未保存）。');
      console.log('下一步：LIVE_VERIFY=1 npx vitest run tests/live/spotifyLive.test.ts');
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>登录失败</h1><p>换 token 出错，请关闭本页后重新运行脚本。</p>');
      console.error(`换 token 失败：${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    } finally {
      server.close();
    }
  });

  server.listen(8898, '127.0.0.1', () => {
    console.log('正在打开浏览器，请用 Wk Spotify 账号登录并授权…');
    console.log('如果浏览器没有自动打开，请手动访问：');
    console.log(authUrl);
    openBrowser(authUrl);
  });

  setTimeout(() => {
    console.error('5 分钟内未完成授权，已退出；请重新运行脚本。');
    server.close();
    process.exitCode = 1;
  }, 5 * 60_000).unref();
}

main();
