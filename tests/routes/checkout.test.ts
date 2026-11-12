import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { billToName } from '../../src/domain/checkout/input';
import { LEASE_MS, LOOKUP_DELAY_MS } from '../../src/domain/checkout/service';
import { GatewayUnknownOutcomeError } from '../../src/integrations/authorizenet/client';
import { hit, RATE_LIMITS, rateLimitKey } from '../../src/domain/security/rate-limit';
import { ctToInstant } from '../../src/lib/time';
import { createTestApp, postJson, type TestApp } from '../helpers/app';

// Synthetic data only. 555-01XX numbers are reserved for fiction.
const BASE_TIME = ctToInstant('2027-04-10', '12:00:00').toISOString();
let t: TestApp;
let seq = 0;

beforeAll(async () => {
  t = await createTestApp({ now: BASE_TIME });
});

afterAll(async () => {
  await t.pg.close();
});

beforeEach(() => {
  t.clock.set(BASE_TIME);
  t.gateway.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const next = () => String(++seq).padStart(6, '0');
const newKey = () => `test-idem-key-${next()}-${Math.random().toString(36).slice(2, 10)}`;
const newIp = () => `198.51.100.${(seq % 250) + 1}`;

interface BodyOptions {
  tier?: string;
  period?: string;
  email?: string;
  state?: string;
  dob?: string;
  nonce?: string;
}

function checkoutBody(o: BodyOptions = {}) {
  return {
    tier: o.tier ?? 'patron',
    period: o.period ?? 'monthly',
    member: {
      email: o.email ?? `buyer.${next()}@example.com`,
      firstName: 'Avery',
      lastName: 'Lane',
      dob: o.dob ?? '1985-06-15',
      phone: '(512) 555-0142',
      addressLine1: '1 Test St',
      city: 'Austin',
      state: o.state ?? 'TX',
      zip: '78701',
    },
    consents: { version: 'v1', termsRulesRefund: true, ageResidency: true, recurringAuth: true },
    payment: {
      opaqueData: {
        dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
        dataValue: o.nonce ?? `test-nonce-${next()}`,
      },
    },
  };
}

type Body = ReturnType<typeof checkoutBody>;

const checkout = (body: Body, key: string, ip = newIp()) =>
  postJson(t.app, '/v1/checkout', body, { 'Idempotency-Key': key, 'x-real-ip': ip });

/** A checkout made while logged in (the session cookie of an earlier response). */
const checkoutAs = (body: Body, key: string, cookie: string) =>
  postJson(t.app, '/v1/checkout', body, {
    'Idempotency-Key': key,
    'x-real-ip': newIp(),
    Cookie: `__Host-vfg_session=${cookie}`,
  });

const sessionCookie = (res: Response) =>
  /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await t.pg.query<T>(sql, params)).rows;
}

async function membershipsFor(email: string) {
  return rows<{ status: string; anet_subscription_id: string | null; id: string }>(
    `select ms.status, ms.anet_subscription_id, ms.id from app.memberships ms
     join app.members m on m.id = ms.member_id where m.email_normalized = $1`,
    [email],
  );
}

/** The customer profile renewals will charge (D46). */
async function storedProfile(email: string) {
  const [row] = await rows<{ customer: string | null; payment: string | null }>(
    `select anet_customer_profile_id as customer, anet_payment_profile_id as payment
     from app.members where email_normalized = $1`,
    [email.toLowerCase()],
  );
  return row;
}

const lostCharge =
  (transId: string) =>
  // The charge went through, but the answer never reached us.
  (input: { invoiceNumber: string }) => {
    t.gateway.ledger.push({
      invoiceNumber: input.invoiceNumber,
      transId,
      status: 'capturedPendingSettlement',
      profile: { customerProfileId: `CP-${transId}`, paymentProfileId: `PP-${transId}` },
    });
    throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
  };

