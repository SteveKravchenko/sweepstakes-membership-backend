/**
 * Runs due jobs from the outbox (the retry queue). Today: `arb.create` (D36). Emails (M3) and
 * email-tool calls (M2.6) add their handlers here; until then their rows just wait.
 *
 * Locally, `pnpm dev` runs this every 30 s (server.ts). In production a cron route will call
 * it (M2.5). Safe to run twice at once: each job is claimed with a conditional update, and the
 * claim counts as a lease until JOB_LEASE_MS has passed.
 */
import { and, eq, gte, inArray, isNull, lt, lte, notLike, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { outbox } from '../db/schema';
import {
  ARB_UNKNOWN_DELAY_MS,
  PROFILE_NOT_READY,
  runArbCreateJob,
  type ArbCreatePayload,
  type ArbJobResult,
} from '../domain/billing/recurring';
import type { PaymentGateway } from '../integrations/authorizenet/gateway';
import { log } from '../lib/log';
import type { Clock } from '../lib/time';

export interface JobDeps {
  db: Db;
  clock: Clock;
  gateway: PaymentGateway;
}

/**
 * A claimed job isn't picked up again for this long. It covers a worker that dies mid-call,
 * so it is as long as the wait after an unknown outcome.
 */
export const JOB_LEASE_MS = ARB_UNKNOWN_DELAY_MS;
/** Wait before retry n (n = attempts so far): 1 min … 12 h, about 22 hours in all. */
const RETRY_DELAYS_MS = [1, 2, 5, 15, 30, 60, 180, 360, 720].map((minutes) => minutes * 60_000);
/** After this many runs a job stops and raises an ALERT for a human. */
export const MAX_JOB_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

const HANDLED_TYPES = ['arb.create'];

type Job = typeof outbox.$inferSelect;

export interface JobRunSummary {
  done: number;
  retried: number;
  gaveUp: number;
}

export async function runDueJobs(deps: JobDeps, limit = 10): Promise<JobRunSummary> {
  await alertCrashedFinalRuns(deps);
  const now = deps.clock.now();
  const due = await deps.db
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        inArray(outbox.type, HANDLED_TYPES),
        isNull(outbox.doneAt),
        lte(outbox.nextAttemptAt, now),
        lt(outbox.attempts, MAX_JOB_ATTEMPTS),
      ),
    )
    .orderBy(outbox.nextAttemptAt)
    .limit(limit);

  const summary: JobRunSummary = { done: 0, retried: 0, gaveUp: 0 };
  for (const { id } of due) {
    const job = await claim(deps, id);
    if (!job) continue; // another worker has it
    const result = await runJob(deps, job);
    const kind = await settle(deps, job, result);
    if (kind) summary[kind] += 1;
  }
  return summary;
}

/** This worker's claim: the job id plus the attempt count it set (the lease token). */
const owned = (job: Job) => and(eq(outbox.id, job.id), eq(outbox.attempts, job.attempts));

/** Takes a due job, or returns null if another worker took it first. */
async function claim(deps: JobDeps, id: string): Promise<Job | null> {
  // The lease runs from now, not from the start of the batch.
  const now = deps.clock.now();
  const [job] = await deps.db
    .update(outbox)
    .set({
      attempts: sql`${outbox.attempts} + 1`,
      nextAttemptAt: new Date(now.getTime() + JOB_LEASE_MS),
    })
    .where(
      and(
        eq(outbox.id, id),
        isNull(outbox.doneAt),
        lte(outbox.nextAttemptAt, now),
        lt(outbox.attempts, MAX_JOB_ATTEMPTS),
      ),
    )
    .returning();
  return job ?? null;
}

/** Extends the claim if this worker still holds it (no other worker re-claimed the job). */
async function keepClaim(deps: JobDeps, job: Job): Promise<boolean> {
  const [row] = await deps.db
    .update(outbox)
    .set({ nextAttemptAt: new Date(deps.clock.now().getTime() + JOB_LEASE_MS) })
    .where(and(owned(job), isNull(outbox.doneAt)))
    .returning({ id: outbox.id });
  return Boolean(row);
}

