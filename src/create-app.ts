import { Hono, type MiddlewareHandler } from 'hono';
import { flushAlerts, installAlertCapture } from './domain/alerts/index.js';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { AppConfig } from './config/env.js';
import type { Db } from './db/client.js';
import { CLIENT_HEADER, csrfGuard } from './http/index.js';
import type { PaymentGateway } from './integrations/authorizenet/gateway.js';
import type { Mailer } from './integrations/mail/index.js';
import { ApiError } from './lib/errors.js';
import { log } from './lib/log.js';
import type { Clock } from './lib/time.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { checkoutRoutes } from './routes/checkout.js';
import { cronRoutes } from './routes/cron.js';
import { devRoutes, testPagesMode } from './routes/dev.js';
import { meRoutes } from './routes/me.js';
import { publicRoutes } from './routes/public.js';
import { waitlistRoutes } from './routes/waitlist.js';
import { webhookRoutes } from './routes/webhooks.js';

/** Everything the routes depend on, injected so tests can use PGlite and a fake clock. */
export interface AppDeps {
  db: Db;
  clock: Clock;
  config: AppConfig;
  mailer: Mailer;
  gateway: PaymentGateway;
}

/** Builds the API app (04-architecture.md §3, §5). Versioned routes live under /v1. */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  // Exact origin allow-list with credentials (REQ-AUTH-3). Unknown origins get no CORS headers.
  app.use(
    '/v1/*',
    cors({
      origin: (origin) => (deps.config.ALLOWED_ORIGINS.includes(origin) ? origin : null),
      credentials: true,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowHeaders: ['Content-Type', 'Idempotency-Key', CLIENT_HEADER],
      maxAge: 600,
    }),
  );
  // JSON only (M4.4): no content sniffing, never framed, no referrer. The admin page and the
  // staging test pages set their own headers.
  const apiHeaders: MiddlewareHandler = async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  };
  // Q20: every ALERT raised while answering is stored at the end (never breaks the answer).
  installAlertCapture();
  app.use('*', async (_c, next) => {
    try {
      await next();
    } finally {
      await flushAlerts(deps.db);
    }
  });
  app.use('/v1/*', apiHeaders);
  app.use('/health', apiHeaders);
  app.use('/v1/*', bodyLimit({ maxSize: 32 * 1024 }));
  app.use('/v1/*', csrfGuard(deps.config.ALLOWED_ORIGINS));

  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.route('/v1', publicRoutes(deps));
  app.route('/v1', authRoutes(deps));
  app.route('/v1', meRoutes(deps));
  app.route('/v1', checkoutRoutes(deps));
  app.route('/v1', cronRoutes(deps));
  app.route('/v1', webhookRoutes(deps));
  app.route('/v1', waitlistRoutes(deps));
  // The admin page (M4.2): /admin on this host, its own cookie, headers and CSRF rules.
  app.route('/', adminRoutes(deps));
  const testPages = testPagesMode(deps.config);
  if (testPages) app.route('/', devRoutes(deps, testPages));

  app.notFound((c) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    return c.json(new ApiError(404, 'NOT_FOUND', 'Not found').toBody(), 404);
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(err.toBody(), err.status);
    }
    // Hono's own errors (e.g. body too large): keep the status, use our error shape.
    if (err instanceof HTTPException && err.status < 500) {
      return c.json(
        new ApiError(err.status, 'VALIDATION', 'Invalid request.').toBody(),
        err.status,
      );
    }
    // The message can carry PII (a Postgres unique violation names the email): the logger
    // masks it, and the client only ever gets a generic message (REQ-SEC-5).
    log.error('Unhandled error', { error: err, method: c.req.method, path: c.req.path });
    return c.json(new ApiError(500, 'INTERNAL', 'Something went wrong').toBody(), 500);
  });

  return app;
}
