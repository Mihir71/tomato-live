import jwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../shared/errors.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type User = { id: string; role: Role };

// Tells TypeScript what our tokens contain and what request.user looks like.
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role };
    user: User;
  }
}

const TOKEN_LIFETIME = '7d';
const ALGORITHM = 'HS256';

// Makes /docs send the token after Authorize.
export const NEEDS_TOKEN = [{ token: [] }];

export function registerAuth(app: FastifyInstance, secret: string): void {
  app.register(jwt, {
    secret,
    sign: { algorithm: ALGORITHM, expiresIn: TOKEN_LIFETIME },
    // Accept only our own algorithm, so a token cannot choose a weaker one or none.
    verify: { algorithms: [ALGORITHM] },
    formatUser: (payload) => ({ id: payload.sub, role: payload.role }),
  });
}

export function createToken(app: FastifyInstance, user: User): string {
  return app.jwt.sign({ sub: user.id, role: user.role });
}

// Use as a route's onRequest hook, so strangers are refused before their request body is read.
// 401 means "we do not know who you are". 403 means "we know you, but you may not do this".
export function requireRole(...allowedRoles: Role[]) {
  return async (request: FastifyRequest): Promise<void> => {
    try {
      await request.jwtVerify();
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'A valid token is required');
    }
    if (!allowedRoles.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Your role may not do this');
    }
  };
}

// For addresses that begin with /api/riders/:id. Riders may act only for themselves.
export function assertOwnId(user: User, id: string): void {
  if (user.id !== id) throw new AppError(403, 'FORBIDDEN', 'You may only do this for yourself');
}
