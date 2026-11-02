/**
 * M4.1 NSC export (REQ-EXP-1…7, T50): the golden file (byte-exact), formats, CSV-injection
 * safety, the population rule, refusals before the close / while not final, determinism, the
 * record and audit row (no personal data), the freeze, and the encrypted ZIP. Synthetic data only.
 */
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { TextWriter, Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  adminAuditLog,
  exports,
  members,
  memberships,
  outbox,
  payments,
  subscriberListUploads,
  sweepstakes,
} from '../../src/db/schema';
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  markEntriesDirty,
  processEntryJobs,
  rearmAllEntries,
  recomputeEntries,
} from '../../src/domain/entries/ledger';
import { encryptedZip, phonePassword } from '../../src/domain/export/encrypt';
import {
  createNscExport,
  csvCell,
  ExportRefusedError,
  listExports,
  type ExportDeps,
} from '../../src/domain/export/nsc';
import { planVariant } from '../../src/domain/plans';
import { ctDate, FakeClock } from '../../src/lib/time';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember, type MemberSeed } from '../helpers/factories';

let template: TestDb;
let t: TestDb;
let clock: FakeClock;
let deps: ExportDeps;
let q2: typeof sweepstakes.$inferSelect;
const fieldKeys = [{ version: '1', key: randomBytes(32) }];

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
beforeEach(async () => {
  t = await cloneTestDb(template);
  clock = new FakeClock(ct('2027-04-15', '12:00:00'));
  deps = { db: t.db, clock, lookupKey: randomBytes(32), fieldKeys };
  const [row] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
  q2 = row!;
});
afterEach(async () => {
  await t.pg.close();
});

type Tier = 'explorer' | 'patron' | 'ambassador';

/** A member who joined with one first charge (as the checkout records it). */
async function join(
  seed: MemberSeed,
  opts: { tier?: Tier; period?: 'monthly' | 'annual'; joined?: string } = {},
): Promise<string> {
  const tier = opts.tier ?? 'explorer';
  const period = opts.period ?? 'monthly';
  const joinedAt = ct(opts.joined ?? '2027-04-01', '10:00:00');
  const member = await insertMember(t.db, { FIELD_ENCRYPTION_KEYS: fieldKeys } as never, seed);
  const price = planVariant((await findTier(t.db, tier))!, period).priceCents;
  const first = firstPeriod(joinedAt, period);
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: member.id,
      tierCode: tier,
      billingPeriod: period,
      status: 'active',
      priceCents: price,
      currentPeriodStartAt: joinedAt,
      currentPeriodEndAt: first.end,
      startedAt: joinedAt,
      billingOwner: 'backend',
      billingAnchorDate: ctDate(joinedAt),
      billingCyclesPaid: 1,
      nextBillingDate: first.nextBillingDate,
    })
    .returning({ id: memberships.id });
  await t.db.insert(payments).values({
    membershipId: ms!.id,
    anetTransactionId: `T${member.id.slice(0, 12)}`,
    kind: 'initial',
    status: 'captured',
    amountCents: price,
    periodStartAt: joinedAt,
    periodEndAt: first.end,
    tierCode: tier,
    billingPeriod: period,
    approvedAt: joinedAt,
    submittedAt: joinedAt,
  });
  return member.id;
}

/** After the close with the July 1 list uploaded: every run is final. */
async function closeAndFinalize(at = ct('2027-07-08', '01:30:00')) {
  clock.set(at);
  await t.db.insert(subscriberListUploads).values({
    sweepstakesId: q2.id,
    fileSha256: 'a'.repeat(64),
    rowCount: 0,
    uploadedAt: ct('2027-07-01', '12:00:00'),
    uploadedBy: 'admin:test',
  });
  await rearmAllEntries(t.db);
  await processEntryJobs(deps, {});
}