describe('checkout for all 6 plans (M1: REQ-CHK-4)', () => {
  it.each([
    ['explorer', 'monthly', 1000, 1, '2027-05-10'],
    ['explorer', 'annual', 10000, 12, '2028-04-10'],
    ['patron', 'monthly', 2500, 1, '2027-05-10'],
    ['patron', 'annual', 25000, 12, '2028-04-10'],
    ['ambassador', 'monthly', 5000, 1, '2027-05-10'],
    ['ambassador', 'annual', 50000, 12, '2028-04-10'],
  ])(
    '%s %s: charges %i cents now; our scheduler renews every %i month(s) from %s (D46)',
    async (tier, period, cents, _months, nextDate) => {
      const body = checkoutBody({ tier, period });
      const res = await checkout(body, newKey());

      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        status: 'active',
        membership: {
          tier,
          tierName: tier[0]!.toUpperCase() + tier.slice(1),
          billingPeriod: period,
          priceCents: cents,
          currentPeriodEndAt: ctToInstant(nextDate).toISOString(),
          nextBillingDate: nextDate,
        },
        emailVerified: false,
      });
      expect(res.headers.get('set-cookie')).toMatch(/^__Host-vfg_session=/);

      // The first period is charged now, with the nonce only.
      expect(t.gateway.charges).toHaveLength(1);
      const charge = t.gateway.charges[0]!;
      expect(charge.amountCents).toBe(cents);
      expect(charge.invoiceNumber).toMatch(/^VFG[0-9A-F]{16}$/);
      expect(charge.refId).toBe(charge.invoiceNumber);
      expect(charge.customerId).toBe(charge.invoiceNumber);
      expect(charge.opaqueData.dataValue).toBe(body.payment.opaqueData.dataValue);
      expect(charge.billTo).toMatchObject({
        state: 'TX',
        zip: '78701',
        phoneNumber: '(512) 555-0142',
      });

      // No ARB (D46): the profile is stored and our scheduler charges it from the next date.
      expect(t.gateway.profileCharges).toHaveLength(0);
      const [membership] = await membershipsFor(body.member.email.toLowerCase());

      // M2.2: the purchase leaves a provisional entry run right away (and its job is done).
      const [run] = await rows<{ status: string; jobs_open: number }>(
        `select r.status,
                (select count(*)::int from app.outbox o
                 where o.dedupe_key = 'entries:' || r.member_id and o.done_at is null) as jobs_open
         from app.entry_runs r join app.memberships ms on ms.member_id = r.member_id
         where ms.id = $1`,
        [membership!.id],
      );
      expect(run).toEqual({ status: 'provisional', jobs_open: 0 });
      expect(membership?.status).toBe('active');
      expect(membership?.anet_subscription_id).toBeNull();
      const [billing] = await rows(
        `select ms.billing_owner, ms.billing_anchor_date::text as anchor, ms.billing_cycles_paid,
                ms.next_billing_date::text as next, m.anet_customer_profile_id like 'CP%' as has_profile
         from app.memberships ms join app.members m on m.id = ms.member_id where ms.id = $1`,
        [membership!.id],
      );
      expect(billing).toEqual({
        billing_owner: 'backend',
        anchor: '2027-04-10',
        billing_cycles_paid: 1,
        next: nextDate,
        has_profile: true,
      });
      const outbox = await rows(`select 1 from app.outbox where type = 'arb.create'`);
      expect(outbox).toHaveLength(0);
      const payments = await rows(
        `select kind, status, amount_cents, tier_code, billing_period, approved_at is not null as approved
         from app.payments where membership_id = $1`,
        [membership!.id],
      );
      expect(payments).toEqual([
        {
          kind: 'initial',
          status: 'captured',
          amount_cents: cents,
          tier_code: tier,
          billing_period: period,
          approved: true,
        },
      ]);
    },
  );

  it('logs the new member in (GET /me works with the cookie)', async () => {
    const body = checkoutBody();
    const res = await checkout(body, newKey());
    const cookie = /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;

    const me = await t.app.request('/v1/me', {
      headers: { Cookie: `__Host-vfg_session=${cookie}` },
    });
    expect(await me.json()).toMatchObject({
      member: { email: body.member.email, emailVerified: false },
      membership: { tierCode: 'patron', status: 'active' },
    });
  });

  it('D40: emails one 7-day "set your password" link, not again on a repeated request', async () => {
    const body = checkoutBody();
    const key = newKey();
    const linksFor = () => t.mailer.passwordLinks.filter((m) => m.to === body.member.email);

    expect((await checkout(body, key)).status).toBe(201);
    expect(linksFor()).toHaveLength(1);
    expect(linksFor()[0]).toMatchObject({ kind: 'set', expiresIn: '7 days', firstName: 'Avery' });

    expect((await checkout(body, key)).status).toBe(201);
    expect(linksFor()).toHaveLength(1);
  });
});

describe('records and privacy (REQ-ELIG-3, REQ-SEC-1/5, REQ-CHK-2)', () => {
  it('stores the exact consent texts, with the plan renewal line', async () => {
    const body = checkoutBody({ tier: 'patron', period: 'monthly' });
    await checkout(body, newKey());

    const consents = await rows<{ kind: string; text: string; text_version: string }>(
      `select c.kind, c.text, c.text_version from app.consents c
       join app.members m on m.id = c.member_id where m.email_normalized = $1 order by c.kind`,
      [body.member.email.toLowerCase()],
    );
    expect(consents).toEqual([
      {
        kind: 'age_residency',
        text: 'I confirm I am 21 or older and not a resident of New York or Florida',
        text_version: 'v1',
      },
      {
        kind: 'recurring_auth',
        text:
          'I authorize Voyage for Good LLC to charge my card on a recurring basis until I cancel. ' +
          'Your membership renews automatically each month at $25.00 until cancelled.',
        text_version: 'v1',
      },
      {
        kind: 'terms_rules_refund',
        text: 'I agree to the Terms & Conditions, Official Rules, and Cancellation & Refund Policy',
        text_version: 'v1',
      },
    ]);
  });

  it('version v2 ("Terms of Service", 2026-11-08) is stored word for word; v1 stays accepted', async () => {
    const base = checkoutBody();
    const body = { ...base, consents: { ...base.consents, version: 'v2' } };
    expect((await checkout(body, newKey())).status).toBe(201);
    const consents = await rows<{ kind: string; text: string; text_version: string }>(
      `select c.kind, c.text, c.text_version from app.consents c
       join app.members m on m.id = c.member_id where m.email_normalized = $1 order by c.kind`,
      [body.member.email.toLowerCase()],
    );
    expect(consents.map((c) => c.text_version)).toEqual(['v2', 'v2', 'v2']);
    expect(consents.find((c) => c.kind === 'terms_rules_refund')!.text).toBe(
      'I agree to the Terms of Service, Official Rules, and Cancellation & Refund Policy',
    );
    const other = checkoutBody();
    const unknown = { ...other, consents: { ...other.consents, version: 'v9' } };
    expect((await checkout(unknown, newKey())).status).toBe(400);
  });

  it('encrypts DOB, phone and IP; never stores the nonce; clears the attempt payload', async () => {
    const body = checkoutBody({ nonce: 'test-nonce-must-not-be-stored' });
    await checkout(body, newKey(), '203.0.113.77');

    const [member] = await rows<Record<string, string>>(
      `select row_to_json(m)::text as json from app.members m where email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    expect(member!.json).not.toContain('1985-06-15');
    expect(member!.json).not.toContain('5550142');
    expect(member!.json).toContain('"card_last4":"1111"');

    const everything = await rows<{ json: string }>(
      `select string_agg(j, ' ') as json from (
         select row_to_json(a)::text as j from app.checkout_attempts a
         union all select row_to_json(c)::text from app.consents c
         union all select row_to_json(p)::text from app.payments p
         union all select row_to_json(o)::text from app.outbox o) x`,
    );
    expect(everything[0]!.json).not.toContain('test-nonce-must-not-be-stored');
    expect(everything[0]!.json).not.toContain('203.0.113.77');

    const attempts = await rows<{ payload_enc: string | null; state: string }>(
      `select payload_enc, state from app.checkout_attempts where email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    expect(attempts).toEqual([{ payload_enc: null, state: 'completed' }]);
  });

  it('queues the welcome and receipt emails (sent in M3)', async () => {
    const body = checkoutBody();
    await checkout(body, newKey());
    const [membership] = await membershipsFor(body.member.email.toLowerCase());
    const queued = await rows<{ type: string }>(
      `select type from app.outbox where payload->>'membershipId' = $1 or payload->>'paymentId' in
         (select id::text from app.payments where membership_id = $1::uuid) order by type`,
      [membership!.id],
    );
    expect(queued.map((q) => q.type)).toEqual(['email.receipt', 'email.welcome']);
  });

  it('writes no PII to the logs', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
    }
    t.gateway.onCharge = lostCharge('6019000001');
    const body = checkoutBody({ nonce: 'test-nonce-log-check' });
    const key = newKey();
    await checkout(body, key);
    t.clock.advance(LOOKUP_DELAY_MS + 1000);
    await checkout(body, key);

    const output = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(output).not.toContain(body.member.email);
    expect(output).not.toMatch(/5550142|1985-06-15|test-nonce-log-check|1 Test St/);
  });
});

