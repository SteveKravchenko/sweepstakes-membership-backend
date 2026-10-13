/**
 * The entry engine against every scenario in 03-entry-rules.md §5 (version 2.1, D39/D43/D44).
 * Test names start with the scenario id. Checkout-only scenarios (T23–T26) are in the checkout
 * and eligibility tests, email matching (T17, T18) in contact.test.ts, the frozen export run
 * (T57) in the ledger tests (M2.2) and the NSC file (T50) in the export tests (M4).
 * All people and emails here are synthetic.
 */
import { describe, expect, it } from 'vitest';
import { firstPeriod } from '../../src/domain/billing/periods';
import { closeAt, computeEntries, planMaximum } from '../../src/domain/entries/engine';
import {
  DEFAULT_ENTRY_SETTINGS,
  entrySettingsSchema,
  parseEntrySettings,
} from '../../src/domain/entries/settings';
import { byMonth, CLOSE, ct, Person, Q2_2027, TIERS } from '../helpers/entries';

const APR = '2027-04';
const MAY = '2027-05';
const JUN = '2027-06';

describe('windows (03 §2)', () => {
  it('closes on Jul 8, 2027 00:00 CT: the day after the last 7-day fix window', () => {
    expect(closeAt(Q2_2027, DEFAULT_ENTRY_SETTINGS)).toEqual(ct('2027-07-08'));
  });

  it('uses the plan maximums of the Official Rules: 70 / 175 / 350', () => {
    expect(TIERS.map((t) => planMaximum(Q2_2027, t))).toEqual([70, 175, 350]);
  });
});

describe('settings (03 §4)', () => {
  it('parses the defaults', () => {
    const rows = Object.entries(DEFAULT_ENTRY_SETTINGS).map(([key, value]) => ({ key, value }));
    expect(parseEntrySettings(rows)).toEqual(DEFAULT_ENTRY_SETTINGS);
  });

  it('refuses a missing, unknown or malformed key (never a silent default)', () => {
    const rows = Object.entries(DEFAULT_ENTRY_SETTINGS).map(([key, value]) => ({ key, value }));
    expect(() => parseEntrySettings(rows.filter((r) => r.key !== 'retention_model'))).toThrow();
    expect(() => parseEntrySettings([...rows, { key: 'lapse_policy', value: 'x' }])).toThrow();
    expect(() =>
      parseEntrySettings(
        rows.map((r) => (r.key === 'failed_payment_cure_days' ? { ...r, value: '7' } : r)),
      ),
    ).toThrow();
  });

  it('lists every key once in the schema', () => {
    expect(Object.keys(entrySettingsSchema.shape).sort()).toEqual(
      Object.keys(DEFAULT_ENTRY_SETTINGS).sort(),
    );
  });
});

describe('plans and months', () => {
  it('T1 Explorer monthly from Apr 1: 30 (the Jul 1 charge belongs to the next sweepstakes)', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-01', { charges: 4 });
    const r = p.entries();
    expect(byMonth(r, 'monthly')).toEqual({ [APR]: 10, [MAY]: 10, [JUN]: 10 });
    expect(r.total).toBe(30);
    expect(r.status).toBe('final');
    expect(r.vip.state).toBe('none');
  });

  it('T2 Explorer monthly, VIP, Apr 1: 60', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    const r = p.entries();
    expect(byMonth(r, 'early_bird')).toEqual({ [APR]: 10, [MAY]: 10, [JUN]: 10 });
    expect(r.total).toBe(60);
    expect(r.vip).toEqual({ state: 'kept', verified: true, atRisk: false, lostReason: null });
  });

  it.each([
    ['T3', 'explorer', 70],
    ['T4', 'patron', 175],
    ['T5', 'ambassador', 350],
  ] as const)('%s %s annual, VIP, Apr 1: the rules maximum %i', (_id, tier, expected) => {
    const p = new Person();
    p.vip();
    p.annual(tier, '2027-04-01');
    const r = p.entries();
    expect(r.total).toBe(expected);
    expect(r.lines.filter((l) => l.source === 'annual_bonus')).toHaveLength(1);
    expect(r.lines.some((l) => l.source === 'cap_adjustment')).toBe(false);
  });

  it('T6 Patron annual joins Jun 25: June + bonus = 50 (A5)', () => {
    const p = new Person();
    p.annual('patron', '2027-06-25');
    expect(p.entries().total).toBe(50);
  });

  it('T7 Patron monthly joins Apr 30, charges Apr 30, May 30, Jun 30: 75', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-04-30');
    expect(m.dues).toEqual(['2027-04-30', '2027-05-30', '2027-06-30']);
    expect(p.entries().total).toBe(75);
  });

  it('T8 the Jun 30 charge fails and is not fixed by Jul 7: April and May stay, 50', () => {
    const build = (): Person => {
      const p = new Person();
      const m = p.monthly('patron', '2027-04-30', { charges: 2 });
      p.declined(m, '2027-06-30', 'patron');
      p.notFixed(m.membership, '2027-06-30');
      return p;
    };
    expect(build().entries().total).toBe(50);

    const touched = build();
    touched.settings.month_credit_rule = 'every_paid_month_touched';
    expect(touched.entries().total).toBe(75);

    const literal = build();
    literal.settings.retention_model = 'all_or_nothing_on_deadline';
    expect(literal.entries().total).toBe(0);
  });

  it('T9 Ambassador monthly Apr 15, renewal off May 20 (paid to Jun 14): 100, no June charge (Q23)', () => {
    const build = (): Person => {
      const p = new Person();
      const m = p.monthly('ambassador', '2027-04-15', { charges: 2 });
      p.renewalOff(m.membership, '2027-06-15');
      return p;
    };
    expect(byMonth(build().entries(), 'monthly')).toEqual({ [APR]: 50, [MAY]: 50 });

    const touched = build();
    touched.settings.month_credit_rule = 'every_paid_month_touched';
    expect(touched.entries().total).toBe(150);

    const literal = build();
    literal.settings.retention_model = 'all_or_nothing_on_deadline';
    expect(literal.entries().total).toBe(0);
  });

  it('T10 Explorer annual, renewal off May 10 (paid to Mar 31, 2028): still a member, 40', () => {
    const p = new Person();
    const { membership } = p.annual('explorer', '2027-04-01');
    p.renewalOff(membership, '2028-04-01');
    expect(p.entries().total).toBe(40);
  });

  it('T11 Explorer monthly, Patron from the May 1 charge: 60', () => {
    const p = new Person();
    p.monthly(['explorer', 'patron', 'patron'], '2027-04-01');
    expect(byMonth(p.entries(), 'monthly')).toEqual({ [APR]: 10, [MAY]: 25, [JUN]: 25 });
  });

  it('T11b the upgrade asked May 15 takes effect Jun 1: 45', () => {
    const p = new Person();
    p.monthly(['explorer', 'explorer', 'patron'], '2027-04-01');
    expect(p.entries().total).toBe(45);
  });

  it('T12 Patron monthly, switch to annual at the Jun 1 billing date: 25 × 3 + bonus 25 = 100', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-04-01', { charges: 2 });
    p.charge({
      membershipId: m.membership.id,
      kind: 'recurring',
      tierCode: 'patron',
      billingPeriod: 'annual',
      periodStartAt: ct('2027-06-01'),
      periodEndAt: ct('2028-06-01'),
      approvedAt: ct('2027-06-01', '04:00:00'),
      voidedAt: null,
    });
    const r = p.entries();
    expect(r.total).toBe(100);
    expect(r.lines.filter((l) => l.source === 'annual_bonus')).toEqual([
      { source: 'annual_bonus', month: null, tierCode: 'patron', amount: 25, reason: null },
    ]);

    p.settings.bonus_on_switch_to_annual = false;
    expect(p.entries().total).toBe(75);
  });

  it('T6/A5 a first charge that covers fewer CT days than the setting earns no month', () => {
    const p = new Person();
    p.annual('patron', '2027-06-25');
    p.settings.partial_month_min_days = 7;
    expect(p.entries().total).toBe(25); // the bonus only: June has 6 days
  });
});

