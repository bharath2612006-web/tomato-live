import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { AppError } from './errors';

export function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed.', {
      issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
/**
 * A number, or a string holding one ("12.97"), for bodies and queries. Everything else is refused: plain
 * coercion would read "", null and [] as 0 and true as 1, and put a rider at latitude 0.
 */
export const num = (rule: z.ZodNumber = z.number()) =>
  z.preprocess((v) => (typeof v === 'string' && NUMERIC.test(v.trim()) ? Number(v) : v), rule);
export const Lat = num(z.number().min(-90).max(90));
export const Lng = num(z.number().min(-180).max(180));

/** true/false in a query string; Boolean("false") would be true. */
export const flag = z.preprocess((v) => {
  const s = String(v).toLowerCase();
  return ['true', '1', 'yes', 'on'].includes(s) ? true : ['false', '0', 'no', 'off'].includes(s) ? false : v;
}, z.boolean({ message: 'must be true or false' }));

export const uuid = z.uuid({ message: 'must be a UUID' });
export const idParams = z.object({ id: uuid });

const toJson = (s: z.ZodType) => {
  const j = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete j.$schema;
  return j;
};

const ERROR_BODY = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'request_id', 'details'],
      properties: { code: { type: 'string' }, message: { type: 'string' }, request_id: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
    },
  },
  required: ['error'],
};

export const errorDoc = (description: string) => ({ description, ...ERROR_BODY });

/** OpenAPI route metadata generated from the same zod schemas used for validation. */
export function doc(o: {
  tags: string[];
  summary: string;
  description?: string;
  body?: z.ZodType;
  /** A request body that works as it is, apart from the ids. */
  example?: object;
  params?: z.ZodType;
  querystring?: z.ZodType;
  headers?: z.ZodType;
  auth?: boolean;
  response?: Record<number, { description: string; example?: unknown; type?: string }>;
  /** Codes specific to this route; the ones every such route shares are added below. */
  errors?: Record<number, string>;
}) {
  const response: Record<string, unknown> = {};
  for (const [code, r] of Object.entries(o.response ?? {})) {
    response[code] = r.type
      ? { description: r.description, content: { [r.type]: { schema: { type: 'string', ...(r.example ? { example: r.example } : {}) } } } }
      : { description: r.description, type: 'object', additionalProperties: true, ...(r.example ? { example: r.example } : {}) };
  }
  if (!Object.keys(response).length) response[200] = { description: 'Success', type: 'object', additionalProperties: true };
  const errors: Record<string, string> = {
    ...(o.body || o.params || o.querystring ? { 400: '`VALIDATION_ERROR`: `details.issues` lists each field' } : {}),
    ...(o.auth === false ? {} : { 401: '`UNAUTHORIZED`, `INVALID_TOKEN` or `TOKEN_EXPIRED`', 403: '`FORBIDDEN`: wrong role, or not yours' }),
    ...(o.params ? { 404: '`NOT_FOUND`: also returned for orders of other people' } : {}),
    ...o.errors,
  };
  for (const [code, description] of Object.entries(errors)) response[code] = errorDoc(description);
  return {
    tags: o.tags,
    summary: o.summary,
    description: o.description,
    ...(o.body ? { body: { ...toJson(o.body), ...(o.example ? { example: o.example } : {}) } } : {}),
    ...(o.params ? { params: toJson(o.params) } : {}),
    ...(o.querystring ? { querystring: toJson(o.querystring) } : {}),
    ...(o.headers ? { headers: toJson(o.headers) } : {}),
    ...(o.auth === false ? {} : { security: [{ bearerAuth: [] }] }),
    response,
  };
}

export const clientIp = (req: FastifyRequest) => req.ip;
