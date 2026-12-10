/**
 * 敏感信息脱敏：凭证（cookie/token/session 等）绝不落入日志文件。
 * 仅对敏感 key 的值做掩码，其余值原样保留；
 * 递归处理对象/数组，限制深度并兜底循环引用与不可序列化值。
 */

/**
 * 敏感键名：子串匹配（不区分大小写）。
 * 覆盖代码里实际出现或开发模式请求日志里可能出现的凭证/PII 键名：
 * - api[_-]?key / access[_-]?key / private[_-]?key：通用凭证键形
 *   （酷狗歌词接口需 accesskey；咪咕测试用 privateKey）
 * - bearer：Bearer 认证（Spotify/Apple Music 的 Authorization 头值）
 * - skey：QQ 会话键；ticket / qrbase64 / qrcode：扫码登录票据与二维码
 *   （QrLoginTicket、LoginSection；qrimg 已有）
 * - csrf / xsrf：跨站请求伪造令牌
 * - otp / smscode / verifycode / verificationcode：短信/动态验证码
 *   （咪咕短信登录 LoginSection smsCode、migu smsLogin）
 * - phone / mobile / msisdn：手机号（咪咕请求里的加密 msisdn 字段）
 * 刻意不加裸 `key`（翻译键、缓存键）、裸 `code`（业务 code）、裸 `auth`
 * （会误伤歌曲 author 字段）。
 */
const SENSITIVE_KEY =
  /cookie|token|secret|passw(or)?d|credential|authorization|session|qrimg|qrbase64|qrcode|api[_-]?key|access[_-]?key|private[_-]?key|bearer|skey|ticket|csrf|xsrf|otp|smscode|verifycode|verificationcode|phone|mobile|msisdn/i;

const MAX_DEPTH = 6;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

function maskString(value: string): string {
  if (value.length === 0) return '';
  if (value.length <= 8) return '***';
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/** 敏感值：递归掩码其中所有字符串（含嵌套子树） */
function maskValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return maskString(value);
  // 数字型验证码/token、布尔型敏感值同样掩码，不再原样返回
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return '***';
  }
  // 超深敏感值不再 String 化输出（会明文泄漏），直接掩码
  if (depth >= MAX_DEPTH) return '***';

  if (Array.isArray(value)) {
    return value.map((item) => maskValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = maskValue(item, depth + 1);
    }
    return out;
  }

  return String(value).slice(0, 200);
}

/** 非敏感值：原样保留，仅做可序列化兜底 */
function safeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') return `${value}n`;
  if (depth >= MAX_DEPTH) return String(value).slice(0, 200);

  if (Array.isArray(value)) {
    return value.map((item) => safeValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // 敏感值从当前深度继续递归（之前误传 MAX_DEPTH，对象/数组型敏感值
      // 会直接 String 化、字符串数组被逗号拼接后明文泄漏）
      out[key] = isSensitiveKey(key) ? maskValue(item, depth + 1) : safeValue(item, depth + 1);
    }
    return out;
  }

  // function / symbol 等不可序列化值
  return String(value).slice(0, 200);
}

/**
 * 对 key=value / key: value 形态的原始文本做脱敏（form 表单、cookie 串、
 * 请求头行、URL 查询串等）：敏感键的值整体替换为 ***，其余原样保留。
 * 值取到 & / 换行 / 空白为止；data URI 里的 `;base64,` 段是值的一部分
 * （`;` 后不跟 key= 形态），随值整体掩码；cookie 式 `; key=` 分隔则保留。
 * 用于无法解析成 JSON 的字符串正文与兜底路径，绝不原样输出敏感值。
 */
const KEY_VALUE_PAIR =
  /("?[A-Za-z0-9_.\-[\]]+"?)(\s*=\s*)([^\s&;]+(?:;(?![A-Za-z0-9_.\-[\]]+\s*[=:])[^\s&;]+)*)/g;
const KEY_COLON_PAIR =
  /("?[A-Za-z0-9_.\-[\]]+"?)(\s*:\s*)([^\r\n&;]+(?:;(?![A-Za-z0-9_.\-[\]]+\s*[=:])[^\r\n&;]+)*)/g;

export function scrubSensitiveText(text: string): string {
  const scrubPair = (match: string, key: string, sep: string): string =>
    isSensitiveKey(key) ? `${key}${sep}***` : match;
  return text.replace(KEY_VALUE_PAIR, scrubPair).replace(KEY_COLON_PAIR, scrubPair);
}

/**
 * 对日志上下文做安全处理：敏感字段脱敏 + 可序列化兜底。
 * 任何情况下不抛异常，保证日志链路永不中断业务。
 */
export function sanitizeContext(
  context: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!context) return {};
  try {
    const masked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(context)) {
      // 敏感值从深度 0 正常递归（之前误传 MAX_DEPTH，对象/数组型敏感值
      // 会直接 String 化、字符串数组被逗号拼接后明文泄漏）
      masked[key] = isSensitiveKey(key) ? maskValue(value, 0) : safeValue(value, 0);
    }
    // 循环引用等极端情况：丢字段兜底
    JSON.stringify(masked);
    return masked;
  } catch {
    try {
      return { raw: String(context).slice(0, 500) };
    } catch {
      return { raw: '[unserializable context]' };
    }
  }
}

/**
 * 对任意值做安全处理（保留数组结构）：对象按 key 脱敏、数组逐项递归，
 * 供请求出入参等非上下文形态的数据脱敏复用。
 */
export function sanitizeValue(value: unknown): unknown {
  try {
    return safeValue(value, 0);
  } catch {
    try {
      return String(value).slice(0, 200);
    } catch {
      return '[unserializable value]';
    }
  }
}