describe('VIP Early Bird', () => {
  it('T13 VIP unsubscribes May 12: the doubled part goes, 30', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    p.waitlist('unsubscribe', 'emailtool_webhook', ct('2027-05-12', '09:00:00'));
    const r = p.entries();
    expect(r.total).toBe(30);
    expect(r.vip.lostReason).toBe('unsubscribed');
  });

  it('T14 a Jan 20 sign-up is not VIP, also when the email is sent again on Feb 10 (A7)', () => {
    const p = new Person();
    p.waitlist('subscribe', 'website', ct('2027-01-20', '12:00:00'));
    p.facts.emailVerifiedAt = ct('2027-04-01', '12:00:00');
    p.monthly('explorer', '2027-04-01');
    expect(p.entries().vip.state).toBe('none');
    p.waitlist('subscribe', 'website', ct('2027-02-10', '12:00:00'));
    p.facts.subscriberListEntry = { unsubscribedAt: null };
    expect(p.entries()).toMatchObject({ total: 30, vip: { state: 'none' } });

    p.settings.eb_pre_window_signups_qualify = true;
    expect(p.entries()).toMatchObject({ total: 60, vip: { state: 'kept' } });
  });

  it('T15 a sign-up on Mar 31 23:59:30 CT is VIP; T16 Apr 1 00:00:10 CT is not', () => {
    const inWindow = new Person();
    inWindow.vip({ signedUpAt: ct('2027-03-31', '23:59:30') });
    inWindow.monthly('explorer', '2027-04-01');
    expect(inWindow.entries().vip.state).toBe('kept');

    const late = new Person();
    late.vip({ signedUpAt: ct('2027-04-01', '00:00:10') });
    late.monthly('explorer', '2027-04-01');
    expect(late.entries().vip.state).toBe('none');
  });

  it('T30 an email only in a CSV import is never VIP (D23)', () => {
    const p = new Person();
    p.waitlist('subscribe', 'csv_import', ct('2027-02-15', '12:00:00'));
    p.facts.emailVerifiedAt = ct('2027-04-01', '12:00:00');
    p.facts.subscriberListEntry = { unsubscribedAt: null };
    p.monthly('explorer', '2027-04-01');
    expect(p.entries()).toMatchObject({ total: 30, vip: { state: 'none' } });

    p.settings.eb_sources = ['website', 'csv_import'];
    expect(p.entries()).toMatchObject({ total: 60, vip: { state: 'kept' } });
  });

  it('T32 a VIP who never confirms the email loses the doubled part; confirming by Jul 7 keeps it', () => {
    const never = new Person();
    never.vip({ verifiedAt: null });
    never.monthly('explorer', '2027-04-01');
    const before = never.entries(ct('2027-06-15'));
    expect(before.vip).toMatchObject({ state: 'pending', verified: false });
    expect(before.total).toBe(30); // no doubled part until confirmed
    expect(never.entries()).toMatchObject({
      total: 30,
      vip: { state: 'lost', lostReason: 'not_verified' },
    });

    const late = new Person();
    late.vip({ verifiedAt: ct('2027-07-02', '09:00:00') });
    late.monthly('explorer', '2027-06-28', { charges: 1 });
    expect(late.entries()).toMatchObject({ total: 20, vip: { state: 'kept' } });

    late.settings.eb_verify_by = 'end';
    expect(late.entries().total).toBe(10);
  });

  it('T39 VIP turns renewal off May 20 (paid to May 31): at risk until Jun 1, then lost', () => {
    const p = new Person();
    p.vip();
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    const nextCharge = m.membership.nextCharge;
    p.renewalOff(m.membership, '2027-06-01', ct('2027-05-20', '14:00:00'));

    // Before renewal was turned off, nothing was at risk.
    expect(p.entries(ct('2027-05-15')).vip.atRisk).toBe(false);

    const may25 = p.entries(ct('2027-05-25'));
    expect(may25.total).toBe(40);
    expect(may25.vip).toEqual({ state: 'pending', verified: true, atRisk: true, lostReason: null });
    expect(p.entries(ct('2027-05-31', '23:59:59')).vip.state).toBe('pending');
    expect(p.entries(ct('2027-06-01')).vip.lostReason).toBe('membership_ended');

    const final = p.entries();
    expect(final.total).toBe(20);
    expect(final.vip.lostReason).toBe('membership_ended');

    // Turned back on before the paid time ran out: nothing is lost.
    Object.assign(m.membership, {
      endedAt: null,
      endKnownAt: null,
      scheduledEndAt: null,
      scheduledEndSetAt: null,
      nextCharge,
    });
    expect(p.entries(ct('2027-05-25')).vip.atRisk).toBe(false);
  });

  it('a renewal-off end counts only once the paid time has run out, whatever the loader says', () => {
    const p = new Person();
    p.vip();
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.renewalOff(m.membership, '2027-06-01', ct('2027-05-20', '14:00:00'));
    m.membership.endKnownAt = ct('2027-05-20', '14:00:00'); // known early, but not happened yet
    expect(p.entries(ct('2027-05-25'))).toMatchObject({ total: 40, vip: { state: 'pending' } });
  });

  it('T40 VIP annual with renewal off but paid past Jun 30 keeps VIP: 70', () => {
    const p = new Person();
    p.vip();
    const { membership } = p.annual('explorer', '2027-04-01');
    p.renewalOff(membership, '2028-04-01');
    expect(p.entries()).toMatchObject({ total: 70, vip: { state: 'kept', atRisk: false } });
  });

  it('T41 VIP missing from the July 1 upload loses VIP; without the upload the run stays provisional', () => {
    const p = new Person();
    p.vip({ onList: false });
    p.monthly('explorer', '2027-04-01');
    expect(p.entries()).toMatchObject({
      total: 30,
      status: 'final',
      vip: { lostReason: 'not_on_list' },
    });
    expect(p.entries(ct('2027-06-15'))).toMatchObject({
      total: 60,
      status: 'provisional',
      vip: { state: 'pending' },
    });

    p.facts.subscriberListUploadedAt = null;
    expect(p.entries()).toMatchObject({
      total: 60,
      status: 'provisional',
      vip: { state: 'pending' },
    });
  });

  it('T41 an unsubscribe date on the list counts only before the end', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    p.facts.subscriberListEntry = { unsubscribedAt: ct('2027-07-01', '08:00:00') };
    expect(p.entries().total).toBe(60);
    p.facts.subscriberListEntry = { unsubscribedAt: ct('2027-06-30', '23:00:00') };
    expect(p.entries().total).toBe(30);
  });

  it('an upload made before the end is not the July 1 check', () => {
    const p = new Person();
    p.vip({ onList: false });
    p.monthly('explorer', '2027-04-01');
    p.facts.subscriberListUploadedAt = ct('2027-06-30', '12:00:00');
    expect(p.entries()).toMatchObject({
      total: 60,
      status: 'provisional',
      vip: { state: 'pending' },
    });
  });

  it('T42 unsubscribe May 12, re-subscribe Jun 1: not restored (A8)', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    p.waitlist('unsubscribe', 'emailtool_webhook', ct('2027-05-12', '09:00:00'));
    p.waitlist('resubscribe', 'website', ct('2027-06-01', '09:00:00'));
    expect(p.entries().total).toBe(30);

    p.settings.eb_resubscribe_restores = true;
    expect(p.entries().total).toBe(60);
  });

  it('T43 VIP whose Jun 1 charge fails: not fixed → lost (20); fixed Jun 4 → 60', () => {
    const notFixed = new Person();
    notFixed.vip();
    const a = notFixed.monthly('explorer', '2027-04-01', { charges: 2 });
    notFixed.declined(a, '2027-06-01', 'explorer');
    notFixed.notFixed(a.membership, '2027-06-01');
    expect(notFixed.entries(ct('2027-06-05')).vip.state).toBe('pending'); // still inside the window
    expect(notFixed.entries(ct('2027-06-08', '23:59:59')).vip.state).toBe('pending');
    expect(notFixed.entries(ct('2027-06-09')).vip.lostReason).toBe('membership_ended');
    expect(notFixed.entries()).toMatchObject({
      total: 20,
      vip: { lostReason: 'membership_ended' },
    });

    const fixed = new Person();
    fixed.vip();
    const b = fixed.monthly('explorer', '2027-04-01', { charges: 2 });
    fixed.declined(b, '2027-06-01', 'explorer');
    fixed.fix(b, '2027-06-01', 'explorer', ct('2027-06-04', '15:00:00'));
    expect(fixed.entries().total).toBe(60);
  });

  it('T44 VIP who cancels (paid to Apr 30) and rejoins May 10 loses VIP: 30 (Q24)', () => {
    const p = new Person();
    p.vip();
    const first = p.monthly('explorer', '2027-04-01', { charges: 1 });
    p.renewalOff(first.membership, '2027-05-01');
    p.monthly('explorer', '2027-05-10', { charges: 2 });
    expect(p.entries()).toMatchObject({ total: 30, vip: { lostReason: 'membership_ended' } });

    p.settings.eb_rejoin_restores = true;
    expect(p.entries().total).toBe(60);
  });

  it('T51 VIP who moves down to Explorer: capped by the highest plan held (Patron), 120', () => {
    const p = new Person();
    p.vip();
    p.monthly(['patron', 'patron', 'explorer'], '2027-04-01');
    const r = p.entries();
    expect(r.total).toBe(120);
    expect(r.lines.some((l) => l.source === 'cap_adjustment')).toBe(false);
  });

  it('T52 a CSV import first, then a website sign-up on Feb 10: not VIP (the first record decides)', () => {
    const p = new Person();
    p.waitlist('subscribe', 'csv_import', ct('2027-01-10', '12:00:00'));
    p.waitlist('subscribe', 'website', ct('2027-02-10', '12:00:00'));
    p.facts.emailVerifiedAt = ct('2027-04-01', '12:00:00');
    p.monthly('explorer', '2027-04-01');
    expect(p.entries()).toMatchObject({ total: 30, vip: { state: 'none' } });
  });

  it('T53 sign-up Feb 5, unsubscribe Feb 20, re-subscribe Mar 1: not VIP (A8)', () => {
    const p = new Person();
    p.vip({ signedUpAt: ct('2027-02-05', '12:00:00') });
    p.waitlist('unsubscribe', 'emailtool_webhook', ct('2027-02-20', '12:00:00'));
    p.waitlist('resubscribe', 'website', ct('2027-03-01', '12:00:00'));
    p.monthly('explorer', '2027-04-01');
    expect(p.entries()).toMatchObject({ total: 30, vip: { lostReason: 'unsubscribed' } });
  });

  it('T28 time zones: Mar 31 23:59:59 CDT is VIP; an Apr 30 23:30 CDT join earns April, then May 30 earns May', () => {
    const joinedAt = ct('2027-04-30', '23:30:00');
    expect(joinedAt.toISOString()).toBe('2027-05-01T04:30:00.000Z');
    expect(firstPeriod(joinedAt, 'monthly').nextBillingDate).toBe('2027-05-30');
    expect(ct('2027-03-31', '23:59:59').toISOString()).toBe('2027-04-01T04:59:59.000Z');

    const p = new Person();
    p.vip({ signedUpAt: ct('2027-03-31', '23:59:59') });
    p.monthly('patron', '2027-04-30', { time: '23:30:00', charges: 2 });
    const r = p.entries();
    expect(byMonth(r, 'monthly')).toEqual({ [APR]: 25, [MAY]: 25 });
    expect(r.vip.state).toBe('kept');
  });
});

