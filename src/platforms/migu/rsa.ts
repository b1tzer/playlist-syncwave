import { publicEncrypt, constants } from 'node:crypto';

/**
 * 咪咕登录密码学：passport 公钥接口返回十六进制 modulus/publicExponent，
 * 用 node:crypto 组 PEM 后按 PKCS#1 v1.5 加密（与咪咕网页端 RSA 库行为一致）。
 */

/** DER 长度编码：<128 单字节，否则 0x81/0x82 前缀 + 大端 */
function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  if (len <= 0xffff) return Buffer.from([0x82, len >> 8, len & 0xff]);
  throw new Error('RSA 公钥长度异常');
}

/** INTEGER 编码：高位为 1 时补前导 0x00（正值） */
function derInteger(hex: string): Buffer {
  let buf = Buffer.from(hex, 'hex');
  if (buf.length > 0 && (buf[0] as number) >= 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return Buffer.concat([Buffer.from([0x02]), derLength(buf.length), buf]);
}

/** 十六进制 modulus/exponent → SubjectPublicKeyInfo PEM */
export function publicKeyPem(modulusHex: string, exponentHex: string): string {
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
export function miguRsaEncrypt(plain: string, modulusHex: string, exponentHex: string): string {
  const pem = publicKeyPem(modulusHex, exponentHex);
  const encrypted = publicEncrypt(
    { key: pem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(plain, 'utf-8'),
  );
  return encrypted.toString('hex');
}
