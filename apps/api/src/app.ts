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

export async function createApp(config: AppConfig): Promise<NestExpressApplication> {
  applyClockSetting(config);
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forConfig(config), {
    logger: config.NODE_ENV === 'test' ? false : ['error', 'warn'],
    bodyParser: true,
  });
  const logger = pino({
    level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
  });
  app.use(auditContextMiddleware);
  app.set('trust proxy', config.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger,
      serializers: {
        // Never log the Google authorization code or state.
        req: (req: { url?: string }) => ({
          ...req,
          url: req.url?.startsWith('/api/v1/auth/google/callback') ? '/api/v1/auth/google/callback' : req.url,
          query: undefined,
        }),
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