describe('failed payments and the 7-day fix window', () => {
  it('T19 the May 1 charge is declined and the day-3 retry on May 4 succeeds: 30', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01', { charges: 1 });
    p.declined(m, '2027-05-01', 'explorer');
    p.fix(m, '2027-05-01', 'explorer', ct('2027-05-04', '04:00:00'));
    p.charge({
      membershipId: m.membership.id,
      kind: 'recurring',
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      periodStartAt: ct('2027-06-01'),
      periodEndAt: ct('2027-07-01'),
      approvedAt: ct('2027-06-01', '04:00:00'),
      voidedAt: null,
    });
    expect(p.entries().total).toBe(30);
  });

  it('T19b not fixed by May 8: the membership ends, April stays: 10', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01', { charges: 1 });
    p.declined(m, '2027-05-01', 'explorer');
    p.notFixed(m.membership, '2027-05-01');
    expect(p.entries().total).toBe(10);
  });

  it('T29b with an early end on May 15, a May 14 charge fixed May 18 still earns May: 50', () => {
    const p = new Person();
    p.sweepstakes.effectiveEndAt = ct('2027-05-16');
    p.facts.subscriberListUploadedAt = ct('2027-05-17', '12:00:00');
    const m = p.monthly('patron', '2027-04-14', { charges: 1 });
    p.declined(m, '2027-05-14', 'patron');
    p.fix(m, '2027-05-14', 'patron', ct('2027-05-18', '10:00:00'));
    const r = p.entries(ct('2027-05-23'));
    expect(r).toMatchObject({ total: 50, status: 'final', close: ct('2027-05-23') });
  });

  it('T34 Jun 1 declined, card updated Jun 6: one fix charge for June, 30', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.declined(m, '2027-06-01', 'explorer');
    p.fix(m, '2027-06-01', 'explorer', ct('2027-06-06', '11:00:00'));
    expect(p.entries().total).toBe(30);
  });

  it('T35 the Jun 30 charge fixed on Jul 5 still earns June: 75 (50 as of Jul 4)', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-04-30', { charges: 2 });
    p.declined(m, '2027-06-30', 'patron');
    p.fix(m, '2027-06-30', 'patron', ct('2027-07-05', '10:00:00'));
    expect(p.entries(ct('2027-07-04')).total).toBe(50);
    expect(p.entries().total).toBe(75);

    p.settings.fix_after_end_counts = false;
    expect(p.entries().total).toBe(50);
  });

  it('T38 the Jun 1 charge fails to settle: not fixed → 20; fixed Jun 5 → 30', () => {
    const notFixed = new Person();
    const a = notFixed.monthly('explorer', '2027-04-01');
    a.charges[2]!.voidedAt = ct('2027-06-02', '09:00:00');
    notFixed.notFixed(a.membership, '2027-06-01', '2027-06-02'); // window from the day we learned it
    expect(notFixed.entries(ct('2027-06-09', '23:59:59')).total).toBe(20);
    expect(notFixed.facts.memberships[0]!.endKnownAt).toEqual(ct('2027-06-10'));
    const r = notFixed.entries();
    expect(r.total).toBe(20);
    expect(r.removed).toEqual([
      { source: 'monthly', month: JUN, tierCode: 'explorer', amount: 10, reason: 'not_settled' },
    ]);

    const fixed = new Person();
    const b = fixed.monthly('explorer', '2027-04-01');
    b.charges[2]!.voidedAt = ct('2027-06-02', '09:00:00');
    fixed.fix(b, '2027-06-01', 'explorer', ct('2027-06-05', '10:00:00'));
    const r2 = fixed.entries();
    expect(r2.total).toBe(30);
    expect(r2.removed).toEqual([]); // June is earned by the fix
  });

  it('T54 Jun 1 declined, renewal off Jun 3, card updated Jun 5: the fix still earns June, 30', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.declined(m, '2027-06-01', 'explorer');
    p.fix(m, '2027-06-01', 'explorer', ct('2027-06-05', '10:00:00'));
    p.renewalOff(m.membership, '2027-07-01', ct('2027-06-03', '09:00:00'));
    expect(p.entries().total).toBe(30);
  });

  it('T55 the Jun 1 Patron charge (after an upgrade) is fixed at the Patron price: 45; not fixed: 20', () => {
    const fixed = new Person();
    const a = fixed.monthly('explorer', '2027-04-01', { charges: 2 });
    fixed.declined(a, '2027-06-01', 'patron');
    fixed.fix(a, '2027-06-01', 'patron', ct('2027-06-04', '10:00:00'));
    expect(fixed.entries().total).toBe(45);

    const notFixed = new Person();
    const b = notFixed.monthly('explorer', '2027-04-01', { charges: 2 });
    notFixed.declined(b, '2027-06-01', 'patron');
    notFixed.notFixed(b.membership, '2027-06-01');
    expect(notFixed.entries().total).toBe(20);
  });

  it('T58 a renewal held for review counts once approved (30); declined in review and not fixed (10)', () => {
    const approved = new Person();
    const a = approved.monthly('explorer', '2027-04-01');
    a.charges[1]!.approvedAt = null;
    expect(approved.entries(ct('2027-05-02')).total).toBe(10);
    a.charges[1]!.approvedAt = ct('2027-05-03', '10:00:00');
    expect(approved.entries().total).toBe(30);

    const declined = new Person();
    const b = declined.monthly('explorer', '2027-04-01', { charges: 1 });
    declined.declined(b, '2027-05-01', 'explorer');
    declined.notFixed(b.membership, '2027-05-01');
    expect(declined.entries().total).toBe(10);
  });

  it('T66 review doc: Explorer monthly, the June payment fails and is not fixed in 7 days: 20', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.declined(m, '2027-06-01', 'explorer');
    p.notFixed(m.membership, '2027-06-01');
    expect(p.entries().total).toBe(20);
  });
});

