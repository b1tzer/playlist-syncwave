/**
 * QQ 音乐 API 子进程宿主（主进程侧）：
 * 经 utilityProcess fork `qqApiWorker`，把「请求 → 响应」转发协议封装为
 * 平台适配器可用的 `HttpHandler`（Request → Response），对上层完全透明。
 *
 * 崩溃隔离：Koa/MQTT 服务崩了只挂子进程，本模块把 in-flight 请求全部以
 * 「QQ音乐服务异常」reject，适配器按网络错误重试语义处理；应用退出时随主进程终止。
 */
import { app, utilityProcess, type UtilityProcess } from 'electron';
import type { HttpHandler } from '../platforms/httpHandler';
import forkPath from './qqApiWorker?modulePath';
import { createLogger } from '@core/logging';

const log = createLogger({ module: 'qq.api-process' });

interface WorkerResponse {
  type: 'response';
  id: number;
  status: number;
  headers: Array<[string, string]>;
  setCookie: string[];
  body: Uint8Array;
}

interface WorkerError {
  type: 'error';
  id: number;
  message: string;
}

interface WorkerReady {
  type: 'ready';
  port: number;
}

interface PendingRequest {
  resolve: (res: Response) => void;
  reject: (e: Error) => void;
}

const DOWN_MESSAGE = 'QQ音乐服务不可用，请稍后重试';

export interface QqApiHost {
  handler: HttpHandler;
  dispose: () => void;
}

export function startQqApiHost(): QqApiHost {
  const child: UtilityProcess = utilityProcess.fork(forkPath, [], {
    serviceName: 'qq-music-api',
    env: { ...process.env, QQ_API_USER_DATA: app.getPath('userData') },
  });

  let nextId = 1;
  const pending = new Map<number, PendingRequest>();
  let down = false;
  // fork 时立即创建 ready 门（懒创建会让先到的 ready 事件落空，请求永久挂起）
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const failAll = (message: string) => {
    down = true;
    rejectReady(new Error(message));
    for (const [, p] of pending) {
      p.reject(new Error(message));
    }
    pending.clear();
  };

  child.on('message', (msg: WorkerReady | WorkerResponse | WorkerError) => {
    if (msg.type === 'ready') {
      log.info('worker.ready', 'QQ音乐子进程服务就绪', { port: msg.port });
      resolveReady();
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.type === 'error') {
      p.reject(new Error(msg.message || DOWN_MESSAGE));
      return;
    }
    try {
      const headers = new Headers();
      for (const [k, v] of msg.headers) {
        // set-cookie 经 getSetCookie 单独回传，entries 里的合并值跳过避免重复
        if (k.toLowerCase() === 'set-cookie') continue;
        headers.append(k, v);
      }
      for (const cookie of msg.setCookie) headers.append('set-cookie', cookie);
      p.resolve(new Response(msg.body as unknown as BodyInit, { status: msg.status, headers }));
    } catch (e) {
      p.reject(e instanceof Error ? e : new Error(String(e)));
    }
  });

  child.on('exit', (code) => {
    log.error('worker.exit', 'QQ音乐子进程退出', undefined, { code });
    failAll(DOWN_MESSAGE);
  });

  app.once('will-quit', () => {
    if (!down) child.kill();
  });

  const handler: HttpHandler = async (request) => {
    if (down) throw new Error(DOWN_MESSAGE);
    // ready 前挂起请求（fork 到 Koa 启动通常数百毫秒；exit 会 reject ready 让请求快速失败）
    await ready;
    const id = nextId++;
    const body =
      request.body && request.method !== 'GET' && request.method !== 'HEAD'
        ? new Uint8Array(await request.arrayBuffer())
        : undefined;
    const response = await new Promise<Response>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.postMessage({
        type: 'request',
        id,
        method: request.method,
        url: request.url,
        headers: [...request.headers.entries()],
        body,
      });
    });
    return response;
  };

  return {
    handler,
    dispose: () => {
      failAll(DOWN_MESSAGE);
      child.kill();
    },
  };
}