describe('never charge twice (REQ-CHK-5, T26)', () => {
  it('T26: the same request twice → one charge, one membership, same answer', async () => {
    const body = checkoutBody();
    const key = newKey();
    const first = await checkout(body, key);
    const second = await checkout(body, key);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.json());
    expect(t.gateway.charges).toHaveLength(1);
    expect(t.gateway.profileCharges).toHaveLength(0);
    expect(await membershipsFor(body.member.email.toLowerCase())).toHaveLength(1);
  });

  it('T26: a double-click (two requests at once) → one charge', async () => {
    const body = checkoutBody();
    const key = newKey();
    const results = await Promise.all([checkout(body, key), checkout(body, key)]);

    expect(t.gateway.charges).toHaveLength(1);
    for (const res of results) expect([201, 409]).toContain(res.status);
    expect(results.some((r) => r.status === 201)).toBe(true);
  });

  it('T26: a retry with a fresh nonce is still the same purchase', async () => {
    const body = checkoutBody();
    const key = newKey();
    await checkout(body, key);
    const retry = await checkout(
      {
        ...body,
        payment: { opaqueData: { ...body.payment.opaqueData, dataValue: 'test-nonce-new' } },
      },
      key,
    );

    expect(retry.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('rejects the same key with a different purchase', async () => {
    const key = newKey();
    await checkout(checkoutBody({ tier: 'patron' }), key);
    const res = await checkout(checkoutBody({ tier: 'ambassador' }), key);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      error: { code: 'VALIDATION', field: 'Idempotency-Key' },
    });
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('refuses a second membership for the same email (REQ-ELIG-4)', async () => {
    const body = checkoutBody();
    await checkout(body, newKey());
    const again = await checkout({ ...body, tier: 'ambassador' }, newKey());

    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_MEMBER' } });
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('lets a returning member (ended membership) join again on the same account, logged in', async () => {
    const body = checkoutBody();
    const cookie = sessionCookie(await checkout(body, newKey()));
    await t.pg.query(
      `update app.memberships set status = 'canceled', ended_at = now(), end_known_at = now(), end_reason = 'renewal_off' where member_id =
         (select id from app.members where email_normalized = $1)`,
      [body.member.email.toLowerCase()],
    );

    const res = await checkoutAs({ ...body, tier: 'explorer' }, newKey(), cookie);
    expect(res.status).toBe(201);
    // Already logged in: no new session is handed out.
    expect(res.headers.get('set-cookie')).toBeNull();
    const members = await rows(`select id from app.members where email_normalized = $1`, [
      body.member.email.toLowerCase(),
    ]);
    expect(members).toHaveLength(1);
    expect(
      (await membershipsFor(body.member.email.toLowerCase())).map((m) => m.status).sort(),
    ).toEqual(['active', 'canceled']);
  });

  it('D40 review: a returning email that is not logged in as that account is refused before any charge', async () => {
    const body = checkoutBody();
    const owner = sessionCookie(await checkout(body, newKey()));
    const stranger = sessionCookie(await checkout(checkoutBody(), newKey()));
    await t.pg.query(
      `update app.memberships set status = 'canceled', ended_at = now(), end_known_at = now(), end_reason = 'renewal_off' where member_id =
         (select id from app.members where email_normalized = $1)`,
      [body.member.email.toLowerCase()],
    );
    const charges = t.gateway.charges.length;

    for (const res of [
      await checkout({ ...body, member: { ...body.member, firstName: 'Mallory' } }, newKey()),
      await checkoutAs(body, newKey(), stranger),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'LOGIN_REQUIRED' } });
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    expect(t.gateway.charges).toHaveLength(charges);
    const [member] = await rows<{ first_name: string }>(
      `select first_name from app.members where email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    expect(member!.first_name).toBe('Avery');
    expect((await checkoutAs(body, newKey(), owner)).status).toBe(201);
  });

  it('D40 review: a brand-new account gets a short (1-day) session until the email is proven', async () => {
    const res = await checkout(checkoutBody(), newKey());
    const expires = /Expires=([^;]+)/i.exec(res.headers.get('set-cookie') ?? '')![1]!;
    expect(Date.parse(expires) - Date.parse(BASE_TIME)).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });
});

describe('unknown charge outcome: look it up, never charge blindly (08 §13)', () => {
  it('answers PAYMENT_UNCONFIRMED, waits, then finds the charge without charging again', async () => {
    t.gateway.onCharge = lostCharge('6019000002');
    const body = checkoutBody();
    const key = newKey();

    const first = await checkout(body, key);
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ error: { code: 'PAYMENT_UNCONFIRMED' } });
    expect(await membershipsFor(body.member.email.toLowerCase())).toHaveLength(0);

    // Retries before the lookup delay don't look anything up yet (R3, R9).
    for (const wait of [0, 3 * 60_000]) {
      t.clock.set(new Date(new Date(BASE_TIME).getTime() + wait));
      const tooSoon = await checkout(body, key);
      expect(tooSoon.status).toBe(503);
      expect(await tooSoon.json()).toMatchObject({ error: { code: 'PAYMENT_UNCONFIRMED' } });
    }
    expect(t.gateway.lookups).toHaveLength(0);

    t.clock.set(new Date(new Date(BASE_TIME).getTime() + LOOKUP_DELAY_MS + 1000));
    const later = await checkout(body, key);

    expect(later.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(1);
    expect(t.gateway.lookups).toHaveLength(1);
    // The adopted charge's profile is the one renewals will charge (D46).
    expect(await storedProfile(body.member.email)).toEqual({
      customer: 'CP-6019000002',
      payment: 'PP-6019000002',
    });
    const [p] = await rows<{ anet_transaction_id: string }>(
      `select p.anet_transaction_id from app.payments p join app.memberships ms on ms.id = p.membership_id
       join app.members m on m.id = ms.member_id where m.email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    expect(p!.anet_transaction_id).toBe('6019000002');
  });

  it('charges again (same invoice number) only after the lookup finds nothing', async () => {
    let calls = 0;
    t.gateway.onCharge = () => {
      calls += 1;
      if (calls === 1) throw new GatewayUnknownOutcomeError('createTransaction', 'network error');
      return t.gateway.approve();
    };
    const body = checkoutBody();
    const key = newKey();
    expect((await checkout(body, key)).status).toBe(503);

    t.clock.advance(LOOKUP_DELAY_MS + 1000);
    const retry = await checkout(
      {
        ...body,
        payment: { opaqueData: { ...body.payment.opaqueData, dataValue: 'test-nonce-retry' } },
      },
      key,
    );

    expect(retry.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(2);
    expect(t.gateway.charges[1]!.invoiceNumber).toBe(t.gateway.charges[0]!.invoiceNumber);
    expect(t.gateway.charges[1]!.opaqueData.dataValue).toBe('test-nonce-retry');
  });

  it('a NEW checkout for the same email first settles the lost charge (no double charge)', async () => {
    t.gateway.onCharge = lostCharge('6019000003');
    const body = checkoutBody();
    expect((await checkout(body, newKey())).status).toBe(503);

    // The member gives up, comes back later and starts over with a new form.
    t.clock.advance(LOOKUP_DELAY_MS + 60_000);
    t.gateway.onCharge = () => t.gateway.approve();
    const again = await checkout(body, newKey());

    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_MEMBER' } });
    expect(t.gateway.charges).toHaveLength(1);
    expect(await membershipsFor(body.member.email.toLowerCase())).toMatchObject([
      { status: 'active' },
    ]);
  });

  it('a NEW checkout proceeds when the lost charge never happened', async () => {
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    expect((await checkout(body, newKey())).status).toBe(503);

    t.clock.advance(LOOKUP_DELAY_MS + 60_000);
    t.gateway.onCharge = () => t.gateway.approve();
    const again = await checkout(body, newKey());

    expect(again.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(2);
    const states = await rows<{ state: string }>(
      `select state from app.checkout_attempts where email_normalized = $1 order by created_at`,
      [body.member.email.toLowerCase()],
    );
    expect(states.map((s) => s.state)).toEqual(['failed', 'completed']);
  });

  it('a NEW checkout during the first one is told to wait', async () => {
    t.gateway.onCharge = lostCharge('6019000004');
    const body = checkoutBody();
    await checkout(body, newKey());
    const meanwhile = await checkout(body, newKey());

    expect(meanwhile.status).toBe(503);
    expect(await meanwhile.json()).toMatchObject({ error: { code: 'PAYMENT_UNCONFIRMED' } });
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('treats a duplicate-transaction answer (reason 11) we cannot match as unknown', async () => {
    t.gateway.onCharge = () => ({ kind: 'unknown', transId: '6019000005', reason: 'duplicate' });
    const res = await checkout(checkoutBody(), newKey());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'PAYMENT_UNCONFIRMED' } });
  });

  it('R7: reason 11 pointing at OUR earlier charge adopts it instead of failing', async () => {
    t.gateway.onCharge = (input) => {
      t.gateway.ledger.push({
        invoiceNumber: input.invoiceNumber,
        transId: '6019000015',
        status: 'capturedPendingSettlement',
        profile: { customerProfileId: 'CP-15', paymentProfileId: 'PP-15' },
      });
      return { kind: 'unknown', transId: '6019000015', reason: 'duplicate' };
    };
    const body = checkoutBody();
    const res = await checkout(body, newKey());

    expect(res.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(1);
    expect((await storedProfile(body.member.email))?.customer).toBe('CP-15');
  });

  it('R7: reason 11 pointing at someone else’s transaction is not adopted', async () => {
    t.gateway.ledger.push({
      invoiceNumber: 'VFGSOMEONEELSE00000',
      transId: '6019000016',
      status: 'capturedPendingSettlement',
      profile: null,
    });
    t.gateway.onCharge = () => ({ kind: 'unknown', transId: '6019000016', reason: 'duplicate' });
    const res = await checkout(checkoutBody(), newKey());
    expect(res.status).toBe(503);
  });

  it('R1: a FAILED lookup is never "nothing found": no second charge, for this key or a new one', async () => {
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    t.gateway.onLookup = () => {
      throw new GatewayUnknownOutcomeError('getUnsettledTransactionList', 'lookup failed (E00011)');
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const body = checkoutBody();
    const key = newKey();
    expect((await checkout(body, key)).status).toBe(503);

    t.clock.advance(LOOKUP_DELAY_MS + 1000);
    t.gateway.onCharge = () => t.gateway.approve();
    const sameKey = await checkout(body, key);
    expect(sameKey.status).toBe(503);

    t.clock.advance(LEASE_MS + 1000);
    const newForm = await checkout(body, newKey());
    expect(newForm.status).toBe(503);
    expect(t.gateway.charges).toHaveLength(1);
    const states = await rows<{ state: string; payload_enc: string | null }>(
      `select state, payload_enc from app.checkout_attempts where email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    expect(states).toHaveLength(1);
    expect(states[0]!.state).toBe('charging');
    expect(states[0]!.payload_enc).not.toBeNull();
  });

  it.each(['couldNotVoid', 'returnedItem', 'chargeback', 'someFutureStatus'])(
    'R2: a transaction in an unrecognised state (%s) is never read as "not charged"',
    async (status) => {
      t.gateway.onCharge = (input) => {
        t.gateway.ledger.push({
          invoiceNumber: input.invoiceNumber,
          transId: '6019000017',
          status,
          profile: null,
        });
        throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const body = checkoutBody();
      const key = newKey();
      await checkout(body, key);

      t.clock.advance(LOOKUP_DELAY_MS + 1000);
      const res = await checkout(body, key);
      expect(res.status).toBe(503);
      expect(t.gateway.charges).toHaveLength(1);
    },
  );

  it('R2: a charge found mid-settlement (pendingSettlement) is adopted', async () => {
    t.gateway.onCharge = (input) => {
      t.gateway.ledger.push({
        invoiceNumber: input.invoiceNumber,
        transId: '6019000018',
        status: 'pendingSettlement',
        profile: { customerProfileId: 'CP-18', paymentProfileId: 'PP-18' },
      });
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    const key = newKey();
    await checkout(body, key);
    t.clock.advance(LOOKUP_DELAY_MS + 1000);

    expect((await checkout(body, key)).status).toBe(201);
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('R10: a lookup that ends an attempt keeps its encrypted details for reconciliation', async () => {
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    await checkout(body, newKey());
    t.clock.advance(LOOKUP_DELAY_MS + 60_000);
    t.gateway.onCharge = () => t.gateway.approve();
    await checkout(body, newKey());

    const attempts = await rows<{ state: string; has_payload: boolean }>(
      `select state, payload_enc is not null as has_payload from app.checkout_attempts
       where email_normalized = $1 order by created_at`,
      [body.member.email.toLowerCase()],
    );
    expect(attempts).toEqual([
      { state: 'failed', has_payload: true },
      { state: 'completed', has_payload: false },
    ]);
  });
});

describe('lease ownership (R4)', () => {
  const waitFor = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(condition()).toBe(true);
  };

  it('a request that loses its lease during the profile call cannot overwrite; one charge, one membership', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.gateway.onCharge = () => t.gateway.approve({ profile: null });
    t.gateway.onProfileRecovery = async () => {
      await gate;
      return { customerProfileId: 'CP-LATE', paymentProfileId: 'PP-LATE' };
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const body = checkoutBody();
    const key = newKey();

    // Request A charges and is stuck waiting on the profile answer.
    const a = checkout(body, key);
    await waitFor(() => t.gateway.profileRecoveries.length === 1);

    // A's lease runs out; request B (same key) takes over and finishes.
    t.clock.advance(LEASE_MS + 1000);
    const b = await checkout(body, key);
    expect(b.status).toBe(201);

    // A finally gets its answer, but no longer holds the lease.
    release();
    const aRes = await a;
    expect(aRes.status).toBe(409);
    expect(await aRes.json()).toMatchObject({ error: { code: 'CHECKOUT_IN_PROGRESS' } });

    expect(t.gateway.charges).toHaveLength(1);
    expect(await membershipsFor(body.member.email.toLowerCase())).toHaveLength(1);
  });
});

describe('replays and hashing (R11)', () => {
  it('replays a completed checkout for an hour, then asks the member to log in', async () => {
    const body = checkoutBody();
    const key = newKey();
    expect((await checkout(body, key)).status).toBe(201);

    t.clock.advance(30 * 60_000);
    expect((await checkout(body, key)).status).toBe(201);

    t.clock.advance(31 * 60_000);
    const late = await checkout(body, key);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: 'ALREADY_MEMBER' } });
    expect(late.headers.get('set-cookie')).toBeNull();
  });

  it('stores a keyed hash of the request, not a plain one', async () => {
    const body = checkoutBody();
    await checkout(body, newKey());
    const [row] = await rows<{ request_hash: string }>(
      `select request_hash from app.checkout_attempts where email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    const { createHash } = await import('node:crypto');
    const plain = createHash('sha256')
      .update(
        JSON.stringify({
          tier: body.tier,
          period: body.period,
          member: body.member,
          consents: body.consents,
        }),
      )
      .digest('hex');
    expect(row!.request_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.request_hash).not.toBe(plain);
  });
});

describe('a charge that cannot be recorded (R8)', () => {
  it('tells the member it is unconfirmed (not a generic error) and blocks new charges for the email', async () => {
    const body = checkoutBody();
    const email = body.member.email.toLowerCase();
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line));
    });
    // Between the charge and the record, another live membership appears for this email.
    t.gateway.onCharge = async () => {
      await t.pg.query(
        `with m as (
           insert into app.members (email, email_normalized, first_name, last_name, dob_enc, phone_enc, address_line1, city, state, zip)
           values ($1, $1, 'X', 'Y', 'enc', 'enc', '1 Test St', 'Austin', 'TX', '78701') returning id)
         insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at)
         select id, 'explorer', 'monthly', 'active', 1000, now() from m`,
        [email],
      );
      return t.gateway.approve();
    };

    const first = await checkout(body, newKey());
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ error: { code: 'PAYMENT_UNCONFIRMED' } });

    t.gateway.onCharge = () => t.gateway.approve();
    const again = await checkout(body, newKey());
    expect(again.status).toBe(409);
    expect(t.gateway.charges).toHaveLength(1);
    expect(errors.join('\n')).toMatch(/ALERT/);
  });
});

describe('declines and errors (REQ-CHK-7)', () => {
  it('a declined card: 402, nothing recorded, same key replays the decline, a new key can retry', async () => {
    t.gateway.onCharge = () => ({
      kind: 'declined',
      transId: '6019000006',
      reasonCode: '2',
      cardProblem: true,
    });
    const body = checkoutBody();
    const key = newKey();

    const res = await checkout(body, key);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: { code: 'CARD_DECLINED' } });
    expect(await membershipsFor(body.member.email.toLowerCase())).toHaveLength(0);
    expect(res.headers.get('set-cookie')).toBeNull();

    expect((await checkout(body, key)).status).toBe(402);
    expect(t.gateway.charges).toHaveLength(1);

    t.gateway.onCharge = () => t.gateway.approve();
    expect((await checkout(body, newKey())).status).toBe(201);
    expect(t.gateway.charges).toHaveLength(2);
  });

  it('a processing error is PAYMENT_PROVIDER_ERROR (502)', async () => {
    t.gateway.onCharge = () => ({
      kind: 'declined',
      transId: null,
      reasonCode: '19',
      cardProblem: false,
    });
    const res = await checkout(checkoutBody(), newKey());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'PAYMENT_PROVIDER_ERROR' } });
  });

  it('a rejected request (expired nonce E00114) is PAYMENT_PROVIDER_ERROR and ends the attempt', async () => {
    t.gateway.onCharge = () => ({ kind: 'error', code: 'E00114' });
    const body = checkoutBody();
    const res = await checkout(body, newKey());
    expect(res.status).toBe(502);
    const [attempt] = await rows<{ state: string; payload_enc: string | null }>(
      `select state, payload_enc from app.checkout_attempts where email_normalized = $1`,
      [body.member.email.toLowerCase()],
    );
    expect(attempt).toEqual({ state: 'failed', payload_enc: null });
  });
});

