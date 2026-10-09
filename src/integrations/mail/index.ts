/**
 * Outgoing email. Postmark comes in M3; until it is approved (A5, A8) nothing is sent.
 * Real sending only through the Postmark implementation, never from tests.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../../lib/log';

export interface LoginCodeMessage {
  to: string;
  firstName: string;
  code: string;
  expiresInMinutes: number;
}

export interface Mailer {
  sendLoginCode(message: LoginCodeMessage): Promise<void>;
}

/** Development stand-in: records that an email would be sent. Never logs the code. */
export class LogMailer implements Mailer {
  sendLoginCode(message: LoginCodeMessage): Promise<void> {
    log.info('Email not sent (no mail provider yet)', {
      template: 'login_code',
      to: message.to,
    });
    return Promise.resolve();
  }
}

/**
 * Local development "mail catcher": writes each email to a text file in `dir` (default
 * `.data/dev-mail`, git-ignored) so a tester can log in on their own machine before Postmark
 * exists. Used only when APP_ENV=development (server.ts). Synthetic accounts only.
 */
export class DevFileMailer implements Mailer {
  constructor(private readonly dir: string) {}

  async sendLoginCode(message: LoginCodeMessage): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = `${new Date().toISOString().replace(/[:.]/g, '-')}-login-code.txt`;
    const body = [
      `To: ${message.to}`,
      'Subject: Your Voyage for Good login code',
      '',
      `Hi ${message.firstName},`,
      '',
      `Your login code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`,
      '',
    ].join('\n');
    await writeFile(join(this.dir, file), body, 'utf8');
    log.info('Dev email written', { template: 'login_code', file });
  }
}

/** Test double that keeps messages in memory. */
export class MemoryMailer implements Mailer {
  readonly loginCodes: LoginCodeMessage[] = [];

  sendLoginCode(message: LoginCodeMessage): Promise<void> {
    this.loginCodes.push(message);
    return Promise.resolve();
  }

  lastLoginCode(): LoginCodeMessage | undefined {
    return this.loginCodes.at(-1);
  }
}
