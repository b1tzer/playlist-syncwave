/* global Buffer, clearTimeout, console, fetch, process, setTimeout, URLSearchParams */
/**
 * 咪咕音乐一次性登录（手机号 + 短信验证码）：
 *   node scripts/migu-login.mjs [手机号]
 *
 * 流程：取 passport RSA 公钥 → RSA 加密手机号发短信 → 交互式输入短信验证码
 * → 登录换 passport token → token-validate 换 pacmtoken，
 * 只把 MIGU_PACMTOKEN 写入 .env.local（其他行原样保留）。
 * 之后运行：
 *   LIVE_VERIFY=1 npx vitest run tests/live/miguLive.test.ts
 *
 * 全程不打印、不记录手机号、短信验证码、token、pacmtoken。
 * 本脚本独立运行，不 import 仓库 TS 源码；RSA PEM 组装与加密逻辑与
 * src/platforms/migu/rsa.ts 一致（node:crypto，PKCS#1 v1.5），
 * 请求参数照抄 src/platforms/migu/index.ts 的 sendSmsCode/smsLogin。
 */
import { constants, publicEncrypt, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PASSPORT_HOST = 'https://passport.migu.cn';
const GATEWAY_HOST = 'https://c.musicapp.migu.cn';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ENV_FILE = join(process.cwd(), '.env.local');
/** 短信验证码输入超时：10 分钟 */
const CODE_TIMEOUT_MS = 10 * 60_000;

// ==============================
// RSA：与 src/platforms/migu/rsa.ts 同款 PEM 组装 + PKCS#1 v1.5 加密
// ==============================

/** DER 长度编码：<128 单字节，否则 0x81/0x82 前缀 + 大端 */
function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  if (len <= 0xffff) return Buffer.from([0x82, len >> 8, len & 0xff]);
  throw new Error('RSA 公钥长度异常');
}

