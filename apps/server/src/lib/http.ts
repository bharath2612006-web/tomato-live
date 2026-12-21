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

export const uuid = z.uuid({ message: 'must be a UUID' });
export const idParams = z.object({ id: uuid });

const toJson = (s: z.ZodType) => {
  const j = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete j.$schema;
  return j;
};

/** OpenAPI route metadata generated from the same zod schemas used for validation. */
export function doc(o: {
  tags: string[];
  summary: string;
  description?: string;
  body?: z.ZodType;
  params?: z.ZodType;
  querystring?: z.ZodType;
  headers?: z.ZodType;
  auth?: boolean;
  response?: Record<number, { description: string; example?: unknown }>;
}) {
  const response: Record<string, unknown> = {};
  for (const [code, r] of Object.entries(o.response ?? {})) {
    response[code] = { description: r.description, type: 'object', additionalProperties: true, ...(r.example ? { example: r.example } : {}) };
  }
  return {
    tags: o.tags,
    summary: o.summary,
    description: o.description,
    ...(o.body ? { body: toJson(o.body) } : {}),
    ...(o.params ? { params: toJson(o.params) } : {}),
    ...(o.querystring ? { querystring: toJson(o.querystring) } : {}),
    ...(o.headers ? { headers: toJson(o.headers) } : {}),
    ...(o.auth === false ? {} : { security: [{ bearerAuth: [] }] }),
    ...(Object.keys(response).length ? { response } : {}),
  };
}

export const clientIp = (req: FastifyRequest) => req.ip;