const ana: MemberSeed = {
  email: 'ana.zeta@example.com',
  firstName: 'Ana',
  lastName: 'Zeta',
  dob: '1990-01-02',
  phone: '+12175550101',
  addressLine1: '12 Elm St',
  city: 'Springfield',
  state: 'IL',
  zip: '62704-1234',
};
const ben: MemberSeed = {
  email: 'ben.alpha@example.com',
  firstName: 'Ben',
  lastName: 'Alpha',
  dob: '1979-03-04',
  phone: '+16175550142',
  addressLine1: '5 Oak Ave, Apt 2',
  city: 'Boston',
  state: 'MA',
  zip: '02110',
};

const HEADER =
  'first_name,last_name,address,city,state,zip,email,telephone,date_of_birth,total_entries,' +
  'member_id,tier,billing_period,early_bird,membership_status\r\n';

describe('the NSC file (REQ-EXP-1…5)', () => {
  it('golden file: byte-exact rows sorted by last name, US date and phone formats, ZIPs as stored', async () => {
    const a = await join(ana);
    const b = await join(ben, { tier: 'patron', period: 'annual' });
    await closeAndFinalize();
    const file = await createNscExport(deps, q2.id, 'admin:test');
    expect(file.csv).toBe(
      HEADER +
        `Ben,Alpha,"5 Oak Ave, Apt 2",Boston,MA,02110,ben.alpha@example.com,(617) 555-0142,03/04/1979,100,${b},patron,annual,no,active\r\n` +
        `Ana,Zeta,12 Elm St,Springfield,IL,62704-1234,ana.zeta@example.com,(217) 555-0101,01/02/1990,10,${a},explorer,monthly,no,active\r\n`,
    );
    expect(file.rowCount).toBe(2);
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(file.sameAsFirst).toBeNull();
  });

  it('only members with entries are in the file; the internal report lists everyone and why (A17, T50)', async () => {
    const a = await join(ana);
    const late = await join(
      { email: 'late.joiner@example.com', firstName: 'Lee', lastName: 'Late' },
      { joined: '2027-07-02' }, // after the period: no entries for Q2
    );
    const out = await join({
      email: 'dq@example.com',
      firstName: 'Dee',
      lastName: 'Queue',
    });
    await t.db
      .update(members)
      .set({
        eligibilityStatus: 'disqualified',
        disqualifiedCode: 'other',
        disqualifiedNote: 'test',
        disqualifiedAt: ct('2027-05-10'),
      })
      .where(eq(members.id, out));
    await insertMember(t.db, { FIELD_ENCRYPTION_KEYS: fieldKeys } as never, {
      email: 'no.membership@example.com',
    }); // a checkout that never paid: no membership, no run, nothing to count
    await closeAndFinalize();
    const file = await createNscExport(deps, q2.id, 'admin:test');
    expect(file.rowCount).toBe(1);
    expect(file.csv).toContain(a);
    expect(file.csv).not.toContain(late);
    expect(file.csv).not.toContain(out);
    const report = file.reportCsv.split('\r\n');
    expect(report[0]).toBe(
      'member_id,first_name,last_name,status,total_entries,early_bird,in_nsc_file,reason',
    );
    expect(report).toContain(`${late},Lee,Late,final,0,no,no,no entries`);
    expect(report).toContain(`${out},Dee,Queue,ineligible,0,no,no,ineligible`);
    expect(report).toContain(`${a},Ana,Zeta,final,10,no,yes,`);
    expect(file.reportCsv).not.toMatch(/555|\/19|Elm St/); // no phone, DOB or address
  });

  it('CSV-injection safe: formula-like cells get an apostrophe, then RFC 4180 quoting (MT4-02)', async () => {
    const id = await join({
      email: 'inject@example.com',
      firstName: '=HYPERLINK("http://x","y")',
      lastName: '-Minus',
      addressLine1: '@Main',
      city: '+Town',
    });
    await closeAndFinalize();
    const file = await createNscExport(deps, q2.id, 'admin:test');
    expect(file.csv).toContain(
      `"'=HYPERLINK(""http://x"",""y"")",'-Minus,'@Main,'+Town,TX,78701,inject@example.com`,
    );
    expect(file.csv).toContain(id);
    expect(csvCell('\tTab')).toBe("'\tTab");
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(350)).toBe('350');
  });

  it('is deterministic: made twice from the same data, same bytes; both recorded and audited without personal data', async () => {
    await join(ana);
    await join(ben);
    await closeAndFinalize();
    const first = await createNscExport(deps, q2.id, 'admin:elena');
    clock.set(ct('2027-07-08', '09:00:00'));
    const second = await createNscExport(deps, q2.id, 'admin:elena');
    expect(second.csv).toBe(first.csv);
    expect(second.sha256).toBe(first.sha256);
    expect(second.sameAsFirst).toBe(true);
    const history = await listExports(t.db, q2.id);
    expect(history.map((h) => h.sha256)).toEqual([first.sha256, first.sha256]);
    expect(history[0]).toMatchObject({ createdBy: 'admin:elena', rowCount: 2 });
    const audit = await t.db.select().from(adminAuditLog);
    expect(audit.map((a) => a.action)).toEqual(['export.create', 'export.create']);
    expect(JSON.stringify(audit)).not.toMatch(/example\.com|Zeta|555/);
  });

  it('freezes the drawing: a later change does not alter the runs NSC received (post_export_policy)', async () => {
    const a = await join(ana);
    await closeAndFinalize();
    await createNscExport(deps, q2.id, 'admin:test');
    const result = await recomputeEntries(deps, q2, a);
    expect(result.outcome).toBe('frozen');
  });
});

