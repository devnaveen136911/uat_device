import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { env } from './config/env.js';
import { requestId } from './middleware/requestId.js';
import { apiRateLimit } from './middleware/rateLimit.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import routes from './routes/index.js';

export function createApp(options = {}) {
  const app = express();

  app.disable('x-powered-by');
  if (env.TRUST_PROXY > 0) app.set('trust proxy', env.TRUST_PROXY);
  if (options.tokenStateChecker) {
    app.locals.tokenStateChecker = options.tokenStateChecker;
  }
  if (options.webhookSecret !== undefined) {
    app.locals.webhookSecret = options.webhookSecret;
  }

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin(origin, cb) {
        if (!origin || env.CORS_ORIGINS.includes(origin)) return cb(null, true);
        return cb(null, false);
      },
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Idempotency-Key'],
      exposedHeaders: ['X-Request-Id', 'X-Idempotent-Replay'],
    }),
  );

  app.use(requestId);
  app.use(
    express.json({
      limit: '100kb',
      verify: (req, _res, buf) => {
        if (req.originalUrl?.startsWith('/api/v1/webhooks')) {
          req.rawBody = buf.toString('utf8');
        }
      },
    }),
  );
  app.use('/api/v1', apiRateLimit, routes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
