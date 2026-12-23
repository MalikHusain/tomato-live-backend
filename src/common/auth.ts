import crypto from 'node:crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import jwt, { SignOptions } from 'jsonwebtoken';
import { config } from '../config';
import { AppError } from './errors';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type UserRole = (typeof ROLES)[number];

export interface AuthUser {
  id: string;
  role: UserRole;
  name: string;
}

interface JwtPayload {
  sub: string;
  role: UserRole;
  name: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

let cachedSecretStr = '';
let cachedSecretKey: crypto.KeyObject | null = null;

function getHmacKey(secret: string): crypto.KeyObject {
  if (secret !== cachedSecretStr || !cachedSecretKey) {
    cachedSecretStr = secret;
    cachedSecretKey = crypto.createSecretKey(Buffer.from(secret, 'utf8'));
  }
  return cachedSecretKey;
}

const HS256_HEADER_B64 = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
const DURATION_RE = /^(\d+)([smhd])$/i;
const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

function parseDurationSeconds(expiresIn: string): number | null {
  const m = DURATION_RE.exec(expiresIn.trim());
  if (!m) return null;
  return Number(m[1]) * UNIT_SECONDS[m[2].toLowerCase()];
}

export function signToken(user: AuthUser, expiresIn: string = config.JWT_EXPIRES_IN): string {
  const ttlSec = parseDurationSeconds(expiresIn);
  if (ttlSec !== null) {
    // Tight-loop HS256 signing using cached KeyObject (avoids per-token createSecretKey / options overhead)
    const iat = Math.floor(Date.now() / 1000);
    const payloadB64 = Buffer.from(
      JSON.stringify({ sub: user.id, role: user.role, name: user.name, iat, exp: iat + ttlSec })
    ).toString('base64url');
    const signingInput = `${HS256_HEADER_B64}.${payloadB64}`;
    const sig = crypto
      .createHmac('sha256', getHmacKey(config.JWT_SECRET))
      .update(signingInput)
      .digest('base64url');
    return `${signingInput}.${sig}`;
  }

  const payload: JwtPayload = {
    sub: user.id,
    role: user.role,
    name: user.name,
  };
  return jwt.sign(payload, config.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: expiresIn as SignOptions['expiresIn'],
  });
}

// Bounded in-memory cache of recently verified HS256 tokens so repeated pings/polls skip redundant HMAC work
const VERIFIED_JWT_CACHE_MAX = 512;
const verifiedJwtCache = new Map<
  string,
  { user: AuthUser; expMs: number; cachedUntilMs: number; secret: string }
>();

export function verifyToken(token: string): AuthUser {
  const nowMs = Date.now();
  const cached = verifiedJwtCache.get(token);
  if (
    cached &&
    cached.secret === config.JWT_SECRET &&
    cached.cachedUntilMs > nowMs &&
    cached.expMs > nowMs
  ) {
    return cached.user;
  }

  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: string;
    };
    if (!header || header.alg !== 'HS256') {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
    }

    // Native HMAC with cached KeyObject avoids jsonwebtoken's per-call createPublicKey() overhead
    const expectedSig = crypto
      .createHmac('sha256', getHmacKey(config.JWT_SECRET))
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
    }

    const decoded = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as jwt.JwtPayload;

    const nowSec = Math.floor(nowMs / 1000);
    if (typeof decoded.exp === 'number' && nowSec >= decoded.exp) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
    }
    if (typeof decoded.nbf === 'number' && nowSec < decoded.nbf) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
    }

    if (
      !decoded ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.role !== 'string' ||
      !ROLES.includes(decoded.role as UserRole)
    ) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid authentication token');
    }

    const user: AuthUser = {
      id: decoded.sub,
      role: decoded.role as UserRole,
      name: typeof decoded.name === 'string' ? decoded.name : '',
    };

    const expMs = typeof decoded.exp === 'number' ? decoded.exp * 1000 : nowMs + 60_000;
    if (expMs > nowMs) {
      if (verifiedJwtCache.size >= VERIFIED_JWT_CACHE_MAX) {
        const oldestKey = verifiedJwtCache.keys().next().value;
        if (oldestKey !== undefined) verifiedJwtCache.delete(oldestKey);
      }
      verifiedJwtCache.set(token, {
        user,
        expMs,
        cachedUntilMs: Math.min(expMs, nowMs + 10_000),
        secret: config.JWT_SECRET,
      });
    }

    return user;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
  }
}

function extractBearerToken(request: FastifyRequest, allowQueryToken = false): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader) {
    const [scheme, token] = authHeader.split(' ');
    if (scheme?.toLowerCase() === 'bearer' && token) {
      return token.trim();
    }
    throw new AppError(401, 'UNAUTHORIZED', 'Malformed Authorization header');
  }

  if (allowQueryToken) {
    const query = request.query as Record<string, unknown> | undefined;
    if (query && typeof query.token === 'string' && query.token.length > 0) {
      return query.token;
    }
  }

  return null;
}

export function createAuthenticateHook(options: { allowQueryToken?: boolean } = {}) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (!options.allowQueryToken && request.user) {
      return;
    }
    const token = extractBearerToken(request, options.allowQueryToken ?? false);
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing authentication token');
    }
    request.user = verifyToken(token);
  };
}

export const authenticate = createAuthenticateHook({ allowQueryToken: false });
export const authenticateSse = createAuthenticateHook({ allowQueryToken: true });

export function requireRole(...allowedRoles: UserRole[]) {
  return async function roleGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (!request.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing authentication token');
    }
    if (!allowedRoles.includes(request.user.role)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Role '${request.user.role}' is not permitted for this operation`,
        { required_roles: allowedRoles, actual_role: request.user.role }
      );
    }
  };
}
