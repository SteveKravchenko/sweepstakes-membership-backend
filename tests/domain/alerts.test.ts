/**
 * The alert email (Q20): every ALERT is stored (masked) at the end of the request that raised it,
 * and at most one email an hour lists the new ones, grouped, to ALERT_EMAIL_TO (in production
 * without it: WAITLIST_NOTICE_TO). Synthetic data only.
 */
import { isNull } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { alerts, outbox } from '../../src/db/schema';
import {
  ALERT_RETENTION_DAYS,
  alertRecipients,
  flushAlerts,
  installAlertCapture,
  purgeOldAlerts,
  queueAlertDigest,
} from '../../src/domain/alerts';
import { processEmailJobs } from '../../src/domain/email/worker';
import { EmailSendError } from '../../src/integrations/mail';
import { alertAtMostEvery, createLogger, log, onAlert, type AlertRecord } from '../../src/lib/log';
import { emailDepsFrom } from '../../src/routes/deps';
import { createTestApp, testConfig, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';

const silent = () => undefined;
let template: TestDb;
let t: TestApp;

beforeAll(async () => {
  template = await createTestDb();
  installAlertCapture();
});
afterAll(async () => {
  await template.pg.close();
});
afterEach(async () => {
  // Each test that opened an app closes it once (a test may have closed it already).
  if (t) await t.pg.close().catch(() => undefined);
  t = undefined as unknown as TestApp;
});

async function app(env: Record<string, string> = {}) {
  t = await createTestApp({
    now: ct('2027-04-10', '12:00:00').toISOString(),
    env: { CRON_SECRET: 'e'.repeat(40), ...env },
    testDb: await cloneTestDb(template),
  });
  await flushAlerts(t.db); // nothing left over from another test
  await t.db.delete(alerts);
}

describe('the logger hands every ALERT, masked, to its listeners', () => {
  it('only error messages that start with "ALERT:", without the prefix, personal data masked', () => {
    const got: AlertRecord[] = [];
    const off = onAlert((a) => got.push(a));
    const quiet = createLogger(silent);
    quiet.error('ALERT: card update refused for jane.doe@example.com', {
      memberId: 'm-1',
      phone: '(512) 555-0142',
    });
    quiet.error('Unhandled error');
    quiet.warn('ALERT: a warning is not an alert');
    off();
    quiet.error('ALERT: after the listener was removed');
    expect(got).toHaveLength(1);
    expect(got[0]!.message).toBe('card update refused for j***@example.com');
    expect(got[0]!.context).toEqual({ memberId: 'm-1', phone: '[REDACTED]' });
  });

  it('a listener that throws never stops the log line', () => {
    const lines: string[] = [];
    const off = onAlert(() => {
      throw new Error('broken listener');
    });
    createLogger((_l, line) => lines.push(line)).error('ALERT: still logged');
    off();
    expect(lines).toHaveLength(1);
  });
});

describe('alerts are stored at the end of the request that raised them', () => {
  it('an ALERT before a request is written when the request ends (any route)', async () => {
    await app();
    log.error('ALERT: reconciliation: test_kind', { transId: '120000000001' });
    expect(await t.db.select().from(alerts)).toHaveLength(0);
    expect((await t.app.request('/health')).status).toBe(200);
    const rows = await t.db.select().from(alerts);
    expect(rows.map((r) => r.message)).toEqual(['reconciliation: test_kind']);
    expect(rows[0]!.context).toEqual({ transId: '120000000001' });
    expect(rows[0]!.queuedAt).toBeNull();
  });

  it('a failing write never throws (the request still answers)', async () => {
    await app();
    log.error('ALERT: kept even if the database is down');
    await t.pg.close();
    await expect(flushAlerts(t.db)).resolves.toBe(0);
  });
});

describe('the alert email: at most once an hour, to Elena + the developer (Q20)', () => {
  it('recipients: ALERT_EMAIL_TO; in production without it, WAITLIST_NOTICE_TO; else none', () => {
    expect(alertRecipients(testConfig({ ALERT_EMAIL_TO: 'a@example.com, b@example.com' }))).toBe(
      'a@example.com, b@example.com',
    );
    expect(alertRecipients(testConfig({ WAITLIST_NOTICE_TO: 'info@example.com' }))).toBeNull();
    expect(
      alertRecipients({
        ...testConfig({ WAITLIST_NOTICE_TO: 'info@example.com' }),
        APP_ENV: 'production',
      }),
    ).toBe('info@example.com');
  });

  it('ALERT_EMAIL_TO accepts comma-separated addresses only', () => {
    expect(() => testConfig({ ALERT_EMAIL_TO: 'not-an-address' })).toThrow(/ALERT_EMAIL_TO/);
    expect(testConfig({ ALERT_EMAIL_TO: ' a@example.com ,b@example.com ' }).ALERT_EMAIL_TO).toBe(
      'a@example.com, b@example.com',
    );
  });

  it('without recipients nothing is queued; the alerts stay for the admin page', async () => {
    await app();
    log.error('ALERT: no one to tell');
    await flushAlerts(t.db);
    expect(await queueAlertDigest(t.db, t.config, t.clock.now())).toBe(false);
    expect(await t.db.select().from(outbox)).toHaveLength(0);
  });

  it('one email for all waiting alerts, grouped with counts; then none for 60 minutes', async () => {
    await app({ ALERT_EMAIL_TO: 'elena.test@example.com, dev.test@example.com' });
    t.clock.set(ct('2027-04-10', '12:58:00'));
    log.error('ALERT: renewal charge rejected by the gateway; nothing charged', {
      membershipId: 'ms-1',
    });
    log.error('ALERT: renewal charge rejected by the gateway; nothing charged', {
      membershipId: 'ms-2',
    });
    log.error('ALERT: webhook could not be applied; given up', { eventId: 'ev-1' });
    await flushAlerts(t.db);
    expect(await queueAlertDigest(t.db, t.config, t.clock.now())).toBe(true);
    expect(await t.db.select().from(alerts).where(isNull(alerts.queuedAt))).toHaveLength(0);
    // A new alert 3 minutes later, in the next clock hour: still no second email (60 minutes).
    log.error('ALERT: a later one');
    await flushAlerts(t.db);
    t.clock.set(ct('2027-04-10', '13:01:00'));
    expect(await queueAlertDigest(t.db, t.config, t.clock.now())).toBe(false);

    await processEmailJobs(emailDepsFrom(t));
    expect(t.mailer.sent).toHaveLength(1);
    const { to, email } = t.mailer.sent[0]!;
    expect(to).toBe('elena.test@example.com, dev.test@example.com');
    expect(email.template).toBe('alert_digest');
    expect(email.subject).toBe('Voyage for Good (test): 3 new alerts');
    expect(email.text).toContain(
      'renewal charge rejected by the gateway; nothing charged (2 times',
    );
    // The latest details of a kind are shown (these two share a millisecond: either one).
    expect(email.text).toMatch(/"membershipId":"ms-[12]"/);
    expect(email.text).toContain('webhook could not be applied; given up (');
    expect(email.text).not.toContain('a later one');

    // 60 minutes after the first: the waiting alert gets its own email.
    t.clock.set(ct('2027-04-10', '13:59:00'));
    expect(await queueAlertDigest(t.db, t.config, t.clock.now())).toBe(true);
    await processEmailJobs(emailDepsFrom(t));
    expect(t.mailer.sent).toHaveLength(2);
    expect(t.mailer.sent[1]!.email.text).toContain('a later one');
    expect(t.mailer.sent[1]!.email.subject).toBe('Voyage for Good (test): 1 new alert');
  });

  it('a flood of one kind never holds back another kind (review of D92, M2)', async () => {
    await app({ ALERT_EMAIL_TO: 'dev.test@example.com' });
    await t.db.insert(alerts).values(
      Array.from({ length: 450 }, (_, i) => ({
        message: 'many wrong admin passwords for one account from several places',
        context: { n: i },
        createdAt: new Date(t.clock.now().getTime() - (450 - i) * 1000),
      })),
    );
    log.error('ALERT: renewal charged twice; refund one', { membershipId: 'ms-9' });
    await flushAlerts(t.db);
    expect(await queueAlertDigest(t.db, t.config, t.clock.now())).toBe(true);
    await processEmailJobs(emailDepsFrom(t));
    const { email } = t.mailer.sent[0]!;
    expect(email.subject).toBe('Voyage for Good (test): 451 new alerts');
    expect(email.text).toContain(
      'many wrong admin passwords for one account from several places (450 times',
    );
    expect(email.text).toContain('renewal charged twice; refund one (');
    expect(await t.db.select().from(alerts).where(isNull(alerts.queuedAt))).toHaveLength(0);
  });

  it('the email cron queues it (GET /v1/cron/emails)', async () => {
    await app({ ALERT_EMAIL_TO: 'dev.test@example.com' });
    log.error('ALERT: something for a person');
    const res = await t.app.request('/v1/cron/emails', {
      headers: { Authorization: `Bearer ${'e'.repeat(40)}` },
    });
    expect(res.status).toBe(200);
    // The alert was raised before this request: written at its end, emailed by the next run.
    const again = await t.app.request('/v1/cron/emails', {
      headers: { Authorization: `Bearer ${'e'.repeat(40)}` },
    });
    expect(await again.json()).toMatchObject({ ok: true, alertEmail: true });
    expect(t.mailer.sent.map((s) => s.email.template)).toContain('alert_digest');
  });
});

describe('the alert email never gets in the way (review of D92)', () => {
  it('M1: without the alerts table (code before its migration) member emails still go out', async () => {
    await app({ ALERT_EMAIL_TO: 'dev.test@example.com' });
    await t.pg.query('drop table app.alerts');
    log.error('ALERT: raised while the table is missing');
    const res = await t.app.request('/v1/cron/emails', {
      headers: { Authorization: `Bearer ${'e'.repeat(40)}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, alertEmail: false });
  });

  it('L4: the alert email failing is not itself an alert (no hourly loop)', async () => {
    await app({ ALERT_EMAIL_TO: 'dev.test@example.com' });
    log.error('ALERT: the first one');
    await flushAlerts(t.db);
    expect(await queueAlertDigest(t.db, t.config, t.clock.now())).toBe(true);
    t.mailer.failNext.push(new EmailSendError(true, 'postmark_422_406', 'inactive'));
    expect(await processEmailJobs(emailDepsFrom(t))).toMatchObject({ failed: 1 });
    await flushAlerts(t.db);
    expect(await t.db.select().from(alerts).where(isNull(alerts.queuedAt))).toHaveLength(0);
  });

  it('L6: alerts older than 90 days are deleted by the nightly clean-up', async () => {
    await app();
    const now = t.clock.now();
    const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
    await t.db.insert(alerts).values([
      { message: 'old', createdAt: days(ALERT_RETENTION_DAYS + 1) },
      { message: 'recent', createdAt: days(10) },
    ]);
    expect(await purgeOldAlerts(t.db, now)).toBe(1);
    expect((await t.db.select().from(alerts)).map((a) => a.message)).toEqual(['recent']);
  });

  it('M2/L7: an alert outsiders can repeat is raised once per window per key', () => {
    const got: AlertRecord[] = [];
    const off = onAlert((a) => got.push(a));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      alertAtMostEvery('test:a', 60_000, 'guessing', { adminId: 'a-1' });
      alertAtMostEvery('test:a', 60_000, 'guessing', { adminId: 'a-1' });
      alertAtMostEvery('test:a', 60_000, 'guessing', { adminId: 'a-1' });
      alertAtMostEvery('test:b', 60_000, 'guessing', { adminId: 'a-2' });
      clock.mockReturnValue(1_000_000 + 60_000);
      alertAtMostEvery('test:a', 60_000, 'guessing', { adminId: 'a-1' });
    } finally {
      clock.mockRestore();
      off();
    }
    expect(got.map((a) => a.context)).toEqual([
      { adminId: 'a-1' },
      { adminId: 'a-2' },
      { adminId: 'a-1', repeatsBefore: 2 },
    ]);
  });
});
