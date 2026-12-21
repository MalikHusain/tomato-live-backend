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

export function signToken(user: AuthUser, expiresIn: string = config.JWT_EXPIRES_IN): string {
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

export function verifyToken(token: string): AuthUser {
  try {
    const decoded = jwt.verify(token, config.JWT_SECRET, {
      algorithms: ['HS256'],
    }) as jwt.JwtPayload;

    if (
      !decoded ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.role !== 'string' ||
      !ROLES.includes(decoded.role as UserRole)
    ) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid authentication token');
    }

    return {
      id: decoded.sub,
      role: decoded.role as UserRole,
      name: typeof decoded.name === 'string' ? decoded.name : '',
    };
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
