/**
 * M4.1 NSC export (REQ-EXP-1…7, T50): the golden file (byte-exact), formats, CSV-injection
 * safety, the population rule, refusals before the close / while not final / while results from
 * older settings are recalculated, re-exports of the frozen results, the record and audit row (no
 * personal data), bad stored data, and the encrypted ZIP. Synthetic data only.
 */
import { randomBytes } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { TextWriter, Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  adminAuditLog,
  entryRuns,
  exports,
  members,
  memberships,
  outbox,
  payments,
  ruleSettings,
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
import { encryptedZip, forReading, phonePassword } from '../../src/domain/export/encrypt';
import {
  buildNscFiles,
  createNscExport,
  csvCell,
  ExportRefusedError,
  listExports,
  type ExportDeps,
} from '../../src/domain/export/nsc';
import { planVariant } from '../../src/domain/plans';
import { FieldCipher } from '../../src/lib/crypto';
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
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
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

const refusal = (p: Promise<unknown>) => p.then(() => null).catch((e: unknown) => e);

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
  'member_id,tier,early_bird\r\n';

describe('the NSC file (REQ-EXP-1…5)', () => {
  it('golden file: byte-exact rows sorted by last name, US date and phone formats, ZIPs as stored', async () => {
    const a = await join(ana);
    const b = await join(ben, { tier: 'patron', period: 'annual' });
    await closeAndFinalize();
    const file = await createNscExport(deps, q2.id, 'admin:test');
    expect(file.csv).toBe(
      HEADER +
        `Ben,Alpha,"5 Oak Ave, Apt 2",Boston,MA,02110,ben.alpha@example.com,(617) 555-0142,03/04/1979,100,${b},patron,no\r\n` +
        `Ana,Zeta,12 Elm St,Springfield,IL,62704-1234,ana.zeta@example.com,(217) 555-0101,01/02/1990,10,${a},explorer,no\r\n`,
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
    const out = await join({ email: 'dq@example.com', firstName: 'Dee', lastName: 'Queue' });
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
      'member_id,first_name,last_name,status,total_entries,early_bird,in_nsc_file,reason,possible_duplicate',
    );
    expect(report).toContain(`${late},Lee,Late,final,0,no,no,no entries,`);
    expect(report).toContain(`${out},Dee,Queue,ineligible,0,no,no,ineligible,`);
    expect(report).toContain(`${a},Ana,Zeta,final,10,no,yes,,`);
    expect(file.reportCsv).not.toMatch(/555|\/19|Elm St/); // no phone, DOB or address
  });

  it('flags possible duplicate people (same name and date of birth) in the internal report (Q10)', async () => {
    const one = await join(ana);
    const two = await join({ ...ana, email: 'ana.second@example.com', firstName: ' ana ' });
    const other = await join({ ...ana, email: 'ana.third@example.com', dob: '1991-01-02' });
    await closeAndFinalize();
    const report = (await createNscExport(deps, q2.id, 'admin:test')).reportCsv;
    expect(report).toContain(`${one},Ana,Zeta,final,10,no,yes,,yes`);
    expect(report).toContain(`${two}, ana ,Zeta,final,10,no,yes,,yes`);
    expect(report).toContain(`${other},Ana,Zeta,final,10,no,yes,,\r\n`);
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
    expect(csvCell('＝SUM(1)')).toBe("'＝SUM(1)");
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(350)).toBe('350');
  });

  it('a rehearsal before the July 1 list says Early Bird "pending", never "no" next to doubled entries (MT4-01)', async () => {
    const { id } = await insertMember(t.db, { FIELD_ENCRYPTION_KEYS: fieldKeys } as never, ana);
    const [member] = await t.db.select().from(members).where(eq(members.id, id));
    const out = buildNscFiles(
      [{ member: member!, status: 'provisional', total: 100, vipState: 'pending', tier: 'patron' }],
      { includeZero: false, perPersonCap: 350, fieldKeys, rehearsal: true },
    );
    expect(out.csv.split('\r\n')[1]).toMatch(/,100,[0-9a-f-]{36},patron,pending$/);
    expect(out.reportCsv).toContain(`${id},Ana,Zeta,provisional,100,pending,yes,,`);
  });

  it('includes members with 0 entries when the setting says so, recalculating results made with the old setting first', async () => {
    await join(ana);
    const late = await join(
      { email: 'late.joiner@example.com', firstName: 'Lee', lastName: 'Late' },
      { joined: '2027-07-02' },
    );
    await closeAndFinalize();
    // Changed in SQL after the results were final: they are stale until recalculated.
    await t.db
      .update(ruleSettings)
      .set({ value: true })
      .where(
        and(
          eq(ruleSettings.sweepstakesId, q2.id),
          eq(ruleSettings.key, 'export_include_zero_entries'),
        ),
      );
    const file = await createNscExport(deps, q2.id, 'admin:test');
    expect(file.rowCount).toBe(2);
    expect(file.csv).toContain(`,0,${late},,no\r\n`);
    const [run] = await t.db
      .select()
      .from(entryRuns)
      .where(eq(entryRuns.memberId, late))
      .orderBy(desc(entryRuns.computedAt), desc(entryRuns.createdAt))
      .limit(1);
    expect(run!.settings).toMatchObject({ export_include_zero_entries: true });
  });

  it('first export: recorded and audited without personal data; the drawing is frozen', async () => {
    const a = await join(ana);
    await join(ben);
    await closeAndFinalize();
    const first = await createNscExport(deps, q2.id, 'admin:elena');
    const history = await listExports(t.db, q2.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      createdBy: 'admin:elena',
      rowCount: 2,
      sha256: first.sha256,
    });
    const audit = await t.db.select().from(adminAuditLog);
    expect(audit.map((x) => x.action)).toEqual(['export.create']);
    expect(JSON.stringify(audit)).not.toMatch(/example\.com|Zeta|555/);
    expect((await recomputeEntries(deps, q2, a)).outcome).toBe('frozen');
  });
});

