/**
 * Staging test tool (M3): a demo member for the member pages. Real payments start Apr 1, 2027,
 * so without it every staging dashboard shows 0 entries. The member is paid from the first
 * enrollment day of the sweepstakes up to `asOf` (monthly: one charge per due date; annual: one
 * charge), optionally with an Early Bird sign-up, and gets an entry run computed as of `asOf`
 * noon CT. The ledger never moves a run back in time, so the numbers stay.
 *
 * No card, no Authorize.Net call, no email queued for the member. Fictional data only; mounted
 * only where the staging test pages are (routes/dev.ts). The tester logs in with "Forgot password"
 * and the test mailbox.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { AppConfig } from '../config/env.js';
import type { Db } from '../db/client.js';
import { findTier } from '../db/queries/catalog.js';
import {
  members,
  memberships,
  payments,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../db/schema.js';
import { dueDate } from '../domain/billing/schedule.js';
import { emailLookupHmac, recomputeEntries, type LedgerDeps } from '../domain/entries/ledger.js';
import { normalizeEmail } from '../domain/members/contact.js';
import { planVariant } from '../domain/plans/index.js';
import { FieldCipher } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { log, maskEmail } from '../lib/log.js';
import { addDays, ctDate, ctToInstant, FakeClock } from '../lib/time.js';

export interface DemoMemberInput {
  email: string;
  tier: string;
  period: 'monthly' | 'annual';
  vip: boolean;
  /** 'YYYY-MM-DD': the paid months up to this day exist; the entries are computed as of it. */
  asOf: string;
}

export async function createDemoMember(
  deps: { db: Db; config: AppConfig },
  input: DemoMemberInput,
) {
  const { db, config } = deps;
  const at = ctToInstant(input.asOf, '12:00:00');
  const [s] = await db
    .select()
    .from(sweepstakes)
    .where(
      and(
        sql`${sweepstakes.enrollmentStartAt} <= ${at.toISOString()}::timestamptz`,
        sql`${sweepstakes.drawDate} >= ${input.asOf}::date`,
      ),
    )
    .orderBy(sweepstakes.enrollmentStartAt)
    .limit(1);
  if (!s) {
    throw new ApiError(
      400,
      'VALIDATION',
      'asOf must be between an enrollment start and its draw date (e.g. 2027-04-01 to 2027-07-14)',
      'asOf',
    );
  }
  const tier = await findTier(db, input.tier);
  if (!tier) throw new ApiError(400, 'VALIDATION', 'Unknown plan', 'tier');
  const emailNormalized = normalizeEmail(input.email);
  const [taken] = await db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.emailNormalized, emailNormalized));
  if (taken) {
    throw new ApiError(409, 'MEMBERSHIP_STATE', 'A member with this email already exists.');
  }

  const cipher = new FieldCipher(config.FIELD_ENCRYPTION_KEYS);
  const anchor = ctDate(s.enrollmentStartAt);
  const joinedAt = ctToInstant(anchor, '10:00:00');
  const price = planVariant(tier, input.period).priceCents;
  const charges: { due: string; start: Date; end: Date; approvedAt: Date }[] = [];
  for (let k = 0; ; k += 1) {
    const due = dueDate(anchor, input.period, k);
    if (due > input.asOf) break;
    charges.push({
      due,
      start: k === 0 ? joinedAt : ctToInstant(due),
      end: ctToInstant(dueDate(anchor, input.period, k + 1)),
      approvedAt: k === 0 ? joinedAt : ctToInstant(due, '04:00:00'),
    });
  }
  const last = charges.at(-1)!;

  const memberId = await db.transaction(async (tx) => {
    const [m] = await tx
      .insert(members)
      .values({
        email: input.email.trim(),
        emailNormalized,
        // The join day: the demo's Early Bird match needs a confirmed email.
        emailVerifiedAt: joinedAt,
        firstName: 'Demo',
        lastName: 'Member',
        dobEnc: cipher.encrypt('1985-06-15', 'members.dob'),
        phoneEnc: cipher.encrypt('+15125550188', 'members.phone'),
        addressLine1: '1 Demo St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
      })
      .returning({ id: members.id });
    const id = m!.id;
    const [ms] = await tx
      .insert(memberships)
      .values({
        memberId: id,
        tierCode: tier.code,
        billingPeriod: input.period,
        status: 'active',
        priceCents: price,
        currentPeriodStartAt: last.start,
        currentPeriodEndAt: last.end,
        startedAt: joinedAt,
        billingOwner: 'backend',
        billingAnchorDate: anchor,
        billingCyclesPaid: charges.length,
        nextBillingDate: dueDate(anchor, input.period, charges.length),
      })
      .returning({ id: memberships.id });
    for (const [k, c] of charges.entries()) {
      await tx.insert(payments).values({
        membershipId: ms!.id,
        anetTransactionId: `DEMO-${id.slice(0, 8)}-${k}`,
        kind: k === 0 ? 'initial' : 'recurring',
        status: 'settled',
        amountCents: price,
        periodStartAt: c.start,
        periodEndAt: c.end,
        tierCode: tier.code,
        billingPeriod: input.period,
        dueDate: k === 0 ? null : c.due,
        approvedAt: c.approvedAt,
        submittedAt: c.approvedAt,
        settledAt: c.approvedAt,
      });
    }
    if (input.vip) {
      const signedUpAt = ctToInstant(addDays(ctDate(s.emailPeriodStartAt), 14), '12:00:00');
      const [sub] = await tx
        .insert(waitlistSubscribers)
        .values({
          emailHmac: emailLookupHmac(config.LOOKUP_HMAC_KEY, input.email),
          emailEnc: cipher.encrypt(emailNormalized, 'waitlist_subscribers.email'),
          firstSubscribedAt: signedUpAt,
          status: 'subscribed',
        })
        .onConflictDoNothing()
        .returning({ id: waitlistSubscribers.id });
      if (sub) {
        await tx.insert(waitlistEvents).values({
          subscriberId: sub.id,
          type: 'subscribe',
          source: 'website',
          occurredAt: signedUpAt,
          sourcePage: '/dev/checkout-kit (demo)',
        });
      }
    }
    return id;
  });

  const ledger: LedgerDeps = { db, clock: new FakeClock(at), lookupKey: config.LOOKUP_HMAC_KEY };
  const { result } = await recomputeEntries(ledger, s, memberId);
  log.warn('TEST TOOL: demo member created', { memberId, asOf: input.asOf });
  return {
    member: maskEmail(input.email),
    sweepstakes: s.code,
    tier: tier.code,
    period: input.period,
    vip: input.vip,
    asOf: input.asOf,
    charges: charges.length,
    entries: result ? { status: result.status, total: result.total, vip: result.vip.state } : null,
    next: 'Log in: use "Forgot password" with this email, then open the link in the test mailbox.',
  };
}