describe('eligibility is checked on the server before any charge (REQ-ELIG-1/2/5)', () => {
  it.each(['NY', 'FL', 'PR', 'AE'])('T24: rejects state %s', async (state) => {
    const res = await checkout(checkoutBody({ state }), newKey());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      error: { code: 'STATE_NOT_ELIGIBLE', field: 'state' },
    });
    expect(t.gateway.charges).toHaveLength(0);
  });

  it('MT-10: DC is allowed', async () => {
    expect((await checkout(checkoutBody({ state: 'DC' }), newKey())).status).toBe(201);
  });

  it('MT-11: someone whose 21st birthday is today (CT) may join', async () => {
    expect((await checkout(checkoutBody({ dob: '2006-04-10' }), newKey())).status).toBe(201);
  });

  it('T23: rejects someone who turns 21 tomorrow', async () => {
    const res = await checkout(checkoutBody({ dob: '2006-04-11' }), newKey());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: 'UNDER_21', field: 'dob' } });
    expect(t.gateway.charges).toHaveLength(0);
  });

  it('T25: rejects a checkout on Mar 31 23:59 CT (enrollment not open)', async () => {
    t.clock.set(ctToInstant('2027-03-31', '23:59:00'));
    const res = await checkout(checkoutBody(), newKey());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'ENROLLMENT_CLOSED' } });
    expect(t.gateway.charges).toHaveLength(0);
  });

  it('Q12/D93: after the drawing ends a membership can still be bought, only with the no-entries box; it earns 0 entries', async () => {
    t.clock.set(ctToInstant('2027-07-02', '12:00:00'));
    // Without the box: refused before any charge.
    const refused = await checkout(checkoutBody(), newKey());
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: { code: 'VALIDATION', field: 'consents.noEntriesNow' },
    });
    expect(t.gateway.charges).toHaveLength(0);

    const body = checkoutBody();
    const res = await checkout(
      { ...body, consents: { ...body.consents, noEntriesNow: true } } as Body,
      newKey(),
    );
    expect(res.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(1);
    const [membership] = await membershipsFor(body.member.email.toLowerCase());
    // The box is on record with its exact wording, next to the other three.
    const kinds = await rows<{ kind: string; text: string }>(
      `select c.kind, c.text from app.consents c join app.memberships ms on ms.member_id = c.member_id
       where ms.id = $1 order by c.kind`,
      [membership!.id],
    );
    expect(kinds.map((k) => k.kind)).toEqual([
      'age_residency',
      'no_entries_now',
      'recurring_auth',
      'terms_rules_refund',
    ]);
    expect(kinds[1]!.text).toMatch(/earns no entries in the drawing that has ended/);
    // The engine credits nothing for a purchase after the drawing (so no NSC row either).
    const runs = await rows<{ total: number }>(
      `select r.total from app.entry_runs r join app.memberships ms on ms.member_id = r.member_id
       where ms.id = $1`,
      [membership!.id],
    );
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.total === 0)).toBe(true);
  });

  it('D93: during paid enrollment the extra box is neither needed nor recorded', async () => {
    const body = checkoutBody();
    const res = await checkout(
      { ...body, consents: { ...body.consents, noEntriesNow: true } } as Body,
      newKey(),
    );
    expect(res.status).toBe(201);
    const [membership] = await membershipsFor(body.member.email.toLowerCase());
    const kinds = await rows<{ kind: string }>(
      `select c.kind from app.consents c join app.memberships ms on ms.member_id = c.member_id
       where ms.id = $1`,
      [membership!.id],
    );
    expect(kinds.map((k) => k.kind)).not.toContain('no_entries_now');
  });

  it('Q12: with "sales between drawings" turned off, a checkout after the drawing is refused', async () => {
    t.clock.set(ctToInstant('2027-07-02', '12:00:00'));
    await t.pg.query(
      `insert into app.content_config (key, value) values ('sales_after_close', '{"enabled": false}')`,
    );
    try {
      const res = await checkout(checkoutBody(), newKey());
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'ENROLLMENT_CLOSED' } });
      expect(t.gateway.charges).toHaveLength(0);
    } finally {
      await t.pg.query(`delete from app.content_config where key = 'sales_after_close'`);
    }
  });
});