describe('cancel, rejoin, refunds and chargebacks', () => {
  it('T20 renewal off May 5 (paid to May 31), rejoins Jun 10 as Ambassador annual: 120', () => {
    const build = (): Person => {
      const p = new Person();
      const first = p.monthly('explorer', '2027-04-01', { charges: 2 });
      p.renewalOff(first.membership, '2027-06-01');
      p.annual('ambassador', '2027-06-10');
      return p;
    };
    expect(build().entries().total).toBe(120);

    const literal = build();
    literal.settings.retention_model = 'all_or_nothing_on_deadline';
    expect(literal.entries().total).toBe(100);
  });

  it('T22 Explorer annual refunded May 3: that charge earns nothing, 0 (all listed as removed)', () => {
    const p = new Person();
    const { charge } = p.annual('explorer', '2027-04-01');
    p.refund(charge, ct('2027-05-03', '10:00:00'));
    const r = p.entries();
    expect(r.total).toBe(0);
    expect(r.removed.map((x) => `${x.source}:${x.month ?? '-'}:${x.reason}`)).toEqual([
      `monthly:${APR}:refund`,
      `monthly:${MAY}:refund`,
      `monthly:${JUN}:refund`,
      'annual_bonus:-:refund',
    ]);
  });

  it('T22b the same refund marked as a billing error: the entries come back, 40', () => {
    const p = new Person();
    const { charge } = p.annual('explorer', '2027-04-01');
    p.refund(charge, ct('2027-05-03', '10:00:00'), {
      billingErrorAt: ct('2027-05-04', '10:00:00'),
    });
    expect(p.entries().total).toBe(40);
    expect(p.entries(ct('2027-05-03', '12:00:00')).total).toBe(0); // before the mark

    p.settings.billing_error_mark_restores = false;
    expect(p.entries().total).toBe(0);
  });

  it('T36 the May charge refunded May 10, membership continues: 20; billing error: 30', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01');
    p.refund(m.charges[1]!, ct('2027-05-10', '10:00:00'));
    expect(p.entries().total).toBe(20);

    p.facts.refunds[0]!.billingErrorAt = ct('2027-05-11', '10:00:00');
    expect(p.entries().total).toBe(30);
  });

  it('Q22 a partial refund removes the charge only with partial_refund_counts', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01');
    p.refund(m.charges[1]!, ct('2027-05-10', '10:00:00'), { amountCents: 500 });
    expect(p.entries().total).toBe(20);
    p.settings.partial_refund_counts = false;
    expect(p.entries().total).toBe(30);
  });

  it('T37 chargeback on the April charge recorded May 20: April goes, May stays, 25', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-04-01', { charges: 2 });
    p.chargeback(m.charges[0]!, ct('2027-05-20', '10:00:00'));
    expect(byMonth(p.entries(), 'monthly')).toEqual({ [MAY]: 25 });
  });

  it('T56 the chargeback is reversed Jun 10: April comes back, 50 (the membership stays ended)', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-04-01', { charges: 2 });
    p.chargeback(m.charges[0]!, ct('2027-05-20', '10:00:00'), {
      reversedAt: ct('2027-06-10', '10:00:00'),
    });
    expect(p.entries().total).toBe(50);
    expect(p.facts.memberships[0]!.endedAt).toEqual(ct('2027-05-20', '10:00:00'));
  });

  it('T45 Explorer annual Apr 10: 30 + June still to come as of May 15; 40 at the close; 0 after a chargeback', () => {
    const p = new Person();
    const { charge } = p.annual('explorer', '2027-04-10');
    const may15 = p.entries(ct('2027-05-15'));
    expect(may15.total).toBe(30);
    expect(may15.upcoming).toEqual([
      { month: JUN, tierCode: 'explorer', amount: 10, earlyBirdAmount: 0, source: 'annual_month' },
    ]);
    expect(p.entries().total).toBe(40);

    p.chargeback(charge, ct('2027-05-20', '10:00:00'));
    const r = p.entries();
    expect(r.total).toBe(0);
    expect(r.removed.map((x) => x.month)).toEqual([APR, MAY, null]);
  });

  it('T46 Patron monthly, down to Explorer from Jun 1: 60', () => {
    const p = new Person();
    p.monthly(['patron', 'patron', 'explorer'], '2027-04-01');
    expect(p.entries().total).toBe(60);
  });

  it('T48 chargeback May 3 ends the membership, rejoins May 20 as Patron: May once at Patron, 50', () => {
    const p = new Person();
    const first = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.chargeback(first.charges[0]!, ct('2027-05-03', '10:00:00'));
    p.monthly('patron', '2027-05-20', { charges: 2 });
    expect(byMonth(p.entries(), 'monthly')).toEqual({ [MAY]: 25, [JUN]: 25 });
  });
});

