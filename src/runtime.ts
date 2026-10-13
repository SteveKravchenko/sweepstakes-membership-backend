/**
 * Builds the real app for a given config and database: the Vercel entry (index.ts) and the local
 * dev server (server.ts) share this, so they can't drift apart.
 */
import type { Hono } from 'hono';
import type { AppConfig } from './config/env.js';
import { createApp } from './create-app.js';
import type { Db } from './db/client.js';
import { AuthorizeNetGateway } from './integrations/authorizenet/gateway.js';
import {
  DevFileMailer,
  LogMailer,
  StagingMailbox,
  type Mailer,
} from './integrations/mail/index.js';
import { systemClock, type Clock } from './lib/time.js';
import { testPagesMode } from './routes/dev.js';

/**
 * Password emails until Postmark (M3, after approval A5/A8): nothing is sent anywhere.
 * development → text files in .data/dev-mail · staging with test pages → the protected test
 * mailbox · otherwise → a log line without the link.
 */
export function mailerFor(config: AppConfig, db: Db, clock: Clock): Mailer {
  if (config.APP_ENV === 'development') return new DevFileMailer('.data/dev-mail');
  if (testPagesMode(config) === 'staging') return new StagingMailbox(db, clock);
  return new LogMailer();
}

export function createRuntimeApp(config: AppConfig, db: Db, clock: Clock = systemClock): Hono {
  return createApp({
    db,
    clock,
    config,
    mailer: mailerFor(config, db, clock),
    // Real Authorize.Net calls, sandbox or production per ANET_ENV (staging: sandbox only).
    gateway: new AuthorizeNetGateway({
      environment: config.ANET_ENV,
      apiLoginId: config.ANET_API_LOGIN_ID,
      transactionKey: config.ANET_TRANSACTION_KEY,
    }),
  });
}
