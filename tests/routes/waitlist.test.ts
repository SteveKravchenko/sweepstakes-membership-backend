/**
 * Waitlist and Early Bird capture (M2.6, REQ-WL-1…7, D23, D24, D39, T41). Synthetic emails only.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import { latestRun, processEntryJobs } from '../../src/domain/entries/ledger';
import {
  importUnsubscribes,
  previewSubscriberList,
  recordEmailToolEvents,
  storeSubscriberList,
  waitlistRecord,
} from '../../src/domain/waitlist';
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