describe('cap, corrections, status and determinism', () => {
  it('T21 Ambassador annual VIP (350) + a correction of +20: capped at 350', () => {
    const p = new Person();
    p.vip();
    p.annual('ambassador', '2027-04-01');
    p.correction(20);
    const r = p.entries();
    expect(r.total).toBe(350);
    expect(r.lines.at(-1)).toEqual({
      source: 'cap_adjustment',
      month: null,
      tierCode: null,
      amount: -20,
      reason: 'per_person_cap',
    });
  });

  it('T47 Explorer monthly VIP (60) + 20: capped at the Explorer maximum 70', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    p.correction(20);
    const r = p.entries();
    expect(r.total).toBe(70);
    expect(r.lines.at(-1)).toMatchObject({ amount: -10, reason: 'plan_maximum:explorer' });
  });

  it('T60 a correction of −40 on 30: the total is 0, never negative', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-01');
    p.correction(-40);
    const r = p.entries();
    expect(r.total).toBe(0);
    expect(r.lines.at(-1)).toMatchObject({
      source: 'cap_adjustment',
      amount: 10,
      reason: 'never_negative',
    });
  });

  it('T27 the same facts give the same ledger', () => {
    const p = new Person();
    p.vip();
    p.monthly(['explorer', 'patron', 'patron'], '2027-04-01');
    p.correction(5);
    const first = p.entries();
    const copy = computeEntries({
      sweepstakes: structuredClone(p.sweepstakes),
      tiers: structuredClone(TIERS),
      settings: structuredClone(p.settings),
      facts: structuredClone(p.facts),
      asOf: new Date(CLOSE),
    });
    expect(JSON.stringify(copy)).toBe(JSON.stringify(first));
  });

  it('T27 corrections and same-instant sign-ups give the same result in any input order', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-01');
    p.correction(5, ct('2027-07-07', '12:00:00'));
    p.correction(-3, ct('2027-07-07', '12:00:00'));
    p.waitlist('subscribe', 'csv_import', ct('2027-02-15'));
    p.waitlist('subscribe', 'website', ct('2027-02-15'));
    p.facts.emailVerifiedAt = ct('2027-04-01', '12:00:00');
    p.facts.subscriberListEntry = { unsubscribedAt: null };
    const reversed = computeEntries({
      sweepstakes: p.sweepstakes,
      tiers: TIERS,
      settings: p.settings,
      facts: {
        ...p.facts,
        corrections: [...p.facts.corrections].reverse(),
        waitlistEvents: [...p.facts.waitlistEvents].reverse(),
      },
      asOf: CLOSE,
    });
    expect(reversed).toEqual(p.entries());
    // At the same instant the CSV record sorts first, so our website never wins a tie.
    expect(p.entries().vip.state).toBe('none');
  });

  it('T29 the Sponsor ends early on May 15: charges before the end only, 20', () => {
    const p = new Person();
    p.sweepstakes.effectiveEndAt = ct('2027-05-16');
    p.facts.subscriberListUploadedAt = ct('2027-05-17', '12:00:00');
    p.monthly('explorer', '2027-04-01');
    const r = p.entries(ct('2027-05-23'));
    expect(r).toMatchObject({
      total: 20,
      status: 'final',
      close: ct('2027-05-23'),
      end: ct('2027-05-16'),
    });
  });

  it('T31 Patron monthly joins May 31: the next charge is Jun 30, 50', () => {
    expect(firstPeriod(ct('2027-05-31', '10:00:00'), 'monthly').nextBillingDate).toBe('2027-06-30');
    const p = new Person();
    const m = p.monthly('patron', '2027-05-31', { charges: 2 });
    expect(m.dues).toEqual(['2027-05-31', '2027-06-30']);
    expect(m.nextDue).toBe('2027-07-31'); // our scheduler keeps the 31st (D46); ARB would have kept the 30th
    expect(p.entries().total).toBe(50);
  });

  it('T33 a checkout held for review earns nothing until approved', () => {
    const p = new Person();
    const { charge } = p.annual('patron', '2027-04-01');
    charge.approvedAt = null;
    expect(p.entries(ct('2027-04-02')).total).toBe(0);
    charge.approvedAt = ct('2027-04-03', '09:00:00');
    expect(p.entries().total).toBe(100);
  });

  it('T33 a held charge approved after the close earns nothing for this sweepstakes', () => {
    const p = new Person();
    const { charge } = p.annual('patron', '2027-06-29');
    charge.approvedAt = ct('2027-07-09', '09:00:00');
    expect(p.entries(ct('2027-07-10')).total).toBe(0);
  });

  it('T49 a deleted or disqualified member is ineligible: 0', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    p.facts.ineligibleAt = ct('2027-06-10', '10:00:00');
    expect(p.entries(ct('2027-06-09')).total).toBe(60);
    expect(p.entries()).toMatchObject({ status: 'ineligible', total: 0, lines: [] });
  });

  it('T59 as of Apr 15: 10 earned, May and June still to come (display only)', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01', { charges: 1 });
    const r = p.entries(ct('2027-04-15'));
    expect(r.total).toBe(20);
    expect(r.status).toBe('provisional');
    expect(r.upcoming).toEqual([
      { month: MAY, tierCode: 'explorer', amount: 10, earlyBirdAmount: 10, source: 'renewal' },
      { month: JUN, tierCode: 'explorer', amount: 10, earlyBirdAmount: 10, source: 'renewal' },
    ]);
  });

  it('is provisional before the close and final from Jul 8 with the July 1 upload', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-01');
    expect(p.entries(ct('2027-07-07', '23:59:59')).status).toBe('provisional');
    expect(p.entries(CLOSE).status).toBe('final');
  });

  it('ignores facts after asOf (a run "as of" a date shows what was known then)', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01');
    p.refund(m.charges[0]!, ct('2027-06-20', '10:00:00'));
    expect(p.entries(ct('2027-06-15')).total).toBe(30);
    expect(p.entries().total).toBe(20);
  });
});