describe('held for review (T33, REQ-CHK-10, D27)', () => {
  it('T33: membership pending_review, no renewal, no welcome email', async () => {
    t.gateway.onCharge = () => ({
      kind: 'held_for_review',
      transId: '6019000007',
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    const body = checkoutBody();
    const res = await checkout(body, newKey());

    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: 'pending_review' });
    expect(t.gateway.profileCharges).toHaveLength(0);
    const [membership] = await membershipsFor(body.member.email.toLowerCase());
    expect(membership).toMatchObject({ status: 'pending_review', anet_subscription_id: null });
    const payments = await rows<{ status: string }>(
      `select status from app.payments where membership_id = $1`,
      [membership!.id],
    );
    expect(payments).toEqual([{ status: 'held_for_review' }]);
    const emails = await rows(`select 1 from app.outbox where payload->>'membershipId' = $1`, [
      membership!.id,
    ]);
    expect(emails).toHaveLength(0);
    // No "set your password" email either until the payment is approved (D27, D40 review).
    expect(t.mailer.passwordLinks.filter((m) => m.to === body.member.email)).toHaveLength(0);
  });
});

describe('the stored profile renewals will charge (D46, REQ-CHK-6)', () => {
  it('charge OK but no profile → recovers it from the transaction (08 §2.6)', async () => {
    t.gateway.onCharge = () => t.gateway.approve({ profile: null });
    t.gateway.onProfileRecovery = () => ({
      customerProfileId: 'CP-REC',
      paymentProfileId: 'PP-REC',
    });
    const body = checkoutBody();
    const res = await checkout(body, newKey());

    expect(res.status).toBe(201);
    expect(t.gateway.profileRecoveries).toHaveLength(1);
    expect(await storedProfile(body.member.email)).toEqual({
      customer: 'CP-REC',
      payment: 'PP-REC',
    });
  });

  it('no profile at all → the membership is still active, and an ALERT says renewals need a card update', async () => {
    t.gateway.onCharge = () => t.gateway.approve({ profile: null });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const body = checkoutBody();
    expect((await checkout(body, newKey())).status).toBe(201);
    const [membership] = await membershipsFor(body.member.email.toLowerCase());
    expect(membership!.status).toBe('active');
    expect(await storedProfile(body.member.email)).toEqual({ customer: null, payment: null });
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([expect.stringContaining('no payment profile')]),
    );
  });

  it('never asks Authorize.Net for an ARB subscription', async () => {
    const body = checkoutBody();
    expect((await checkout(body, newKey())).status).toBe(201);
    expect('createSubscription' in t.gateway).toBe(false);
    expect(await rows(`select 1 from app.outbox where type = 'arb.create'`)).toHaveLength(0);
  });
});

