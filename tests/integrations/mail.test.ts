import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DevFileMailer } from '../../src/integrations/mail';

let dir: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('DevFileMailer (local development only)', () => {
  it('writes the login email to a file and keeps the code out of the log', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vfg-dev-mail-'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });

    await new DevFileMailer(join(dir, 'nested')).sendLoginCode({
      to: 'test.member@example.com',
      firstName: 'Avery',
      code: '042137',
      expiresInMinutes: 10,
    });

    const files = await readdir(join(dir, 'nested'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/-login-code\.txt$/);
    const content = await readFile(join(dir, 'nested', files[0]!), 'utf8');
    expect(content).toContain('To: test.member@example.com');
    expect(content).toContain('Your login code is 042137');
    expect(lines.join('\n')).not.toContain('042137');
  });
});