describe('the review document examples (T61–T66 lock the numbers Elena saw)', () => {
  it('T61 Explorer monthly, VIP, joins Apr 10: 60', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-10');
    expect(p.entries().total).toBe(60);
  });

  it('T62 Explorer annual, VIP, joins Apr 10: 70', () => {
    const p = new Person();
    p.vip();
    p.annual('explorer', '2027-04-10');
    expect(p.entries().total).toBe(70);
  });

  it('T63 Patron monthly, joins May 15: 50', () => {
    const p = new Person();
    p.monthly('patron', '2027-05-15', { charges: 2 });
    expect(p.entries().total).toBe(50);
  });

  it('T64 Ambassador annual, joins Jun 20: 100', () => {
    const p = new Person();
    p.annual('ambassador', '2027-06-20');
    expect(p.entries().total).toBe(100);
  });

  it('T65 Patron monthly from Apr 1, cancels in May (paid to May 31): 50', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-04-01', { charges: 2 });
    p.renewalOff(m.membership, '2027-06-01');
    expect(p.entries().total).toBe(50);
  });
});

describe('invariants', () => {
  it('never doubles the bonus, never exceeds 350, never goes below 0', () => {
    for (const tier of ['explorer', 'patron', 'ambassador'] as const) {
      const p = new Person();
      p.vip();
      p.annual(tier, '2027-04-01');
      p.correction(500);
      const r = p.entries();
      expect(r.lines.filter((l) => l.source === 'early_bird').every((l) => l.month !== null)).toBe(
        true,
      );
      expect(r.total).toBeLessThanOrEqual(350);
      expect(r.total).toBeGreaterThanOrEqual(0);
    }
  });

  it('does not depend on the order of the facts', () => {
    const p = new Person();
    p.vip();
    const first = p.monthly(['explorer', 'patron'], '2027-04-01', { charges: 2 });
    p.refund(first.charges[1]!, ct('2027-05-10', '10:00:00'));
    p.chargeback(first.charges[0]!, ct('2027-05-12', '10:00:00'));
    p.monthly('patron', '2027-05-20', { charges: 2 });
    p.waitlist('unsubscribe', 'emailtool_webhook', ct('2027-06-20'));
    p.correction(7, ct('2027-07-02'));
    p.correction(-2, ct('2027-07-01'));
    const shuffled = computeEntries({
      sweepstakes: p.sweepstakes,
      tiers: [...TIERS].reverse(),
      settings: p.settings,
      facts: {
        ...p.facts,
        memberships: [...p.facts.memberships].reverse(),
        charges: [...p.facts.charges].reverse(),
        refunds: [...p.facts.refunds].reverse(),
        chargebacks: [...p.facts.chargebacks].reverse(),
        waitlistEvents: [...p.facts.waitlistEvents].reverse(),
        corrections: [...p.facts.corrections].reverse(),
      },
      asOf: CLOSE,
    });
    expect(shuffled).toEqual(p.entries());
  });

  it('never returns objects shared with the input or with other results', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-01');
    const a = p.entries();
    a.vip.state = 'kept';
    a.end.setTime(0);
    expect(p.entries().vip.state).toBe('none');
    expect(p.sweepstakes.periodEndAt).toEqual(ct('2027-07-01'));
    expect(Object.isFrozen(DEFAULT_ENTRY_SETTINGS.eb_sources)).toBe(true);
  });

  it('refuses a charge for an unknown membership', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-01');
    p.facts.charges[0]!.membershipId = 'missing';
    expect(() => p.entries()).toThrow(/unknown membership/);
  });
});