describe('request validation', () => {
  it('needs an Idempotency-Key', async () => {
    const res = await postJson(t.app, '/v1/checkout', checkoutBody(), { 'x-real-ip': newIp() });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { field: 'Idempotency-Key' } });
  });

  it('needs every checkbox', async () => {
    const body = checkoutBody();
    const res = await checkout(
      { ...body, consents: { ...body.consents, recurringAuth: false } },
      newKey(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'VALIDATION', field: 'consents.recurringAuth' },
    });
  });

  it('rejects an unknown consent version, a non-Accept nonce, and a bad period', async () => {
    const body = checkoutBody();
    const cases = [
      { ...body, consents: { ...body.consents, version: 'v0' } },
      { ...body, payment: { opaqueData: { dataDescriptor: 'CARD', dataValue: 'x' } } },
      { ...body, period: 'weekly' },
    ];
    for (const bad of cases) {
      const res = await checkout(bad, newKey());
      expect(res.status).toBe(400);
    }
    expect(t.gateway.charges).toHaveLength(0);
  });

  it.each([
    ['phone', '555-0100', 'member.phone'],
    ['zip', '7870', 'member.zip'],
  ])('MT-16: refuses a bad %s before charging', async (key, value, field) => {
    const body = checkoutBody();
    const res = await checkout({ ...body, member: { ...body.member, [key]: value } }, newKey());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION', field } });
    expect(t.gateway.charges).toHaveLength(0);
  });

  it('rejects an unknown tier before charging', async () => {
    const res = await checkout(checkoutBody({ tier: 'gold' }), newKey());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { field: 'tier' } });
    expect(t.gateway.charges).toHaveLength(0);
  });
});

