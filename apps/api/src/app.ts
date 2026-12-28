import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { AppModule } from './app.module';
import { auditContextMiddleware } from './common/audit-context';
import { applyClockSetting, type AppConfig } from './config/config';

/** Every API route starts with this, except the health check (load balancers call `/health`). */
export const GLOBAL_PREFIX = 'api/v1';
export const GLOBAL_PREFIX_EXCLUDE = ['health'];

const TRAINING_STATUS_PATH = /^(\/api\/v1\/integrations\/users\/)[^/?#]+(\/training-status)(?:[/?#].*)?$/i;

/**
 * The request address as written to the access log: without the Google authorization code or state, and
 * without the employee email in the training-status address (security review finding 5). Query strings
 * are never logged.
 */
export function redactLoggedUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  if (url.startsWith('/api/v1/auth/google/callback')) return '/api/v1/auth/google/callback';
  const status = TRAINING_STATUS_PATH.exec(url);
  if (status) return `${status[1]}[email]${status[2]}`;
  // SCORM package links carry a 4-hour token in the path (security review 2026-12-22).
  if (url.startsWith('/api/v1/scorm/play/')) return '/api/v1/scorm/play/[token]';
  return url;
}

/** `logSink`: tests that must read every log line (for example, that no password is logged) pass one. */
export async function createApp(config: AppConfig, options: { logSink?: (line: string) => void } = {}): Promise<NestExpressApplication> {
  applyClockSetting(config);
  const sink = options.logSink;
  const nestToSink = sink ? (level: string) => (...args: unknown[]) => sink(`${level} ${args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')}`) : null;
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forConfig(config), {
    logger: nestToSink
      ? { log: nestToSink('log'), error: nestToSink('error'), warn: nestToSink('warn'), debug: nestToSink('debug'), verbose: nestToSink('verbose'), fatal: nestToSink('fatal') }
      : config.NODE_ENV === 'test'
        ? false
        : ['error', 'warn'],
    bodyParser: true,
  });
  const logOptions = {
    level: sink ? 'trace' : config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
  };
  const logger = sink ? pino(logOptions, { write: (line: string) => sink(line) }) : pino(logOptions);
  app.use(auditContextMiddleware);
  app.set('trust proxy', config.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger,
      serializers: {
        req: (req: { url?: string }) => ({ ...req, url: redactLoggedUrl(req.url), query: undefined }),
      },
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
    }),
  );
  app.use(helmet());
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '1mb' });
  app.setGlobalPrefix(GLOBAL_PREFIX, { exclude: GLOBAL_PREFIX_EXCLUDE });
  app.enableShutdownHooks();
  return app;
}
