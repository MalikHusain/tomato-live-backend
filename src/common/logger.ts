import pino, { LoggerOptions } from 'pino';
import { config } from '../config';

export const loggerOptions: LoggerOptions = {
  level: config.LOG_LEVEL,
  base: { service: 'tomato-live', role: config.ROLE },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'req.headers["x-admin-bootstrap-token"]',
      'req.headers.cookie',
      'headers.authorization',
      'headers["x-signature"]',
      'headers["x-admin-bootstrap-token"]',
      '*.token',
      '*.password',
      '*.password_hash',
      '*.apiKey',
      '*.JWT_SECRET',
      '*.ADMIN_BOOTSTRAP_TOKEN',
      '*.WEBHOOK_SECRET',
      '*.LLM_API_KEY',
    ],
    censor: '[REDACTED]',
  },
};

export const logger = pino(loggerOptions);
