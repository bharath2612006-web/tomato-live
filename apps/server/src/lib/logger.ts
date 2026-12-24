import pino from 'pino';
import { config } from '../config';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: process.env.SERVICE_NAME ?? (process.argv[1]?.match(/(api|worker|runner|simrunner)/)?.[1] ?? 'tomato') },
  redact: {
    paths: ['req.headers.authorization', 'req.headers["x-signature"]', '*.password', '*.password_hash', '*.token', '*.credential', '*.secret'],
    censor: '[redacted]',
  },
  ...(config.NODE_ENV === 'development' && process.stdout.isTTY
    ? { transport: { target: 'pino-pretty', options: { singleLine: true, translateTime: 'HH:MM:ss.l' } } }
    : {}),
});
