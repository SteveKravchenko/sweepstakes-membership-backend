/**
 * Builds the real app for a given config and database: the Vercel entry (index.ts) and the local
 * dev server (server.ts) share this, so they can't drift apart.
 */
import type { Hono } from 'hono';
import { anetKeys, type AppConfig } from './config/env.js';
import { createApp } from './create-app.js';
import type { Db } from './db/client.js';
import { paymentsOffGateway } from './integrations/authorizenet/disabled.js';
import { AuthorizeNetGateway } from './integrations/authorizenet/gateway.js';
import {
  CompositeMailer,
  DevFileMailer,
  LogMailer,
  StagingMailbox,
  type Mailer,
} from './integrations/mail/index.js';
import { PostmarkMailer } from './integrations/mail/postmark.js';
import { log } from './lib/log.js';
import { systemClock, type Clock } from './lib/time.js';
import { testPagesMode } from './routes/dev.js';

/**
 * Where emails go (M3.2, D66). development → text files in .data/dev-mail. With a Postmark token:
 * Postmark (staging uses its Sandbox server, which delivers nothing), and on staging with the
 * test pages also the protected test mailbox, so testers can read the links. Staging without a
 * token → the test mailbox only. Otherwise → a log line without the body (production without
 * a token is an ALERT: members would get no email).
 */
export function mailerFor(config: AppConfig, db: Db, clock: Clock): Mailer {
  if (config.APP_ENV === 'development') return new DevFileMailer('.data/dev-mail');
  const postmark =
    config.POSTMARK_SERVER_TOKEN && config.POSTMARK_FROM
      ? new PostmarkMailer({
          serverToken: config.POSTMARK_SERVER_TOKEN,
          from: config.POSTMARK_FROM,
          messageStream: config.POSTMARK_MESSAGE_STREAM,
        })
      : null;
  if (testPagesMode(config) === 'staging') {
    const mailbox = new StagingMailbox(db, clock);
    return postmark ? new CompositeMailer(mailbox, postmark) : mailbox;
  }
  if (postmark) return postmark;
  if (config.APP_ENV === 'production') {
    log.error('ALERT: no POSTMARK_SERVER_TOKEN in production: member emails are not sent');
  }
  return new LogMailer();
}

export function createRuntimeApp(config: AppConfig, db: Db, clock: Clock = systemClock): Hono {
  return createApp({
    db,
    clock,
    config,
    mailer: mailerFor(config, db, clock),
    // Real Authorize.Net calls, sandbox or production per ANET_ENV (staging: sandbox only).
    // Payments off (D68): a gateway that refuses every call.
    gateway: config.PAYMENTS_ENABLED
      ? new AuthorizeNetGateway({ environment: config.ANET_ENV, ...anetKeys(config) })
      : paymentsOffGateway,
  });
}