describe('entry ledger after checkout (M2.2)', () => {
  it('a failing entry recompute never fails the purchase; the job waits for a retry', async () => {
    const own = await createTestApp({ now: BASE_TIME });
    try {
      // A malformed rule setting makes every recompute fail (strict settings, never a default).
      await own.pg.query(
        `insert into app.rule_settings (sweepstakes_id, key, value)
         select id, 'not_a_real_setting', 'true'::jsonb from app.sweepstakes`,
      );
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const body = checkoutBody();
      const res = await postJson(own.app, '/v1/checkout', body, {
        'Idempotency-Key': newKey(),
        'x-real-ip': newIp(),
      });
      expect(res.status).toBe(201);
      const jobs = (
        await own.pg.query<{ attempts: number; done: boolean }>(
          `select attempts, done_at is not null as done from app.outbox where type = 'entries.recompute'`,
        )
      ).rows;
      expect(jobs).toEqual([{ attempts: 1, done: false }]);
    } finally {
      await own.pg.close();
    }
  });
});

describe('"press again to check" is never blocked by the per-IP limit (M3.3 review, T26)', () => {
  it('a repeat of a known key passes the IP limit; a new purchase from that IP does not', async () => {
    const ip = '203.0.113.77';
    const body = checkoutBody();
    const key = newKey();
    expect((await checkout(body, key, ip)).status).toBe(201);
    // The IP has used up its hourly checkouts (an office network, or many presses).
    const ipKey = rateLimitKey(t.config.LOOKUP_HMAC_KEY, 'checkout-ip', ip);
    for (let i = 0; i < RATE_LIMITS.checkoutPerIp.limit; i += 1) {
      await hit(t.db, ipKey, RATE_LIMITS.checkoutPerIp, t.clock.now());
    }
    expect((await checkout(checkoutBody(), newKey(), ip)).status).toBe(429);
    // The same purchase again: the stored answer, no second charge.
    const again = await checkout(body, key, ip);
    expect(again.status).toBe(201);
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('repeats of one key have their own limit (30 an hour)', async () => {
    const body = checkoutBody();
    const key = newKey();
    expect((await checkout(body, key)).status).toBe(201);
    for (let i = 0; i < RATE_LIMITS.checkoutReplayPerKey.limit; i += 1) {
      expect((await checkout(body, key)).status).toBe(201);
    }
    expect((await checkout(body, key)).status).toBe(429);
    expect(t.gateway.charges).toHaveLength(1);
  });
});

describe('name on card (K10, D70): the bill-to name at Authorize.Net', () => {
  it('the name on the card goes to Authorize.Net; the member keeps their own name', async () => {
    const body = checkoutBody();
    const res = await checkout(
      { ...body, payment: { ...body.payment, nameOnCard: '  Kay  Q  Cardholder ' } } as Body,
      newKey(),
    );
    expect(res.status).toBe(201);
    expect(t.gateway.charges.at(-1)!.billTo).toMatchObject({
      firstName: 'Kay Q',
      lastName: 'Cardholder',
      address: '1 Test St',
      zip: '78701',
    });
    const [m] = await rows<{ first_name: string; last_name: string }>(
      'select first_name, last_name from app.members where email_normalized = $1',
      [body.member.email.toLowerCase()],
    );
    expect(m).toEqual({ first_name: 'Avery', last_name: 'Lane' });
  });

  it('without it the member name is used; a bad name is refused before any charge', async () => {
    expect((await checkout(checkoutBody(), newKey())).status).toBe(201);
    expect(t.gateway.charges.at(-1)!.billTo).toMatchObject({
      firstName: 'Avery',
      lastName: 'Lane',
    });
    for (const nameOnCard of ['x'.repeat(65), 'Kay\u0000Cardholder', '   ']) {
      const body = checkoutBody();
      const res = await checkout(
        { ...body, payment: { ...body.payment, nameOnCard } } as Body,
        newKey(),
      );
      expect(res.status, nameOnCard).toBe(400);
    }
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('M1: a repeat after a lost answer sends the FIRST name, even if retyped (no 422)', async () => {
    let calls = 0;
    t.gateway.onCharge = () => {
      calls += 1;
      if (calls === 1) throw new GatewayUnknownOutcomeError('createTransaction', 'network error');
      return t.gateway.approve();
    };
    const body = checkoutBody();
    const key = newKey();
    const first = { ...body, payment: { ...body.payment, nameOnCard: 'Kay Cardholder' } } as Body;
    expect((await checkout(first, key)).status).toBe(503);

    t.clock.advance(LOOKUP_DELAY_MS + 1000);
    const retyped = {
      ...body,
      payment: {
        opaqueData: { ...body.payment.opaqueData, dataValue: 'test-nonce-retry' },
        nameOnCard: 'KAY CARDHOLDER',
      },
    } as Body;
    expect((await checkout(retyped, key)).status).toBe(201);
    // The same invoice and the same billing name: Authorize.Net's duplicate check still matches.
    expect(t.gateway.charges).toHaveLength(2);
    expect(
      t.gateway.charges.map((c) => [c.invoiceNumber, c.billTo.firstName, c.billTo.lastName]),
    ).toEqual([
      [t.gateway.charges[0]!.invoiceNumber, 'Kay', 'Cardholder'],
      [t.gateway.charges[0]!.invoiceNumber, 'Kay', 'Cardholder'],
    ]);
  });

  it('one word: all of it is the last name', () => {
    const member = { firstName: 'Avery', lastName: 'Lane' };
    expect(billToName('Cher', member)).toEqual({ firstName: '', lastName: 'Cher' });
    expect(billToName(undefined, member)).toEqual(member);
  });
});
