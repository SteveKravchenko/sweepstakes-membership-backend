/**
 * Outgoing email. Postmark comes in M3; until it is approved (A5, A8) nothing is sent.
 * Real sending only through the Postmark implementation, never from tests.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../../lib/log';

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

export interface Mailer {
  sendPasswordLink(message: PasswordLinkMessage): Promise<void>;
}

const template = (message: PasswordLinkMessage) => `password_${message.kind}`;

/** Stand-in until Postmark (M3): records that an email would be sent. Never logs the link. */
export class LogMailer implements Mailer {
  sendPasswordLink(message: PasswordLinkMessage): Promise<void> {
    log.info('Email not sent (no mail provider yet)', {
      template: template(message),
      to: message.to,
    });
    return Promise.resolve();
  }
}

/** Plain-text body; the M3 templates (Kirill's HTML designs) replace it. */
function passwordLinkText(message: PasswordLinkMessage): { subject: string; body: string } {
  const set = message.kind === 'set';
  return {
    subject: set ? 'Set your Voyage for Good password' : 'Reset your Voyage for Good password',
    body: [
      `Hi ${message.firstName},`,
      '',
      set
        ? 'Welcome to Voyage for Good! Choose a password for your account here:'
        : 'Someone asked to reset the password for your account. To choose a new one, open:',
      message.url,
      '',
      `This link works once and expires in ${message.expiresIn}.`,
      set
        ? "If you didn't buy a membership, please tell us at support@voyageforgood.org."
        : "If you didn't ask for this, you can ignore this email.",
    ].join('\n'),
  };
}

/**
 * Local development "mail catcher": writes each email to a text file in `dir` (default
 * `.data/dev-mail`, git-ignored) so a tester can log in on their own machine before Postmark
 * exists. Used only when APP_ENV=development (server.ts). Synthetic accounts only.
 */
export class DevFileMailer implements Mailer {
  constructor(private readonly dir: string) {}

  async sendPasswordLink(message: PasswordLinkMessage): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const name = template(message).replace('_', '-');
    const file = `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}.txt`;
    const { subject, body } = passwordLinkText(message);
    await writeFile(
      join(this.dir, file),
      [`To: ${message.to}`, `Subject: ${subject}`, '', body, ''].join('\n'),
      'utf8',
    );
    log.info('Dev email written', { template: template(message), file });
  }
}

/** Test double that keeps messages in memory. */
export class MemoryMailer implements Mailer {
  readonly passwordLinks: PasswordLinkMessage[] = [];

  sendPasswordLink(message: PasswordLinkMessage): Promise<void> {
    this.passwordLinks.push(message);
    return Promise.resolve();
  }

  lastPasswordLink(): PasswordLinkMessage | undefined {
    return this.passwordLinks.at(-1);
  }
}
