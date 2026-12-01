/* global process, setInterval */
/**
 * 独立启动 QQ 音乐本地 Koa 服务（供 tests/live 真实链路验证使用）：
 *   PORT=xxxx node scripts/qq-api-server.mjs
 * 保持进程存活直到被 kill；live 测试经 HttpHandler 直连本服务的 HTTP 端口。
 * 正式运行路径为 Electron utilityProcess（src/main/qqApiWorker.ts，经消息通道转发），
 * 与本脚本并存：本脚本仅为 vitest 的 live 验证提供「独立 HTTP 服务」形态。
 */
process.env.NODE_ENV = process.env.NODE_ENV === 'test' ? 'production' : process.env.NODE_ENV
process.env.QQ_SESSION_SECRET =
  process.env.QQ_SESSION_SECRET || 'live-verify-secret-0123456789abcdef0123456789abcdef'

const { createRequire } = await import('node:module')
const require = createRequire(import.meta.url)
require('@yakult-green-tea/qq-music-api')

// 服务 listen 由包内部完成；进程随服务器句柄保持存活
setInterval(() => {}, 60_000)
