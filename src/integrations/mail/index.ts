/**
 * Outgoing email (M3.2). Every email is rendered by ./templates.ts and sent through a Mailer:
 * Postmark in staging (its Sandbox server delivers nothing) and production; a file, the staging
 * test mailbox or memory elsewhere. Real sending only through PostmarkMailer, never from tests.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { desc, gte, lt } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { stagingMailbox } from '../../db/schema.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { renderPasswordLink, type RenderedEmail } from './templates.js';

export type { EmailTemplate, RenderedEmail } from './templates.js';

/**
 * A link to set the first password (after checkout) or to reset a forgotten one (D40).
 * The URL holds a secret token: never log it.
 */
export interface PasswordLinkMessage {
  to: string;
  firstName: string;
  kind: 'set' | 'reset';
  url: string;
  /** Plain words, e.g. "7 days" or "60 minutes". */
  expiresIn: string;
}

export interface SendResult {
  /** The provider's message id; null when the email was only captured or logged. */
  messageId: string | null;
  /**
   * What really happened: `sent` to a provider, `captured` (staging test mailbox, dev file) or
   * only `logged` (no provider). Stored in email_log, so a log never claims a send.
   */
  delivery: 'sent' | 'captured' | 'logged';
}

/**
 * A send that failed. `permanent`: retrying can't help (e.g. the address bounced before);
 * otherwise the job is retried later. `code` is safe to store: no address, no token.
 */
export class EmailSendError extends Error {
  constructor(
    readonly permanent: boolean,
    readonly code: string,
    message: string,
    /** Our setup is wrong (token, sender domain, account approval): ALERT at once, keep retrying. */
    readonly config = false,
  ) {
    super(message);
    this.name = 'EmailSendError';
  }
}

export interface Mailer {
  /** Sends one rendered email. Throws EmailSendError when it couldn't be sent. */
  send(to: string, email: RenderedEmail): Promise<SendResult>;
  /** The set/reset-password email (D40), rendered and sent now. */
  sendPasswordLink(message: PasswordLinkMessage): Promise<void>;
}

/** The shared part: password emails go through the same templates and `send`. */
export abstract class BaseMailer implements Mailer {
  abstract send(to: string, email: RenderedEmail): Promise<SendResult>;

  async sendPasswordLink(message: PasswordLinkMessage): Promise<void> {
    await this.send(message.to, renderPasswordLink(message));
  }
}

/** No mail provider configured: records that an email would be sent. Never logs the body. */
export class LogMailer extends BaseMailer {
  send(to: string, email: RenderedEmail): Promise<SendResult> {
    log.info('Email not sent (no mail provider)', { template: email.template, to });
    return Promise.resolve({ messageId: null, delivery: 'logged' });
  }
}

/**
 * Local development "mail catcher": writes each email to a text file in `dir` (default
 * `.data/dev-mail`, git-ignored) so a tester can log in on their own machine. Used only when
 * APP_ENV=development (runtime.ts). Synthetic accounts only.
 */
export class DevFileMailer extends BaseMailer {
  constructor(private readonly dir: string) {
    super();
  }

  async send(to: string, email: RenderedEmail): Promise<SendResult> {
    await mkdir(this.dir, { recursive: true });
    const file = `${new Date().toISOString().replace(/[:.]/g, '-')}-${email.template.replace('_', '-')}.txt`;
    await writeFile(
      join(this.dir, file),
      [`To: ${to}`, `Subject: ${email.subject}`, '', email.text, ''].join('\n'),
      'utf8',
    );
    log.info('Dev email written', { template: email.template, file });
    return { messageId: null, delivery: 'captured' };
  }
}

/** Captured staging emails are kept this long, then deleted (they hold one-time links). */
export const STAGING_MAIL_KEEP_MS = 24 * 60 * 60 * 1000;

export interface CapturedMail {
  id: string;
  toEmail: string;
  template: string;
  subject: string;
  body: string;
  createdAt: Date;
}

/**
 * Staging "mail catcher": stores each email (text version) in `app.staging_mailbox` so the
 * tester reads it on the password-protected /dev/mailbox page. Used only when APP_ENV=staging
 * with the staging test pages on (runtime.ts). Never logs the body.
 */
export class StagingMailbox extends BaseMailer {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {
    super();
  }

  /** Deletes emails older than a day: their links may still work, so they mustn't linger. */
  private async prune(now: Date): Promise<void> {
    await this.db
      .delete(stagingMailbox)
      .where(lt(stagingMailbox.createdAt, new Date(now.getTime() - STAGING_MAIL_KEEP_MS)));
  }

  async send(to: string, email: RenderedEmail): Promise<SendResult> {
    const now = this.clock.now();
    await this.prune(now);
    await this.db.insert(stagingMailbox).values({
      toEmail: to,
      template: email.template,
      subject: email.subject,
      body: email.text,
      createdAt: now,
    });
    log.info('Staging email captured (not sent)', { template: email.template, to });
    return { messageId: null, delivery: 'captured' };
  }

  /** Newest first, only from the last day (older ones are deleted first). */
  async recent(limit = 25): Promise<CapturedMail[]> {
    const now = this.clock.now();
    await this.prune(now);
    const since = new Date(now.getTime() - STAGING_MAIL_KEEP_MS);
    return this.db
      .select()
      .from(stagingMailbox)
      .where(gte(stagingMailbox.createdAt, since))
      .orderBy(desc(stagingMailbox.createdAt))
      .limit(limit);
  }
}

/**
 * Sends through each mailer in turn (staging: the test mailbox first, then Postmark's Sandbox
 * server). The first provider message id is returned; a failure of any one is thrown.
 */
export class CompositeMailer extends BaseMailer {
  private readonly mailers: Mailer[];

  constructor(...mailers: Mailer[]) {
    super();
    this.mailers = mailers;
  }

  async send(to: string, email: RenderedEmail): Promise<SendResult> {
    let messageId: string | null = null;
    let delivery: SendResult['delivery'] = 'logged';
    const rank = { logged: 0, captured: 1, sent: 2 } as const;
    for (const mailer of this.mailers) {
      const result = await mailer.send(to, email);
      messageId ??= result.messageId;
      if (rank[result.delivery] > rank[delivery]) delivery = result.delivery;
    }
    return { messageId, delivery };
  }
}

/** Test double that keeps messages in memory; `failNext` makes the next sends throw. */
export class MemoryMailer extends BaseMailer {
  readonly passwordLinks: PasswordLinkMessage[] = [];
  readonly sent: { to: string; email: RenderedEmail }[] = [];
  readonly failNext: EmailSendError[] = [];
  #seq = 0;

  send(to: string, email: RenderedEmail): Promise<SendResult> {
    const failure = this.failNext.shift();
    if (failure) return Promise.reject(failure);
    this.sent.push({ to, email });
    this.#seq += 1;
    return Promise.resolve({ messageId: `mem-${this.#seq}`, delivery: 'sent' });
  }

  override async sendPasswordLink(message: PasswordLinkMessage): Promise<void> {
    await super.sendPasswordLink(message);
    this.passwordLinks.push(message);
  }

  lastPasswordLink(): PasswordLinkMessage | undefined {
    return this.passwordLinks.at(-1);
  }

  /** The emails of one template, oldest first. */
  ofTemplate(template: RenderedEmail['template']): { to: string; email: RenderedEmail }[] {
    return this.sent.filter((m) => m.email.template === template);
  }
}
