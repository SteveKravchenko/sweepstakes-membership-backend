/**
 * The Vercel deployment contract (staging deployment, docs/17):
 * - Vercel's Hono preset serves the default export of the FIRST of app, index, server (root,
 *   then src/; each with js/cjs/mjs/ts/cts/mts) whose source matches its 'hono' import regex
 *   (vercel/vercel packages/hono/src/build.ts). That must be src/index.ts and nothing earlier.
 * - Vercel runs the compiled files as Node ESM ("type": "module"), so every relative import in
 *   src/ needs its .js extension.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  CompositeMailer,
  DevFileMailer,
  LogMailer,
  StagingMailbox,
} from '../../src/integrations/mail';
import { PostmarkMailer } from '../../src/integrations/mail/postmark';
import type { Db } from '../../src/db/client';
import { FakeClock } from '../../src/lib/time';
import { mailerFor } from '../../src/runtime';
import { testConfig } from '../helpers/app';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HONO_IMPORT = /(?:from|require|import)\s*(?:\(\s*)?["']hono["']\s*(?:\))?/;
const NAMES = ['app', 'index', 'server', 'src/app', 'src/index', 'src/server'];
const EXTENSIONS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('Vercel entry (Hono zero-config)', () => {
  it('src/index.ts is the first candidate that imports hono, and it exports the app', () => {
    const candidates = NAMES.flatMap((name) => EXTENSIONS.map((ext) => `${name}.${ext}`));
    const matching = candidates.filter(
      (file) =>
        existsSync(join(ROOT, file)) && HONO_IMPORT.test(readFileSync(join(ROOT, file), 'utf8')),
    );
    expect(matching).toEqual(['src/index.ts']);
    expect(readFileSync(join(ROOT, 'src/index.ts'), 'utf8')).toMatch(/^export default app;$/m);
  });

  it('every relative import in src/ has a .js extension that maps to a source file', () => {
    const problems: string[] = [];
    for (const file of sourceFiles(join(ROOT, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(
        /(?:\bfrom\s+|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g,
      )) {
        const spec = match[1]!;
        const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
        if (!spec.endsWith('.js') || !existsSync(target)) {
          problems.push(`${relative(ROOT, file)}: ${spec}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('Vercel type check (deploy log)', () => {
  // Vercel type-checks through a TypeScript language service that does not follow pnpm's
  // symlinks. @types/node's own dependency undici-types must therefore be at the top of
  // node_modules (publicHoistPattern in pnpm-workspace.yaml), or Response/Request lose their
  // members and the deploy log fills with errors.
  it('undici-types is hoisted, and it is the copy @types/node uses', () => {
    const hoisted = join(ROOT, 'node_modules/undici-types');
    expect(existsSync(join(hoisted, 'package.json'))).toBe(true);
    const typesNode = realpathSync(join(ROOT, 'node_modules/@types/node'));
    expect(realpathSync(hoisted)).toBe(realpathSync(join(typesNode, '../../undici-types')));
  });

  it('src/index.ts and everything it imports type-check without following symlinks', () => {
    const configFile = join(ROOT, 'tsconfig.json');
    const config = ts.readConfigFile(configFile, (f) => ts.sys.readFile(f));
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      ROOT,
      undefined,
      configFile,
    );
    const entry = join(ROOT, 'src/index.ts');
    const service = ts.createLanguageService(
      {
        getScriptFileNames: () => [entry],
        getScriptVersion: () => '1',
        getScriptSnapshot: (f) =>
          existsSync(f) ? ts.ScriptSnapshot.fromString(readFileSync(f, 'utf8')) : undefined,
        fileExists: (f) => ts.sys.fileExists(f),
        readFile: (f) => ts.sys.readFile(f),
        readDirectory: (...args) => ts.sys.readDirectory(...args),
        getDirectories: (d) => ts.sys.getDirectories(d),
        directoryExists: (d) => ts.sys.directoryExists(d),
        useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
        getCurrentDirectory: () => ROOT,
        getCompilationSettings: () => parsed.options,
        getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
        // No realpath: like Vercel's build.
      },
      ts.createDocumentRegistry(),
    );
    const problems = service
      .getProgram()!
      .getSourceFiles()
      .filter((f) => !f.fileName.includes('/node_modules/'))
      .flatMap((f) =>
        service.getSemanticDiagnostics(f.fileName).map((d) => {
          const { line, character } = f.getLineAndCharacterOfPosition(d.start ?? 0);
          const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
          return `${relative(ROOT, f.fileName)}(${line + 1},${character + 1}): ${text}`;
        }),
      );
    expect(problems).toEqual([]);
  }, 60_000);
});

describe('password emails per environment (runtime.ts)', () => {
  const ca = readFileSync(join(ROOT, 'tests/fixtures/test-ca.pem'), 'utf8');
  const db = {} as Db;
  const clock = new FakeClock('2026-10-13T15:00:00Z');
  const staging = {
    APP_ENV: 'staging',
    SITE_URL: 'https://staging.example.test',
    DATABASE_CA_CERT: ca,
  };

  it('development → files, staging with test pages → mailbox, otherwise → log only', () => {
    expect(mailerFor(testConfig({ APP_ENV: 'development' }), db, clock)).toBeInstanceOf(
      DevFileMailer,
    );
    expect(
      mailerFor(testConfig({ ...staging, STAGING_ACCESS_PASSWORD: 'x'.repeat(32) }), db, clock),
    ).toBeInstanceOf(StagingMailbox);
    expect(mailerFor(testConfig(staging), db, clock)).toBeInstanceOf(LogMailer);
    // Production never runs without Postmark: emails would be dropped while looking sent.
    expect(() =>
      testConfig({
        ...staging,
        APP_ENV: 'production',
        ANET_ENV: 'production',
        SITE_URL: 'https://voyageforgood.org',
      }),
    ).toThrow(/POSTMARK_SERVER_TOKEN is required in production/);
  });

  it('with a Postmark token (M3.2, D66): Postmark; on staging with test pages also the mailbox', () => {
    const postmark = {
      POSTMARK_SERVER_TOKEN: 'fake-token',
      POSTMARK_FROM: 'Voyage for Good <support@voyageforgood.org>',
    };
    expect(
      mailerFor(
        testConfig({ ...staging, ...postmark, STAGING_ACCESS_PASSWORD: 'x'.repeat(32) }),
        db,
        clock,
      ),
    ).toBeInstanceOf(CompositeMailer);
    expect(mailerFor(testConfig({ ...staging, ...postmark }), db, clock)).toBeInstanceOf(
      PostmarkMailer,
    );
    expect(
      mailerFor(
        testConfig({
          ...staging,
          ...postmark,
          APP_ENV: 'production',
          ANET_ENV: 'production',
          SITE_URL: 'https://voyageforgood.org',
        }),
        db,
        clock,
      ),
    ).toBeInstanceOf(PostmarkMailer);
    // Development never sends, even with a token.
    expect(
      mailerFor(testConfig({ APP_ENV: 'development', ...postmark }), db, clock),
    ).toBeInstanceOf(DevFileMailer);
  });

  it('a token without a sender, or a malformed sender, is refused at start', () => {
    expect(() => testConfig({ POSTMARK_SERVER_TOKEN: 'fake-token' })).toThrow(/POSTMARK_FROM/);
    expect(() =>
      testConfig({ POSTMARK_SERVER_TOKEN: 'fake-token', POSTMARK_FROM: 'Voyage for Good' }),
    ).toThrow(/POSTMARK_FROM/);
    expect(testConfig({ POSTMARK_FROM: 'support@voyageforgood.org' }).POSTMARK_MESSAGE_STREAM).toBe(
      'outbound',
    );
    expect(() => testConfig({ WAITLIST_NOTICE_TO: 'not an address' })).toThrow(
      /WAITLIST_NOTICE_TO/,
    );
  });
});
