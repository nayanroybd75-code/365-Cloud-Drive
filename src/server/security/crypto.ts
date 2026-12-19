import crypto from 'node:crypto';
import { argon2id } from '@noble/hashes/argon2.js';

const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32);
const EPHEMERAL_ENC_KEY = crypto.randomBytes(32);

function getSessionSecret(): Buffer {
  const configured = process.env['APP_SESSION_SECRET'];
  if (configured && configured.length >= 32) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  return EPHEMERAL_SESSION_SECRET;
}

function getEncryptionKey(): Buffer {
  const configured = process.env['ENCRYPTION_MASTER_KEY'];
  if (configured && configured.length >= 32) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  return EPHEMERAL_ENC_KEY;
}

// Argon2id password hashing (RFC 9106 balanced parameters)
const ARGON2_PARAMS = {
  t: 2,
  m: 19456, // 19 MiB
  p: 1,
  dkLen: 32,
};

export function hashPassword(plainPassword: string): string {
  const salt = crypto.randomBytes(16);
  const hash = argon2id(plainPassword, salt, ARGON2_PARAMS);
  return [
    '$argon2id',
    `v=19`,
    `m=${ARGON2_PARAMS.m},t=${ARGON2_PARAMS.t},p=${ARGON2_PARAMS.p}`,
    Buffer.from(salt).toString('base64'),
    Buffer.from(hash).toString('base64'),
  ].join('$');
}

export function verifyPassword(plainPassword: string, encodedHash: string): boolean {
  try {
    const parts = encodedHash.split('$');
    if (parts.length !== 6 || parts[1] !== 'argon2id') {
      return false;
    }
    const paramPairs = Object.fromEntries(
      parts[3].split(',').map((kv) => {
        const [k, v] = kv.split('=');
        return [k, Number(v)];
      }),
    );
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (salt.length < 8 || expected.length < 16) return false;

    const derived = argon2id(plainPassword, salt, {
      m: paramPairs['m'] || ARGON2_PARAMS.m,
      t: paramPairs['t'] || ARGON2_PARAMS.t,
      p: paramPairs['p'] || ARGON2_PARAMS.p,
      dkLen: expected.length,
    });
    return crypto.timingSafeEqual(Buffer.from(derived), expected);
  } catch {
    return false;
  }
}

// AES-256-GCM encryption at rest (for Telegram session strings & sensitive secrets)
export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
}

export function encryptSensitiveData(plaintext: string): EncryptedPayload {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

export function decryptSensitiveData(payload: EncryptedPayload): string {
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(payload.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

// Signed Access Tokens (HS256 JWT) for Email/Password sessions
export interface AccessTokenPayload {
  sub: string; // user.id (UUID)
  email: string;
  jti: string;
  sid: string; // session.id
  did?: string; // device.id
  iat: number;
  exp: number;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, 'base64').toString('utf8');
}

export function signAccessToken(
  payload: Omit<AccessTokenPayload, 'iat' | 'exp'>,
  expiresInSeconds = 900, // 15 minutes
): string {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: AccessTokenPayload = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds,
  };
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${base64UrlEncode(signature)}`;
}

export function verifyAccessToken(token: string): AccessTokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', getSessionSecret()).update(`${header}.${body}`).digest(),
    );
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(base64UrlDecode(body)) as AccessTokenPayload;
    const now = Math.floor(Date.now() / 1000);
    if (!decoded.sub || !decoded.jti || !decoded.exp || decoded.exp <= now) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function maskPhoneNumber(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, '');
  if (digits.length <= 4) return '****';
  return `${digits.slice(0, 3)}****${digits.slice(-2)}`;
}

const SENSITIVE_KEY_PATTERN = /password|otp|code|secret|token|session|hash|key/i;

export function redactMetadata(
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!input) return {};
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      sanitized[key] = redactMetadata(value as Record<string, unknown>);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export function signScopedToken<T extends Record<string, unknown>>(
  purpose: string,
  payload: T,
  expiresInSeconds?: number,
): string {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    _p: purpose,
    iat: now,
    ...(expiresInSeconds !== undefined ? { exp: now + expiresInSeconds } : {}),
  };
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const sig = base64UrlEncode(
    crypto
      .createHmac('sha256', getSessionSecret())
      .update(`${purpose}.${body}`)
      .digest(),
  );
  return `${body}.${sig}`;
}

export function verifyScopedToken<T extends Record<string, unknown>>(
  purpose: string,
  token: string,
): (T & { _p: string; iat: number; exp?: number }) | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    if (!body || !sig) return null;
    const expectedSig = base64UrlEncode(
      crypto
        .createHmac('sha256', getSessionSecret())
        .update(`${purpose}.${body}`)
        .digest(),
    );
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(base64UrlDecode(body)) as T & {
      _p?: string;
      iat?: number;
      exp?: number;
    };
    if (decoded._p !== purpose || typeof decoded.iat !== 'number') {
      return null;
    }
    if (typeof decoded.exp === 'number' && decoded.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return decoded as T & { _p: string; iat: number; exp?: number };
  } catch {
    return null;
  }
}

export function deriveScopedKeyHex(purpose: string, subject: string): string {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(`${purpose}:${subject}`)
    .digest('hex');
}