/**
 * A worker that died on a job's last run leaves it at the maximum count, never picked up
 * again: raise the ALERT it would have raised.
 */
async function alertCrashedFinalRuns(deps: JobDeps): Promise<void> {
  const crashed = await deps.db
    .update(outbox)
    .set({ lastError: 'gave up: CRASHED' })
    .where(
      and(
        inArray(outbox.type, HANDLED_TYPES),
        isNull(outbox.doneAt),
        gte(outbox.attempts, MAX_JOB_ATTEMPTS),
        lte(outbox.nextAttemptAt, deps.clock.now()),
        or(isNull(outbox.lastError), notLike(outbox.lastError, 'gave up:%')),
      ),
    )
    .returning({ id: outbox.id, payload: outbox.payload });
  for (const job of crashed) {
    log.error('ALERT: recurring billing could not be set up', {
      jobId: job.id,
      membershipId: (job.payload as ArbCreatePayload).membershipId,
      code: 'CRASHED',
    });
  }
}

async function runJob(deps: JobDeps, job: Job): Promise<ArbJobResult> {
  try {
    return await runArbCreateJob(deps, job.payload as ArbCreatePayload, {
      keepClaim: () => keepClaim(deps, job),
    });
  } catch (error) {
    // Unexpected (e.g. a database error after the gateway answered): the subscription may
    // exist, so wait as after an unknown outcome.
    log.error('Job failed', { jobId: job.id, type: job.type, error });
    return { kind: 'retry', code: 'ERROR', mayExist: true };
  }
}

/** Records the result. `attempts` doubles as the lease token: a stale worker writes nothing. */
async function settle(
  deps: JobDeps,
  job: Job,
  result: ArbJobResult,
): Promise<keyof JobRunSummary | null> {
  const payload = job.payload as ArbCreatePayload;
  const fields = { jobId: job.id, membershipId: payload.membershipId, attempts: job.attempts };
  const now = deps.clock.now();
  const mine = owned(job);

  if (result.kind === 'lost') {
    log.warn('Job taken over by another worker; nothing done', fields);
    return null;
  }

  if (result.kind === 'done') {
    await deps.db.update(outbox).set({ doneAt: now, lastError: null }).where(mine);
    log.info(result.subscriptionId ? 'Recurring billing set up' : 'Recurring billing not needed', {
      ...fields,
      subscriptionId: result.subscriptionId,
      note: result.note,
    });
    return 'done';
  }

  if (result.kind === 'give_up' || job.attempts >= MAX_JOB_ATTEMPTS) {
    await deps.db
      .update(outbox)
      .set({ attempts: MAX_JOB_ATTEMPTS, lastError: `gave up: ${result.code}` })
      .where(mine);
    log.error('ALERT: recurring billing could not be set up', {
      ...fields,
      code: result.code,
      subscriptionId: result.kind === 'give_up' ? result.subscriptionId : undefined,
    });
    return 'gaveUp';
  }

  const backoff = RETRY_DELAYS_MS[job.attempts - 1]!;
  const delay = result.mayExist ? Math.max(backoff, ARB_UNKNOWN_DELAY_MS) : backoff;
  const nextAttemptAt = new Date(now.getTime() + delay);
  await deps.db
    .update(outbox)
    .set({
      nextAttemptAt,
      lastError: result.code,
      payload: { ...payload, checkExistingFirst: payload.checkExistingFirst || result.mayExist },
    })
    .where(mine);
  log.warn(
    result.code === PROFILE_NOT_READY
      ? 'Recurring billing not ready yet; will retry'
      : 'Recurring billing setup failed; will retry',
    { ...fields, code: result.code, nextAttemptAt: nextAttemptAt.toISOString() },
  );
  return 'retried';
}
