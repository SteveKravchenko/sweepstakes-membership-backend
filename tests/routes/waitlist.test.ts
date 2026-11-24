/**
 * Waitlist and Early Bird capture (M2.6, REQ-WL-1…7, D23, D24, D39, T41). Synthetic emails only.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  exports,
  members,
  outbox,
  subscriberListEmails,
  subscriberListUploads,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import { eraseWaitlistPerson, exportWaitlistData } from '../../src/domain/admin/privacy';
import { latestRun, processEntryJobs } from '../../src/domain/entries/ledger';
import {
  FIRST_NAME_CONTEXT,
  importUnsubscribes,
  joinWaitlist,
  previewSubscriberList,
  recordEmailToolEvents,
  storeSubscriberList,
  waitlistRecord,
} from '../../src/domain/waitlist';
import { WAITLIST_CONSENT_TEXTS } from '../../src/domain/waitlist/consent';
import { FieldCipher } from '../../src/lib/crypto';
import { createTestApp, postJson, TEST_ORIGIN, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';

let template: TestDb;
let t: TestApp;
let seq = 0;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
afterEach(async () => {
  await t?.pg.close();
});

async function app(now: Date = ct('2027-02-10', '09:00:00')) {
  t = await createTestApp({ now: now.toISOString(), testDb: await cloneTestDb(template) });
}

const join = (
  email: string,
  extra: Record<string, unknown> = {},
  ip = `203.0.113.${++seq % 250}`,
) => postJson(t.app, '/v1/waitlist', { email, sourcePage: '/join', ...extra }, { 'x-real-ip': ip });

const ledger = () => ({ db: t.db, clock: t.clock, lookupKey: t.config.LOOKUP_HMAC_KEY });

describe('POST /v1/waitlist (REQ-WL-1, 2, 6, 7)', () => {
  it('records the sign-up with the server time, encrypted, as a website event; queues the tool and the notice', async () => {
    await app();
    const res = await join('Ana.Example@Example.com ');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });

    const record = await waitlistRecord(t, 'ana.example@example.com');
    expect(record?.subscriber).toMatchObject({
      status: 'subscribed',
      firstSubscribedAt: ct('2027-02-10', '09:00:00'),
    });
    // Never stored in clear text.
    expect(record!.subscriber.emailEnc).not.toContain('ana.example');
    expect(record!.events).toEqual([
      expect.objectContaining({ type: 'subscribe', source: 'website', sourcePage: '/join' }),
    ]);
    expect(record!.events[0]!.ipHash).toMatch(/^[0-9a-f]{64}$/);
    const jobs = await t.db.select({ type: outbox.type }).from(outbox);
    expect(jobs.map((j) => j.type).sort()).toEqual(['email.waitlist_notice', 'emailtool.add']);
  });

  it('a second sign-up changes nothing: the first time stays official (REQ-WL-2)', async () => {
    await app();
    await join('ben@example.com');
    t.clock.set(ct('2027-03-01', '09:00:00'));
    expect((await join('  BEN@example.com')).status).toBe(202);
    const record = await waitlistRecord(t, 'ben@example.com');
    expect(record!.subscriber.firstSubscribedAt).toEqual(ct('2027-02-10', '09:00:00'));
    expect(record!.events).toHaveLength(1);
  });

  it('after an unsubscribe, signing up again is a resubscribe (history kept, REQ-WL-4)', async () => {
    await app();
    await join('cara@example.com');
    await recordEmailToolEvents(
      t,
      [{ email: 'cara@example.com', type: 'unsubscribe', occurredAt: ct('2027-02-20') }],
      'emailtool_webhook',
    );
    t.clock.set(ct('2027-02-25', '09:00:00'));
    await join('cara@example.com');
    const record = await waitlistRecord(t, 'cara@example.com');
    expect(record!.events.map((e) => [e.type, e.source])).toEqual([
      ['subscribe', 'website'],
      ['unsubscribe', 'emailtool_webhook'],
      ['resubscribe', 'website'],
    ]);
    expect(record!.subscriber.status).toBe('subscribed');
  });

  it('a filled honeypot (vfg_hp) is answered 202 and stores nothing; bad input is refused', async () => {
    await app();
    expect((await join('bot@example.com', { vfg_hp: 'Acme' })).status).toBe(202);
    expect(await t.db.select().from(waitlistSubscribers)).toEqual([]);
    expect((await join('not-an-email')).status).toBe(400);
  });

  it('an autofilled "company" field never drops a real person; an odd sourcePage is stored as unknown', async () => {
    await app();
    expect((await join('kim@example.com', { company: 'Acme' })).status).toBe(202);
    expect(await waitlistRecord(t, 'kim@example.com')).not.toBeNull();
    expect((await join('dee@example.com', { sourcePage: 'javascript:alert(1)' })).status).toBe(202);
    const record = await waitlistRecord(t, 'dee@example.com');
    expect(record!.events[0]!.sourcePage).toBeNull();
  });

  it('rate limits per email and refuses requests without the site origin (CSRF)', async () => {
    await app();
    for (let i = 0; i < 5; i++) expect((await join('eve@example.com')).status).toBe(202);
    expect((await join('eve@example.com')).status).toBe(429);
    const res = await t.app.request('/v1/waitlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ email: 'fay@example.com' }),
    });
    expect(res.status).toBe(403);
    expect(TEST_ORIGIN).toBe('https://voyageforgood.org');
  });

  it('the email-tool webhook does not exist while no tool is chosen (E1)', async () => {
    await app();
    const res = await t.app.request('/v1/webhooks/email-tool/noop', { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
  });
});

describe('the full form (X1, D94): first name, state, 21+, email consent', () => {
  const FULL = {
    firstName: '  Avery ',
    state: 'tx',
    ageConfirmed: true,
    emailConsent: true,
    consentVersion: 'wl-1',
  };
  const details = async (email: string) => {
    const record = await waitlistRecord(t, email);
    const s = record!.subscriber;
    return {
      firstName: s.firstNameEnc
        ? new FieldCipher(t.config.FIELD_ENCRYPTION_KEYS).decrypt(
            s.firstNameEnc,
            FIRST_NAME_CONTEXT,
          )
        : null,
      state: s.state,
      ageConfirmedAt: s.ageConfirmedAt,
      consentVersion: s.consentVersion,
      consentAt: s.consentAt,
      firstNameEnc: s.firstNameEnc,
    };
  };

  it('stores the details with the server time; the first name only encrypted', async () => {
    await app();
    expect((await join('x1.full@example.com', FULL)).status).toBe(202);
    const d = await details('x1.full@example.com');
    expect(d).toMatchObject({
      firstName: 'Avery',
      state: 'TX',
      ageConfirmedAt: ct('2027-02-10', '09:00:00'),
      consentVersion: 'wl-1',
      consentAt: ct('2027-02-10', '09:00:00'),
    });
    expect(d.firstNameEnc).not.toContain('Avery');
  });

  it('the email-only form still works and stores no details', async () => {
    await app();
    expect((await join('x1.footer@example.com')).status).toBe(202);
    expect(await details('x1.footer@example.com')).toMatchObject({
      firstName: null,
      state: null,
      ageConfirmedAt: null,
      consentVersion: null,
      consentAt: null,
    });
  });

  it('New York, Florida and Other (OT) may join: stored, not refused', async () => {
    await app();
    for (const [email, state] of [
      ['x1.ny@example.com', 'NY'],
      ['x1.fl@example.com', 'fl'],
      ['x1.ot@example.com', 'OT'],
    ] as const) {
      expect((await join(email, { ...FULL, state })).status).toBe(202);
      expect((await details(email)).state).toBe(state.toUpperCase());
    }
  });

  it('a repeat sign-up while subscribed changes nothing: no one adds a name or consent to someone else (review M1)', async () => {
    await app();
    await join('x1.repeat@example.com');
    t.clock.set(ct('2027-02-11', '09:00:00'));
    expect(
      (await join('x1.repeat@example.com', { ...FULL, firstName: 'Mallory', state: 'NY' })).status,
    ).toBe(202);
    expect(await details('x1.repeat@example.com')).toMatchObject({
      firstName: null,
      state: null,
      ageConfirmedAt: null,
      consentVersion: null,
      consentAt: null,
    });
    await join('x1.full2@example.com', FULL);
    await join('x1.full2@example.com', { ...FULL, firstName: 'Eve', state: 'NV' });
    expect(await details('x1.full2@example.com')).toMatchObject({
      firstName: 'Avery',
      state: 'TX',
      consentAt: ct('2027-02-11', '09:00:00'),
    });
    // Still one sign-up event and the first time.
    const record = await waitlistRecord(t, 'x1.repeat@example.com');
    expect(record!.events).toHaveLength(1);
    expect(record!.subscriber.firstSubscribedAt).toEqual(ct('2027-02-10', '09:00:00'));
  });

  it("a resubscribe is a new opt-in: this time's boxes (an email-only rejoin clears an old consent); name and state stay, a missing one is filled", async () => {
    await app();
    await join('x1.back@example.com', FULL);
    const unsubscribe = (email: string, day: string) =>
      recordEmailToolEvents(
        t,
        [{ email, type: 'unsubscribe', occurredAt: ct(day) }],
        'emailtool_webhook',
      );
    await unsubscribe('x1.back@example.com', '2027-02-20');
    t.clock.set(ct('2027-02-25', '09:00:00'));
    await join('x1.back@example.com', { ...FULL, firstName: 'Other', state: 'CA' });
    expect(await details('x1.back@example.com')).toMatchObject({
      firstName: 'Avery',
      state: 'TX',
      ageConfirmedAt: ct('2027-02-25', '09:00:00'),
      consentVersion: 'wl-1',
      consentAt: ct('2027-02-25', '09:00:00'),
    });
    // Rejoining from the email-only footer: no boxes ticked this time.
    await unsubscribe('x1.back@example.com', '2027-03-01');
    t.clock.set(ct('2027-03-05', '09:00:00'));
    await join('x1.back@example.com');
    expect(await details('x1.back@example.com')).toMatchObject({
      firstName: 'Avery',
      state: 'TX',
      ageConfirmedAt: null,
      consentVersion: null,
      consentAt: null,
    });
    // A footer sign-up that rejoins with the full form gets its name and state.
    await join('x1.footer2@example.com');
    await unsubscribe('x1.footer2@example.com', '2027-03-06');
    t.clock.set(ct('2027-03-10', '09:00:00'));
    await join('x1.footer2@example.com', FULL);
    expect(await details('x1.footer2@example.com')).toMatchObject({
      firstName: 'Avery',
      state: 'TX',
      consentAt: ct('2027-03-10', '09:00:00'),
    });
  });

  it('refuses bad details with the field named; a version without the box records nothing', async () => {
    await app();
    const refused = async (extra: Record<string, unknown>, field: string) => {
      const res = await join('x1.bad@example.com', extra);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION', field } });
    };
    await refused({ firstName: '' }, 'firstName');
    await refused({ firstName: 'x'.repeat(101) }, 'firstName');
    await refused({ firstName: 'Av\u0007ery' }, 'firstName');
    await refused({ state: 'PR' }, 'state');
    await refused({ state: 'XX' }, 'state');
    await refused({ ageConfirmed: false }, 'ageConfirmed');
    await refused({ emailConsent: true }, 'consentVersion');
    await refused({ emailConsent: true, consentVersion: 'v9' }, 'consentVersion');
    expect(await waitlistRecord(t, 'x1.bad@example.com')).toBeNull();

    expect((await join('x1.version@example.com', { consentVersion: 'wl-1' })).status).toBe(202);
    expect(await details('x1.version@example.com')).toMatchObject({
      consentVersion: null,
      consentAt: null,
    });
  });

  it("a waitlist person's privacy copy shows the details; deleting removes them (REQ-SEC-6)", async () => {
    await app();
    await join('x1.privacy@example.com', FULL);
    const deps = {
      db: t.db,
      clock: t.clock,
      fieldKeys: t.config.FIELD_ENCRYPTION_KEYS,
      lookupKey: t.config.LOOKUP_HMAC_KEY,
    };
    const { json } = await exportWaitlistData(deps, 'test-admin', 'x1.privacy@example.com');
    expect((JSON.parse(json) as { waitlist: unknown }).waitlist).toMatchObject({
      firstName: 'Avery',
      state: 'TX',
      ageConfirmed: { at: ct('2027-02-10', '09:00:00').toISOString(), text: 'I am 21 or older' },
      emailConsent: {
        at: ct('2027-02-10', '09:00:00').toISOString(),
        version: 'wl-1',
        text: WAITLIST_CONSENT_TEXTS['wl-1']!.email,
      },
    });
    await eraseWaitlistPerson(deps, 'test-admin', 'x1.privacy@example.com');
    expect(await waitlistRecord(t, 'x1.privacy@example.com')).toBeNull();
  });
});

describe('ad source tags (X1.6, D96): the first touch, cleaned, never refused', () => {
  const TAGS = {
    source: ' Facebook ',
    medium: 'Paid Social',
    campaign: 'prelaunch_2027',
    content: 'beach-trip_video_v2',
  };
  const CLEAN = {
    firstTouchSource: 'facebook',
    firstTouchMedium: 'paid_social',
    firstTouchCampaign: 'prelaunch_2027',
    firstTouchContent: 'beach-trip_video_v2',
  };
  const NONE = {
    firstTouchSource: null,
    firstTouchMedium: null,
    firstTouchCampaign: null,
    firstTouchContent: null,
  };
  const tags = async (email: string) => {
    const s = (await waitlistRecord(t, email))!.subscriber;
    return {
      firstTouchSource: s.firstTouchSource,
      firstTouchMedium: s.firstTouchMedium,
      firstTouchCampaign: s.firstTouchCampaign,
      firstTouchContent: s.firstTouchContent,
    };
  };
  const unsubscribe = (email: string, day: string) =>
    recordEmailToolEvents(
      t,
      [{ email, type: 'unsubscribe', occurredAt: ct(day) }],
      'emailtool_webhook',
    );

  it('stores the tags lowercased, spaces as _, from the email-only form too', async () => {
    await app();
    expect((await join('x16.tags@example.com', { firstTouch: TAGS })).status).toBe(202);
    expect(await tags('x16.tags@example.com')).toEqual(CLEAN);
    // Only some tags: the others stay empty.
    await join('x16.some@example.com', { firstTouch: { source: 'instagram' } });
    expect(await tags('x16.some@example.com')).toEqual({ ...NONE, firstTouchSource: 'instagram' });
    // No tags at all (a visit not from a tagged link).
    await join('x16.none@example.com');
    expect(await tags('x16.none@example.com')).toEqual(NONE);
  });

  it('an unusable tag is dropped and the sign-up still goes ahead', async () => {
    await app();
    const bad = [
      { source: '=HYPERLINK("x")', medium: '-paid', campaign: 'a/b', content: 5 },
      { source: 'x'.repeat(101), medium: '', campaign: 'Été', content: null },
      'facebook',
      ['facebook'],
      null,
    ];
    let n = 0;
    for (const firstTouch of bad) {
      const email = `x16.bad${++n}@example.com`;
      expect((await join(email, { firstTouch })).status).toBe(202);
      expect(await tags(email)).toEqual(NONE);
    }
    // A usable tag next to unusable ones is kept.
    await join('x16.mixed@example.com', { firstTouch: { source: 'tiktok', medium: '<b>' } });
    expect(await tags('x16.mixed@example.com')).toEqual({ ...NONE, firstTouchSource: 'tiktok' });
    // 100 characters is the limit.
    await join('x16.long@example.com', { firstTouch: { content: 'a'.repeat(100) } });
    expect((await tags('x16.long@example.com')).firstTouchContent).toBe('a'.repeat(100));
  });

  it('the first touch stays: a repeat or a resubscribe never replaces it; a rejoin with none on record fills it', async () => {
    await app();
    await join('x16.first@example.com', { firstTouch: TAGS });
    t.clock.set(ct('2027-02-11', '09:00:00'));
    await join('x16.first@example.com', { firstTouch: { source: 'google', medium: 'cpc' } });
    expect(await tags('x16.first@example.com')).toEqual(CLEAN);
    await unsubscribe('x16.first@example.com', '2027-02-12');
    t.clock.set(ct('2027-02-15', '09:00:00'));
    await join('x16.first@example.com', { firstTouch: { source: 'google', medium: 'cpc' } });
    expect(await tags('x16.first@example.com')).toEqual(CLEAN);

    // Signed up before the tags (or not from a tagged link), rejoins from an ad: kept as a set.
    await join('x16.late@example.com');
    await join('x16.late@example.com', { firstTouch: TAGS });
    expect(await tags('x16.late@example.com')).toEqual(NONE);
    await unsubscribe('x16.late@example.com', '2027-02-16');
    t.clock.set(ct('2027-02-20', '09:00:00'));
    await join('x16.late@example.com', { firstTouch: TAGS });
    expect(await tags('x16.late@example.com')).toEqual(CLEAN);

    // Some tags on record: a rejoin never adds others to them (a set, never mixed from two
    // visits; review of X1.6, L4).
    await join('x16.partial@example.com', { firstTouch: { source: 'instagram' } });
    await unsubscribe('x16.partial@example.com', '2027-02-21');
    t.clock.set(ct('2027-02-25', '09:00:00'));
    await join('x16.partial@example.com', { firstTouch: { source: 'google', medium: 'cpc' } });
    expect(await tags('x16.partial@example.com')).toEqual({
      ...NONE,
      firstTouchSource: 'instagram',
    });
  });

  it('the sign-up cleans the tags itself too, and the log has only a count of dropped tags', async () => {
    await app();
    // A caller passing raw tags (not through the route) can't make the sign-up fail.
    await joinWaitlist(
      { db: t.db, clock: t.clock, config: t.config },
      {
        email: 'x16.direct@example.com',
        sourcePage: '/join',
        ip: '203.0.113.9',
        userAgent: null,
        details: { firstTouch: { source: ' Facebook ', medium: 'Paid | Social' } },
      },
    );
    expect(await tags('x16.direct@example.com')).toEqual({ ...NONE, firstTouchSource: 'facebook' });

    // The logger writes info lines with console.log (src/lib/log.ts).
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await join('x16.logged@example.com', {
        firstTouch: {
          source: 'facebook',
          campaign: 'Prelaunch | Feb 2027 – Broad',
          content: 'Été',
        },
      });
      const line = log.mock.calls
        .map((call) => String(call[0]))
        .find((l) => l.includes('ad source tags dropped'));
      expect(line).toBeDefined();
      expect(line).toContain('"dropped":2');
      expect(line).not.toMatch(/prelaunch|été|x16\.logged/i);
    } finally {
      log.mockRestore();
    }
    expect(await tags('x16.logged@example.com')).toEqual({ ...NONE, firstTouchSource: 'facebook' });
  });

  it('the database refuses an uncleaned tag (the same rule as the server)', async () => {
    await app();
    const row = (firstTouchSource: string) => ({
      emailHmac: `hmac-${firstTouchSource}`,
      emailEnc: 'not-used',
      firstSubscribedAt: t.clock.now(),
      status: 'subscribed' as const,
      firstTouchSource,
    });
    await expect(t.db.insert(waitlistSubscribers).values(row('Facebook'))).rejects.toThrow();
    await expect(t.db.insert(waitlistSubscribers).values(row('-paid'))).rejects.toThrow();
    await expect(t.db.insert(waitlistSubscribers).values(row('facebook'))).resolves.toBeDefined();
  });

  it('the privacy copy shows the tags (null without); deleting removes them (REQ-SEC-6)', async () => {
    await app();
    await join('x16.privacy@example.com', {
      firstTouch: { source: 'instagram', campaign: 'prelaunch_2027' },
    });
    await join('x16.notags@example.com');
    const deps = {
      db: t.db,
      clock: t.clock,
      fieldKeys: t.config.FIELD_ENCRYPTION_KEYS,
      lookupKey: t.config.LOOKUP_HMAC_KEY,
    };
    const copy = async (email: string) =>
      (
        JSON.parse((await exportWaitlistData(deps, 'test-admin', email)).json) as {
          waitlist: { adSourceTags: unknown };
        }
      ).waitlist.adSourceTags;
    expect(await copy('x16.privacy@example.com')).toEqual({
      source: 'instagram',
      medium: null,
      campaign: 'prelaunch_2027',
      content: null,
    });
    expect(await copy('x16.notags@example.com')).toBeNull();
    await eraseWaitlistPerson(deps, 'test-admin', 'x16.privacy@example.com');
    expect(await waitlistRecord(t, 'x16.privacy@example.com')).toBeNull();
  });
});

describe('imports never create Early Bird (D23)', () => {
  it('records the unsubscribes in an export for people on our waitlist only', async () => {
    await app();
    await join('gus@example.com');
    await join('hal@example.com');
    t.clock.set(ct('2027-03-06', '09:00:00'));
    const csv = [
      'Email Address,Status,UNSUB_TIME',
      'gus@example.com,unsubscribed,2027-03-05 10:00:00',
      'stranger@example.com,subscribed,',
      'other@example.com,unsubscribed,',
      // A date after today (a typo): skipped and counted, never the newest event (L2).
      'hal@example.com,unsubscribed,2027-04-01 10:00:00',
    ].join('\n');
    const result = await importUnsubscribes(t, csv, 'admin:test');
    expect(result).toEqual({
      rows: 4,
      skipped: 0,
      undated: 1,
      future: 1,
      recorded: 1,
      unknown: 0,
      unchanged: 0,
    });
    // People not on our waitlist are never added by an import.
    expect(await t.db.select().from(waitlistSubscribers)).toHaveLength(2);
    const hal = await waitlistRecord(t, 'hal@example.com');
    expect(hal!.events.map((e) => e.type)).not.toContain('unsubscribe');
    const record = await waitlistRecord(t, 'gus@example.com');
    expect(record!.events.at(-1)).toMatchObject({
      type: 'unsubscribe',
      source: 'csv_import',
      occurredAt: ct('2027-03-05', '10:00:00'), // no zone in the file = Central Time
    });
    // The same file twice records nothing new.
    expect(await importUnsubscribes(t, csv, 'admin:test')).toMatchObject({
      recorded: 0,
      unchanged: 1,
    });
  });

  it('an unsubscribe without a date is only counted, never stamped "now"', async () => {
    await app();
    await join('ivy@example.com');
    t.clock.set(ct('2027-06-29', '09:00:00'));
    const result = await importUnsubscribes(
      t,
      'Email,Status\nivy@example.com,unsubscribed\n',
      'admin:test',
    );
    expect(result).toMatchObject({ undated: 1, recorded: 0 });
    const record = await waitlistRecord(t, 'ivy@example.com');
    expect(record!.subscriber.status).toBe('subscribed');
    expect(record!.events).toHaveLength(1);
  });

  it('an older event arriving late is kept in the history but never flips the status', async () => {
    await app();
    await join('hal@example.com');
    await recordEmailToolEvents(
      t,
      [{ email: 'hal@example.com', type: 'unsubscribe', occurredAt: ct('2027-03-10') }],
      'emailtool_webhook',
    );
    t.clock.set(ct('2027-03-12', '09:00:00'));
    await join('hal@example.com'); // resubscribe on the website
    // An export made earlier, uploaded later, with an unsubscribe from March 1.
    const csv = 'Email,UNSUB_TIME\nhal@example.com,2027-03-01 08:00:00\n';
    expect(await importUnsubscribes(t, csv, 'admin:test')).toMatchObject({ recorded: 1 });
    const record = await waitlistRecord(t, 'hal@example.com');
    expect(record!.subscriber.status).toBe('subscribed');
    expect(record!.events.map((e) => e.type).sort()).toEqual([
      'resubscribe',
      'subscribe',
      'unsubscribe',
      'unsubscribe',
    ]);
  });
});

describe('Early Bird end to end (REQ-ENT-4, D24, D39, T41)', () => {
  function checkoutBody(email: string) {
    return {
      tier: 'patron',
      period: 'monthly',
      member: {
        email,
        firstName: 'Avery',
        lastName: 'Lane',
        dob: '1985-06-15',
        phone: '(512) 555-0142',
        addressLine1: '1 Test St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
      },
      consents: { version: 'v1', termsRulesRefund: true, ageResidency: true, recurringAuth: true },
      payment: {
        opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: `nonce-${++seq}` },
      },
    };
  }

  it('website sign-up in February + April membership + verified email = VIP; missing from the July 1 list = lost', async () => {
    await app(ct('2027-02-10', '09:00:00'));
    await join('vip@example.com');
    t.clock.set(ct('2027-04-10', '12:00:00'));
    const res = await postJson(t.app, '/v1/checkout', checkoutBody('vip@example.com'), {
      'Idempotency-Key': `test-idem-key-${++seq}-0000`, // 16–64 characters
      'x-real-ip': '198.51.100.9',
    });
    expect(res.status).toBe(201);
    const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
    const [member] = await t.db.select().from(members);

    // Not verified yet: VIP pending, no doubled entries (D24).
    let run = await latestRun(t.db, q2!.id, member!.id);
    expect(run?.run).toMatchObject({ vipState: 'pending', total: 25 });

    // The member sets the password from the emailed link (proves the email, D40).
    await t.db
      .update(members)
      .set({ emailVerifiedAt: t.clock.now() })
      .where(eq(members.id, member!.id));
    await processEntryJobs(ledger(), {});
    run = await latestRun(t.db, q2!.id, member!.id);
    expect(run?.run).toMatchObject({ vipState: 'pending', total: 50 });

    // Too early: the list is uploaded after the end (June 30).
    t.clock.set(ct('2027-06-30', '12:00:00'));
    const csv = [
      'Email Address,UNSUB_TIME',
      'someone.else@example.com,',
      'vip@example.com,2027-06-20 10:00:00', // left the list before the end
      'gone@example.com,', // never mind: not ours
    ].join('\n');
    const early = await previewSubscriberList(t, q2!.id, csv);
    await expect(
      storeSubscriberList(t, {
        sweepstakesId: q2!.id,
        csvText: csv,
        uploadedBy: 'admin:test',
        previewSha256: early.sha256,
      }),
    ).rejects.toThrow(/Too early/);

    // July 1: the member left the list on June 20. The preview says so before anything is stored.
    t.clock.set(ct('2027-07-01', '12:00:00'));
    const preview = await previewSubscriberList(t, q2!.id, csv);
    expect(preview).toMatchObject({
      rows: 3,
      onList: 2,
      unsubscribedBeforeEnd: 1,
      unsubscribedWithoutDate: 0,
      otherStatus: 0,
      pendingToolAdds: 1, // the website sign-up never reached the tool (E4)
    });
    expect(preview.vipMissing).toEqual([{ memberId: member!.id, email: 'v***@example.com' }]);

    // Only the file the admin previewed can be stored.
    await expect(
      storeSubscriberList(t, {
        sweepstakesId: q2!.id,
        csvText: `${csv}\nadded@example.com,`,
        uploadedBy: 'admin:test',
        previewSha256: preview.sha256,
      }),
    ).rejects.toThrow(/not the file that was previewed/);
    const stored = await storeSubscriberList(t, {
      sweepstakesId: q2!.id,
      csvText: csv,
      uploadedBy: 'admin:test',
      previewSha256: preview.sha256,
    });
    expect(stored).toMatchObject({ stored: 3 });
    const [upload] = await t.db.select().from(subscriberListUploads);
    const rows = await t.db.select().from(subscriberListEmails);
    expect(upload).toMatchObject({ rowCount: 3 });
    expect(rows[0]!.emailHmac).toMatch(/^[0-9a-f]{64}$/); // never the address
    t.clock.set(ct('2027-07-08', '01:00:00'));
    await processEntryJobs(ledger(), {});
    run = await latestRun(t.db, q2!.id, member!.id);
    expect(run?.run).toMatchObject({
      vipState: 'lost',
      vipLostReason: 'not_on_list',
      status: 'final',
    });

    // Once the NSC file is made, the list can't be changed.
    await t.db
      .insert(exports)
      .values({ sweepstakesId: q2!.id, createdBy: 'admin:test', rowCount: 1, sha256: 'x' });
    await expect(
      storeSubscriberList(t, {
        sweepstakesId: q2!.id,
        csvText: csv,
        uploadedBy: 'admin:test',
        previewSha256: preview.sha256,
      }),
    ).rejects.toThrow(/already made/);
  });

  it('a sign-up before the window does not qualify, even with a second sign-up in it (C12, A7)', async () => {
    await app(ct('2026-11-01', '09:00:00'));
    await join('early@example.com');
    t.clock.set(ct('2027-02-15', '09:00:00'));
    await join('early@example.com');
    const events = await t.db.select().from(waitlistEvents);
    expect(events).toHaveLength(1);
    expect(events[0]!.occurredAt).toEqual(ct('2026-11-01', '09:00:00'));

    // The engine agrees: an April member with a verified email gets no VIP.
    t.clock.set(ct('2027-04-10', '12:00:00'));
    const res = await postJson(t.app, '/v1/checkout', checkoutBody('early@example.com'), {
      'Idempotency-Key': `test-idem-key-${++seq}-0000`,
      'x-real-ip': '198.51.100.10',
    });
    expect(res.status).toBe(201);
    const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
    const [member] = await t.db.select().from(members);
    await t.db
      .update(members)
      .set({ emailVerifiedAt: t.clock.now() })
      .where(eq(members.id, member!.id));
    await processEntryJobs(ledger(), {});
    const run = await latestRun(t.db, q2!.id, member!.id);
    expect(run?.run).toMatchObject({ vipState: 'none', total: 25 });
  });
});