describe('setting options (03 §4)', () => {
  it('annual_month_accrual = all_at_purchase earns every month at purchase', () => {
    const p = new Person();
    const { charge } = p.annual('explorer', '2027-04-10');
    p.settings.annual_month_accrual = 'all_at_purchase';
    expect(p.entries(ct('2027-04-15')).total).toBe(40);
    p.chargeback(charge, ct('2027-05-20'));
    p.facts.chargebacks[0]!.reversedAt = ct('2027-05-21');
    expect(p.entries().total).toBe(40); // the membership ended May 20, June was earned at purchase
  });

  it('refund_removes_payment_entries = false ignores refunds', () => {
    const p = new Person();
    const m = p.monthly('explorer', '2027-04-01');
    p.refund(m.charges[1]!, ct('2027-05-10'));
    p.settings.refund_removes_payment_entries = false;
    expect(p.entries().total).toBe(30);
  });

  it('eb_requires_verified_email = false: VIP without confirming the email', () => {
    const p = new Person();
    p.vip({ verifiedAt: null });
    p.monthly('explorer', '2027-04-01');
    p.settings.eb_requires_verified_email = false;
    expect(p.entries()).toMatchObject({ total: 60, vip: { state: 'kept', verified: true } });
  });

  it('eb_requires_continuous_email = false: unsubscribing and the July 1 list do not matter', () => {
    const p = new Person();
    p.vip({ onList: false });
    p.monthly('explorer', '2027-04-01');
    p.waitlist('unsubscribe', 'emailtool_webhook', ct('2027-05-12'));
    p.settings.eb_requires_continuous_email = false;
    expect(p.entries().total).toBe(60);
  });

  it('eb_subscriber_list_check = none: final at the close without an upload', () => {
    const p = new Person();
    p.vip({ onList: false });
    p.monthly('explorer', '2027-04-01');
    p.facts.subscriberListUploadedAt = null;
    p.settings.eb_subscriber_list_check = 'none';
    expect(p.entries()).toMatchObject({ total: 60, status: 'final', vip: { state: 'kept' } });
  });

  it('eb_lost_if_membership_ends = false: VIP stays after the membership ends', () => {
    const p = new Person();
    p.vip();
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.renewalOff(m.membership, '2027-06-01');
    p.settings.eb_lost_if_membership_ends = false;
    expect(p.entries().total).toBe(40);
  });

  it('cap_at_plan_max = false caps at 350 only', () => {
    const p = new Person();
    p.vip();
    p.monthly('explorer', '2027-04-01');
    p.correction(20);
    p.settings.cap_at_plan_max = false;
    expect(p.entries().total).toBe(80);
  });

  it('bonus_on_annual_renewal = true gives the bonus on a renewal inside the window', () => {
    const p = new Person();
    const membership = p.membership();
    const renewal = (start: string, approved: string | null) =>
      p.charge({
        membershipId: membership.id,
        kind: start === '2026-04-01' ? 'initial' : 'recurring',
        tierCode: 'patron',
        billingPeriod: 'annual',
        periodStartAt: ct(start),
        periodEndAt: ct(start.replace(/^\d{4}/, (y) => String(Number(y) + 1))),
        approvedAt: approved ? ct(approved, '04:00:00') : null,
        voidedAt: null,
      });
    renewal('2026-04-01', '2026-04-01');
    renewal('2027-04-01', '2027-04-01');
    expect(p.entries().total).toBe(75); // a renewal: no bonus by default
    p.settings.bonus_on_annual_renewal = true;
    expect(p.entries().total).toBe(100);
  });

  it('failed_payment_cure_days moves the close', () => {
    const p = new Person();
    p.settings.failed_payment_cure_days = 5;
    expect(closeAt(Q2_2027, p.settings)).toEqual(ct('2027-07-06'));
  });

  it('partial_month_min_days applies to the first charge only; later charges always count', () => {
    const p = new Person();
    p.monthly('explorer', '2027-04-25', { charges: 3 }); // Apr 25, May 25, Jun 25
    p.settings.partial_month_min_days = 7;
    expect(byMonth(p.entries(), 'monthly')).toEqual({ [MAY]: 10, [JUN]: 10 });
    p.settings.partial_month_min_days = 6;
    expect(p.entries().total).toBe(30);
  });

  it('every_paid_month_touched stops at an early end', () => {
    const p = new Person();
    p.sweepstakes.effectiveEndAt = ct('2027-05-16');
    p.facts.subscriberListUploadedAt = ct('2027-05-17');
    p.monthly('explorer', '2027-04-15', { charges: 2 }); // Apr 15 – May 15, May 15 – Jun 15
    p.settings.month_credit_rule = 'every_paid_month_touched';
    expect(byMonth(p.entries(ct('2027-05-23')), 'monthly')).toEqual({ [APR]: 10, [MAY]: 10 });
  });

  it('T29 with an early end, VIP and "ended" are judged against the early end', () => {
    const p = new Person();
    p.sweepstakes.effectiveEndAt = ct('2027-05-16');
    p.vip();
    p.facts.subscriberListUploadedAt = ct('2027-05-17');
    const m = p.monthly('explorer', '2027-04-01', { charges: 2 });
    p.renewalOff(m.membership, '2027-06-01'); // ends after the early end
    expect(p.entries(ct('2027-05-23'))).toMatchObject({ total: 40, vip: { state: 'kept' } });
  });

  it('fix_after_end_counts = false still counts a held checkout approved after the end', () => {
    const p = new Person();
    const m = p.monthly('patron', '2027-06-30', { time: '23:50:00', charges: 1 });
    m.charges[0]!.approvedAt = ct('2027-07-01', '09:00:00');
    p.settings.fix_after_end_counts = false;
    expect(p.entries().total).toBe(25);
  });

  it('retention_model = all_or_nothing_on_deadline applies only after the end, listing what it removed', () => {
    const p = new Person();
    const m = p.monthly('ambassador', '2027-04-15', { charges: 2 });
    p.renewalOff(m.membership, '2027-06-15');
    p.settings.retention_model = 'all_or_nothing_on_deadline';
    expect(p.entries(ct('2027-06-20')).total).toBe(100);
    const r = p.entries();
    expect(r.total).toBe(0);
    expect(r.removed.map((x) => `${x.month}:${x.reason}`)).toEqual([
      `${APR}:not_kept`,
      `${MAY}:not_kept`,
    ]);
  });
});
