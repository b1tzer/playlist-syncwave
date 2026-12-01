/* eslint-disable @typescript-eslint/no-require-imports */
/* global process, console, require, __dirname, setTimeout, clearTimeout, Buffer */
/**
 * QQ 音乐 utilityProcess 冒烟验证脚本（真实链路）：
 * fork 构建产物的 qqApiWorker → 等 ready → 经消息通道发一个匿名真实请求
 * （扫码 key 生成接口）→ 打印响应 → 退出。
 * 运行：npx electron scripts/qq-worker-smoke.cjs（需先 npm run build）。
 * 打包形态验证：SMOKE_ASAR=<app.asar 路径> 可指向打包产物（asar 内 fork）。
 */
const { app, utilityProcess } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

app.whenReady().then(async () => {
  // SMOKE_ASAR 指向打包产物 app.asar 时验证「打包形态」（asar 内 fork + 依赖解析）
  const asarPath = process.env.SMOKE_ASAR;
  const chunksDir = asarPath
    ? path.join(asarPath, 'out', 'main', 'chunks')
    : path.join(__dirname, '..', 'out', 'main', 'chunks');
  const workerFile = fs.readdirSync(chunksDir).find((f) => f.startsWith('qqApiWorker-'));
  if (!workerFile) {
    console.error('SMOKE-FAIL: 找不到 qqApiWorker 构建产物（先 npm run build）');
    app.exit(1);
    return;
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-smoke-'));
  const child = utilityProcess.fork(path.join(chunksDir, workerFile), [], {
    env: { ...process.env, QQ_API_USER_DATA: userData },
  });
  let id = 0;
  const pending = new Map();
  const timeout = setTimeout(() => {
    console.error('SMOKE-FAIL: ready/响应超时');
    app.exit(1);
  }, 30000);

  child.on('message', (msg) => {
    if (msg.type === 'ready') {
      console.log(`SMOKE-OK: worker ready, port=${msg.port}`);
      id += 1;
      pending.set(id, msg);
      child.postMessage({
        type: 'request',
        id,
        method: 'GET',
        url: 'http://local/login/qr/key?channel=qqmusic',
        headers: [],
      });
      return;
    }
    if (msg.type === 'response') {
      const body = Buffer.from(msg.body).toString('utf-8');
      console.log(`SMOKE-OK: response status=${msg.status}`);
      console.log(`SMOKE-OK: body=${body.slice(0, 300)}`);
      clearTimeout(timeout);
      done = true;
      child.kill();
      app.exit(0);
      return;
    }
    if (msg.type === 'error') {
      console.error(`SMOKE-FAIL: worker 请求错误 ${msg.message}`);
      clearTimeout(timeout);
      child.kill();
      app.exit(1);
    }
  });
  let done = false;
  child.on('exit', (code) => {
    if (done) return;
    console.error(`SMOKE-FAIL: worker 提前退出 code=${code}`);
    clearTimeout(timeout);
    app.exit(1);
  });
});