describe('re-exports read the frozen results', () => {
  it('the same bytes after the next drawing has new members and pending work (review M1)', async () => {
    await join(ana);
    await closeAndFinalize();
    const first = await createNscExport(deps, q2.id, 'admin:test');
    clock.set(ct('2027-07-09', '10:00:00'));
    const newcomer = await join(ben, { joined: '2027-07-09' }); // no run for the frozen Q2
    await markEntriesDirty(t.db, newcomer);
    await t.db.update(outbox).set({ nextAttemptAt: ct('2027-07-10') }); // still waiting
    const again = await createNscExport(deps, q2.id, 'admin:test');
    expect(again.csv).toBe(first.csv);
    expect(again.sameAsFirst).toBe(true);
    expect((await listExports(t.db, q2.id)).map((h) => h.sha256)).toEqual([
      first.sha256,
      first.sha256,
    ]);
  });

  it("a member's later contact change gives a new file, flagged as different", async () => {
    const a = await join(ana);
    await closeAndFinalize();
    await createNscExport(deps, q2.id, 'admin:test');
    await t.db.update(members).set({ city: 'Chicago' }).where(eq(members.id, a));
    const again = await createNscExport(deps, q2.id, 'admin:test');
    expect(again.sameAsFirst).toBe(false);
    expect(again.csv).toContain(',Chicago,');
  });
});

