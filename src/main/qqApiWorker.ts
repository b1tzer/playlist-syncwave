/**
 * QQ 音乐 API 子进程入口（Electron utilityProcess）：
 * 库 `@yakult-green-tea/qq-music-api` 的 Node 模式加载副作用会启动内置 Koa 服务（含 MQTT），
 * 历史版本直接在主进程 require（进程内 HTTP 服务 + 全局 env 污染 + EPIPE 崩溃面），
 * 现收敛到本子进程：服务崩了只挂子进程，主进程与渲染层不受影响。
 *
 * 与主进程的通信协议（process.parentPort 消息）：
 * - 子 → 主：{ type: 'ready', port } 服务就绪（含实际监听端口）
 * - 主 → 子：{ type: 'request', id, method, url, headers: [k,v][], body?: Uint8Array }
 * - 子 → 主：{ type: 'response', id, status, headers: [k,v][], setCookie: string[], body: Uint8Array }
 * - 子 → 主：{ type: 'error', id, message } 请求执行失败
 *
 * 由 electron-vite 经 `?modulePath` 导入构建，测试/live 验证不依赖本入口
 * （单测走注入 HttpHandler，live 走 scripts/qq-api-server.mjs 独立 HTTP 服务）。
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import type { MessagePort } from 'node:worker_threads';

interface QqRequest {
  type: 'request';
  id: number;
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body?: Uint8Array;
}

/** 找一个空闲端口（拿到端口后 close 再交给库使用，窗口极小） */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 3200;
      srv.close(() => resolve(port));
    });
  });
}

/** 会话密钥跨重启稳定：读 userData/qq-session-secret，缺失则生成 */
function loadSessionSecret(userDataDir: string): string {
  const file = join(userDataDir, 'qq-session-secret');
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf-8').trim();
    if (existing.length >= 32) return existing;
  }
  const secret = randomBytes(32).toString('base64');
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(file, secret, 'utf-8');
  return secret;
}

const parentPort = (process as unknown as { parentPort?: MessagePort }).parentPort;

async function main(): Promise<void> {
  if (!parentPort) {
    // 非 utilityProcess 环境（不应发生）：退出并输出原因
    console.error('qqApiWorker 必须在 Electron utilityProcess 中运行');
    process.exit(1);
  }
  const port = parentPort;
  const userDataDir = process.env['QQ_API_USER_DATA'];
  if (!userDataDir) {
    console.error('qqApiWorker 缺少 QQ_API_USER_DATA 环境变量');
    process.exit(1);
  }

  // 端口/会话密钥/状态文件就绪后再加载库（库在 require 时读这些 env 并启动 Koa）
  const listenPort = await findFreePort();
  process.env['PORT'] = String(listenPort);
  process.env['QQ_SESSION_SECRET'] = loadSessionSecret(userDataDir);
  process.env['QQ_AUTH_STATE_PATH'] = join(userDataDir, 'qq-device.json');
  process.env['QQ_AUTH_SESSION_PATH'] = join(userDataDir, 'qq-session.json');

  // 根模块加载副作用：启动 Koa 服务（MQTT 支持 qqmusic 通道）
  createRequire(import.meta.url)('@yakult-green-tea/qq-music-api');

  const baseUrl = `http://127.0.0.1:${listenPort}`;
  port.postMessage({ type: 'ready', port: listenPort });

  port.on('message', (event: { data: unknown }) => {
    const msg = event.data as QqRequest;
    if (!msg || msg.type !== 'request') return;
    void handleRequest(msg);
  });

  async function handleRequest(msg: QqRequest): Promise<void> {
    try {
      const url = new URL(msg.url);
      const target = `${baseUrl}${url.pathname}${url.search}`;
      const headers = new Headers(msg.headers);
      const res = await fetch(target, {
        method: msg.method,
        headers,
        body:
          msg.body && msg.method !== 'GET' && msg.method !== 'HEAD'
            ? new Uint8Array(msg.body)
            : undefined,
      });
      const body = new Uint8Array(await res.arrayBuffer());
      port.postMessage({
        type: 'response',
        id: msg.id,
        status: res.status,
        headers: [...res.headers.entries()],
        setCookie: res.headers.getSetCookie(),
        body,
      });
    } catch (e) {
      port.postMessage({
        type: 'error',
        id: msg.id,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

void main();
