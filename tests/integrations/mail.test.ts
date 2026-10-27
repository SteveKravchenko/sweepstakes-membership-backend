import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DevFileMailer, LogMailer } from '../../src/integrations/mail';

let dir: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const message = {
  to: 'test.member@example.com',
  firstName: 'Avery',
  kind: 'set' as const,
  url: 'https://voyageforgood.org/reset-password?token=secret-token-value',
  expiresIn: '7 days',
};

describe('password emails before Postmark (D40)', () => {
  it('DevFileMailer writes the email to a file and keeps the link out of the log', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vfg-dev-mail-'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });

    await new DevFileMailer(join(dir, 'nested')).sendPasswordLink(message);

    const files = await readdir(join(dir, 'nested'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/-password-set\.txt$/);
    const content = await readFile(join(dir, 'nested', files[0]!), 'utf8');
    expect(content).toContain('To: test.member@example.com');
    expect(content).toContain('Subject: Welcome to Voyage for Good: set your password');
    expect(content).toContain(message.url);
    expect(content).toContain('expires in 7 days');
    expect(lines.join('\n')).not.toContain('secret-token-value');
  });

  it('LogMailer records the template, never the link', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await new LogMailer().sendPasswordLink({ ...message, kind: 'reset' });
    expect(lines.join('\n')).toContain('password_reset');
    expect(lines.join('\n')).not.toContain('secret-token-value');
  });
});