describe('refusals (REQ-EXP-7)', () => {
  it('before the close (Jul 8, 2027 00:00 CT): TOO_EARLY, nothing recorded', async () => {
    await join(ana);
    clock.set(ct('2027-07-07', '23:59:59'));
    const error = await refusal(createNscExport(deps, q2.id, 'admin:test'));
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

  it('a member of this drawing never worked (membership, no result): NOT_FINAL', async () => {
    await join(ana);
    await closeAndFinalize();
    const unworked = await join(ben); // joined Apr 1, no job worked, no run
    await t.db
      .update(outbox)
      .set({ doneAt: ct('2027-07-08') })
      .where(eq(outbox.type, 'entries.recompute'));
    const error = await refusal(createNscExport(deps, q2.id, 'admin:test'));
    expect(error).toMatchObject({ code: 'NOT_FINAL' });
    expect(String(error)).not.toContain(unworked);
  });

  it("a recalculation of this drawing's member still waiting: JOBS_PENDING; one that keeps failing also ALERTs", async () => {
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
    expect(console.error).not.toHaveBeenCalled();
    await t.db
      .update(outbox)
      .set({ attempts: 3, lastError: 'boom' })
      .where(eq(outbox.type, 'entries.recompute'));
    const error = await refusal(createNscExport(deps, q2.id, 'admin:test'));
    expect(error).toMatchObject({ code: 'JOBS_PENDING' });
    expect(String(error)).toContain('after an error');
    expect(String(vi.mocked(console.error).mock.calls.flat())).toContain(
      'ALERT: entry recalculations keep failing',
    );
  });

  it("another drawing's waiting work doesn't hold up this export", async () => {
    await join(ana);
    await closeAndFinalize();
    const nextDrawing = await join(ben, { joined: '2027-07-07' }); // after Q2's end
    await markEntriesDirty(t.db, nextDrawing);
    await t.db
      .update(outbox)
      .set({ nextAttemptAt: ct('2027-07-09') })
      .where(eq(outbox.type, 'entries.recompute'));
    expect((await createNscExport(deps, q2.id, 'admin:test')).rowCount).toBe(1);
  });

  it('a stored phone the file cannot use: BAD_DATA naming the member id only, nothing recorded', async () => {
    const a = await join(ana);
    await closeAndFinalize();
    await t.db
      .update(members)
      .set({ phoneEnc: new FieldCipher(fieldKeys).encrypt('5550101', 'members.phone') })
      .where(eq(members.id, a));
    const error = await refusal(createNscExport(deps, q2.id, 'admin:test'));
    expect(error).toMatchObject({ code: 'BAD_DATA' });
    expect(String(error)).toContain(a);
    expect(String(error)).not.toContain('5550101');
    expect(await t.db.select().from(exports)).toHaveLength(0);
  });

  it('a total above the per-person cap stops the export (never sent to NSC)', async () => {
    const a = await join(ana);
    await closeAndFinalize();
    const [run] = await t.db
      .select()
      .from(entryRuns)
      .where(eq(entryRuns.memberId, a))
      .orderBy(desc(entryRuns.computedAt))
      .limit(1);
    await t.db.insert(entryRuns).values({
      ...run!,
      id: undefined,
      total: 351,
      computedAt: ct('2027-07-08', '02:00:00'),
      createdAt: undefined,
    });
    await expect(createNscExport(deps, q2.id, 'admin:test')).rejects.toThrow(/per-person cap/);
    expect(await t.db.select().from(exports)).toHaveLength(0);
  });

  it('an unknown sweepstakes: NOT_FOUND', async () => {
    await expect(
      createNscExport(deps, '00000000-0000-4000-8000-000000000000', 'admin:test'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('the encrypted transfer file (REQ-EXP-6, decision 5)', () => {
  it('a phone-readable password: 20 characters, no 0/O or 1/I/L, shown in groups of 4', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = phonePassword();
      expect(p).toMatch(/^[A-HJKMNP-Z2-9]{20}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(50);
    expect(forReading('K7QM3XTP9RHCWN4E2VAJ')).toBe('K7QM 3XTP 9RHC WN4E 2VAJ');
  });

  it('an AES-256 ZIP (not ZipCrypto) that opens only with the password and hides the content', async () => {
    const csv = `${HEADER}Ana,Zeta,12 Elm St\r\n`;
    const password = phonePassword();
    const zip = await encryptedZip('nsc-q2-2027.csv', csv, password);
    expect(Buffer.from(zip).includes(Buffer.from('first_name'))).toBe(false);
    const reader = new ZipReader(new Uint8ArrayReader(zip));
    const entry = (await reader.getEntries())[0] as FileEntry;
    expect(entry.filename).toBe('nsc-q2-2027.csv');
    expect(entry.encrypted).toBe(true);
    expect(entry.zipCrypto).toBe(false);
    expect(entry.extraFieldAES?.strength).toBe(3);
    expect(await entry.getData(new TextWriter(), { password })).toBe(csv);
    await expect(entry.getData(new TextWriter(), { password: phonePassword() })).rejects.toThrow();
    await reader.close();
    await expect(encryptedZip('x.csv', csv, 'short')).rejects.toThrow(/too short/);
  });
});