/** INTEGER 编码：高位为 1 时补前导 0x00（正值） */
function derInteger(hex) {
  let buf = Buffer.from(hex, 'hex');
  if (buf.length > 0 && buf[0] >= 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return Buffer.concat([Buffer.from([0x02]), derLength(buf.length), buf]);
}

/** 十六进制 modulus/exponent → SubjectPublicKeyInfo PEM */
function publicKeyPem(modulusHex, exponentHex) {
  const modulus = derInteger(modulusHex);
  const exponent = derInteger(exponentHex);
  // RSAPublicKey ::= SEQUENCE { modulus INTEGER, publicExponent INTEGER }
  const rsaPublicKey = Buffer.concat([
    Buffer.from([0x30]),
    derLength(modulus.length + exponent.length),
    modulus,
    exponent,
  ]);
  // rsaEncryption AlgorithmIdentifier: OID 1.2.840.113549.1.1.1 + NULL
  const algorithm = Buffer.from([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const bitString = Buffer.concat([
    Buffer.from([0x03]),
    derLength(rsaPublicKey.length + 1),
    Buffer.from([0x00]),
    rsaPublicKey,
  ]);
  const spki = Buffer.concat([
    Buffer.from([0x30]),
    derLength(algorithm.length + bitString.length),
    algorithm,
    bitString,
  ]);
  const base64 = spki.toString('base64');
  return `-----BEGIN PUBLIC KEY-----\n${base64.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END PUBLIC KEY-----\n`;
}

/** 咪咕 RSA 加密：输出十六进制密文（网页端表单参数格式） */
function miguRsaEncrypt(plain, modulusHex, exponentHex) {
  const pem = publicKeyPem(modulusHex, exponentHex);
  const encrypted = publicEncrypt(
    { key: pem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(plain, 'utf-8'),
  );
  return encrypted.toString('hex');
}

// ==============================
// 工具函数
// ==============================

function passportHeaders() {
  return {
    'user-agent': BROWSER_UA,
    host: 'passport.migu.cn',
    origin: 'https://passport.migu.cn',
    referer: 'https://passport.migu.cn/login',
  };
}

function randomHex32() {
  return randomBytes(16).toString('hex');
}

function isValidPhone(phone) {
  return /^1\d{10}$/.test(phone);
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** 取服务端返回的可读错误文案（msg/message/info），不输出原始响应体 */
function pickMessage(data) {
  if (!data || typeof data !== 'object') return undefined;
  for (const key of ['msg', 'message', 'info']) {
    const value = data[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/** 从 Set-Cookie 头提取 pacmtoken（与适配器 readSetCookieToken 同款正则） */
function readSetCookieToken(setCookie) {
  if (!setCookie) return undefined;
  const match = setCookie.match(/(?:^|,)\s*pacmtoken=([^;]+)/);
  if (!match) return undefined;
  const value = decodeURIComponent(match[1] ?? '');
  return value || undefined;
}

function getSetCookieText(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie().join(', ');
  }
  return res.headers.get('set-cookie');
}

/** 交互式提问；timeoutMs 到时拒绝（用于验证码 10 分钟超时） */
function ask(rl, question, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs
      ? setTimeout(() => reject(new Error('输入超时')), timeoutMs)
      : undefined;
    rl.question(question, (answer) => {
      if (timer) clearTimeout(timer);
      resolve(answer.trim());
    });
  });
}

/** 更新 .env.local：保留其他行，只替换/新增 MIGU_PACMTOKEN */
function writePacmtoken(token) {
  const lines = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf-8').split('\n') : [];
  let replaced = false;
  const next = lines.map((line) => {
    if (/^\s*MIGU_PACMTOKEN\s*=/.test(line)) {
      replaced = true;
      return `MIGU_PACMTOKEN=${token}`;
    }
    return line;
  });
  if (!replaced) next.push(`MIGU_PACMTOKEN=${token}`);
  writeFileSync(ENV_FILE, `${next.join('\n').replace(/\n+$/, '')}\n`, 'utf-8');
}

async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // 1. 手机号：命令行参数优先，否则交互式输入
    let phone = (process.argv[2] ?? '').trim();
    if (!phone) {
      phone = await ask(rl, '请输入咪咕手机号（11 位）：');
    }
    if (!isValidPhone(phone)) {
      console.error('手机号格式不正确：应为 11 位、1 开头的手机号，请重新运行脚本。');
      process.exitCode = 1;
      return;
    }

    // 2. 取 passport RSA 公钥
    const pubRes = await fetch(`${PASSPORT_HOST}/password/publickey`, {
      method: 'POST',
      headers: passportHeaders(),
    });
    const pubData = await parseJsonSafe(pubRes);
    const modulus = pubData?.result?.modulus;
    const exponent = pubData?.result?.publicExponent;
    if (!pubRes.ok || typeof modulus !== 'string' || typeof exponent !== 'string') {
      throw new Error('获取登录公钥失败，请检查网络后重新运行脚本。');
    }

    // 3. 发短信验证码（参数照抄适配器 sendSmsCode）
    const smsParams = new URLSearchParams({
      isAsync: 'true',
      msisdn: miguRsaEncrypt(phone, modulus, exponent),
      captcha: '',
      sourceID: '220029',
      imgcodeType: '2',
      fingerPrint: randomHex32(),
      fingerPrintDetail: randomHex32(),
      _: String(Date.now()),
    });
    const smsRes = await fetch(
      `${PASSPORT_HOST}/login/dynamicpassword?${smsParams.toString()}`,
      { headers: passportHeaders() },
    );
    const smsData = await parseJsonSafe(smsRes);
    const smsStatus = smsData?.status ?? smsData?.code;
    if (!smsRes.ok || String(smsStatus) !== '2000') {
      throw new Error(
        `验证码发送失败：${pickMessage(smsData) ?? '请稍后重试'}（${smsRes.status}）`,
      );
    }
    console.log('验证码已发送，请查收短信（10 分钟内输入有效）。');

    // 4. 交互式输入短信验证码（10 分钟超时）
    let code;
    try {
      code = await ask(rl, '请输入短信验证码：', CODE_TIMEOUT_MS);
    } catch {
      console.error('输入验证码超时（10 分钟），请重新运行脚本。');
      process.exitCode = 1;
      return;
    }
    if (!/^\d{4,8}$/.test(code)) {
      console.error('验证码格式不正确，请重新运行脚本。');
      process.exitCode = 1;
      return;
    }

    // 5. 验证码登录（参数照抄适配器 smsLogin）
    const loginParams = new URLSearchParams({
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
    const loginRes = await fetch(`${PASSPORT_HOST}/authn/dynamicpassword`, {
      method: 'POST',
      headers: {
        ...passportHeaders(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: loginParams.toString(),
    });
    const loginData = await parseJsonSafe(loginRes);
    const loginStatus = loginData?.status ?? loginData?.code;
    const token =
      loginData?.result?.token ??
      loginData?.token ??
      loginData?.result?.pacmtoken ??
      loginData?.pacmtoken;
    if (!loginRes.ok || String(loginStatus) !== '2000' || typeof token !== 'string' || !token) {
      throw new Error(
        `登录失败：${pickMessage(loginData) ?? '请检查验证码后重试'}（${loginRes.status}）`,
      );
    }

    // 6. passport token → pacmtoken（token-validate 经 Set-Cookie 下发）
    const validateUrl =
      `${GATEWAY_HOST}/user/h5/token-validate/v3.0` +
      `?token=${encodeURIComponent(token)}&type=2&sourceId=220029&activityId=MUSIC-WWW`;
    const valRes = await fetch(validateUrl, {
      headers: {
        'user-agent': BROWSER_UA,
        cookie: 'idmpauth=true@passport.migu.cn',
        origin: 'https://music.migu.cn',
        referer: 'https://music.migu.cn/',
      },
    });
    const pacmtoken = readSetCookieToken(getSetCookieText(valRes));
    if (!pacmtoken) {
      throw new Error('登录凭证换取失败，请重新运行脚本。');
    }
    writePacmtoken(pacmtoken);
    console.log('登录成功：pacmtoken 已写入 .env.local。');
    console.log('下一步：LIVE_VERIFY=1 npx vitest run tests/live/miguLive.test.ts');
  } catch (e) {
    console.error(`登录失败：${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}

main();