describe('refusals (REQ-EXP-7)', () => {
  it('before the close (Jul 8, 2027 00:00 CT): TOO_EARLY, nothing recorded', async () => {
    await join(ana);
    clock.set(ct('2027-07-07', '23:59:59'));
    const error = await createNscExport(deps, q2.id, 'admin:test').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExportRefusedError);
    expect((error as ExportRefusedError).code).toBe('TOO_EARLY');
    expect(await t.db.select().from(exports)).toHaveLength(0);
  });

  it('without the July 1 list the results are not final: NOT_FINAL', async () => {
    await join(ana);
    clock.set(ct('2027-07-08', '01:30:00'));
    await rearmAllEntries(t.db);
    await processEntryJobs(deps, {});
    await expect(createNscExport(deps, q2.id, 'admin:test')).rejects.toMatchObject({
      code: 'NOT_FINAL',
    });
  });

  it('a recalculation still waiting (not due yet): JOBS_PENDING', async () => {
    const a = await join(ana);
    await closeAndFinalize();
    await markEntriesDirty(t.db, a);
    await t.db
      .update(outbox)
      .set({ nextAttemptAt: ct('2027-07-09') })
      .where(eq(outbox.type, 'entries.recompute'));
    await expect(createNscExport(deps, q2.id, 'admin:test')).rejects.toMatchObject({
      code: 'JOBS_PENDING',
    });
  });

  it('an unknown sweepstakes: NOT_FOUND', async () => {
    await expect(
      createNscExport(deps, '00000000-0000-4000-8000-000000000000', 'admin:test'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('the encrypted transfer file (REQ-EXP-6, decision 5)', () => {
  it('a phone-readable password: 5 groups of 4, no 0/O or 1/I/L', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = phonePassword();
      expect(p).toMatch(/^([A-HJKMNP-Z2-9]{4}-){4}[A-HJKMNP-Z2-9]{4}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });

  it('an AES-256 ZIP that opens only with the password and hides the content', async () => {
    const csv = `${HEADER}Ana,Zeta,12 Elm St\r\n`;
    const password = phonePassword();
    const zip = await encryptedZip('nsc-q2-2027.csv', csv, password);
    expect(Buffer.from(zip).includes(Buffer.from('first_name'))).toBe(false);
    const reader = new ZipReader(new Uint8ArrayReader(zip));
    const entry = (await reader.getEntries())[0] as FileEntry;
    expect(entry.filename).toBe('nsc-q2-2027.csv');
    expect(entry.encrypted).toBe(true);
    expect(await entry.getData(new TextWriter(), { password })).toBe(csv);
    await expect(entry.getData(new TextWriter(), { password: phonePassword() })).rejects.toThrow();
    await reader.close();
    await expect(encryptedZip('x.csv', csv, 'short')).rejects.toThrow(/too short/);
  });
});
