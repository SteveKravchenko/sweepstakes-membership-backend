/**
 * The alert email (Q20; default: an email to Elena + the developer). Every ALERT the code raises
 * goes through the logger; this module keeps each one in app.alerts (already masked: ids and
 * counts, no personal data), and the email cron sends at most one email an hour that lists the
 * new ones, grouped by kind with how often and when. Each email takes ALL the waiting alerts, so a
 * flood of one kind never holds back another (review of D92). Nobody has to watch the server
 * logs; the admin page lists the same alerts (Payment checks).
 *
 * Capture is per server instance: alerts wait in memory and are written at the end of the request
 * or cron run that raised them (the middleware in create-app.ts), never during it, so a failing
 * database write can't break the request. An alert raised after the answer was sent waits for the
 * next request of the same instance.
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { AppConfig } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { alerts, outbox } from '../../db/schema.js';
import { renderAlertDigest, type RenderedEmail } from '../../integrations/mail/templates.js';
import { log, onAlert, type AlertRecord } from '../../lib/log.js';

/** Alerts kept in memory per instance before the next write (a storm can't fill the memory). */
const MAX_PENDING = 500;
/** Kinds listed in one email (each with its count, oldest first); the rest are counted. */
const KINDS_PER_EMAIL = 50;
/** Stored alerts are deleted after this many days (they hold ids, never personal data). */
export const ALERT_RETENTION_DAYS = 90;
const HOUR_MS = 60 * 60_000;

const pending: AlertRecord[] = [];
let dropped = 0;
let installed = false;

/** Starts keeping ALERTs (once per process; createApp calls it). */
export function installAlertCapture(): void {
  if (installed) return;
  installed = true;
  onAlert((alert) => {
    if (pending.length < MAX_PENDING) pending.push(alert);
    else dropped += 1;
  });
}

/** Writes the alerts raised so far in this instance. Never throws. */
export async function flushAlerts(db: Db): Promise<number> {
  if (pending.length === 0 && dropped === 0) return 0;
  const batch = pending.splice(0, pending.length);
  if (dropped > 0) {
    batch.push({
      message: 'more alerts than could be kept: some were only logged',
      context: { dropped },
      at: new Date(),
    });
    dropped = 0;
  }
  try {
    await db.insert(alerts).values(
      batch.map((a) => ({
        message: a.message.slice(0, 500),
        context: a.context,
        createdAt: a.at,
      })),
    );
    return batch.length;
  } catch (error) {
    // Not an ALERT itself: that would loop. The log lines of the alerts exist anyway.
    log.warn('alerts could not be stored', { error, count: batch.length });
    return 0;
  }
}

/** Who gets the alert email: ALERT_EMAIL_TO; in production without it, WAITLIST_NOTICE_TO. */
export function alertRecipients(config: AppConfig): string | null {
  if (config.ALERT_EMAIL_TO) return config.ALERT_EMAIL_TO;
  return config.APP_ENV === 'production' ? (config.WAITLIST_NOTICE_TO ?? null) : null;
}

/** The dedupe key of the alert email of one UTC clock hour. */
const hourKey = (at: Date) => `email.alert_digest:${at.toISOString().slice(0, 13)}`;

/**
 * Called by the email cron every 5 minutes: when alerts are waiting and no alert email went out
 * in the last 60 minutes, queues one email for ALL of them (they are marked with this time, and
 * the email lists exactly those). Returns true when an email was queued.
 */
export async function queueAlertDigest(db: Db, config: AppConfig, now: Date): Promise<boolean> {
  if (!alertRecipients(config)) return false;
  return db.transaction(async (tx) => {
    const [waiting] = await tx
      .select({ id: alerts.id })
      .from(alerts)
      .where(isNull(alerts.queuedAt))
      .limit(1);
    if (!waiting) return false;
    // The previous clock hour's email, if it was queued less than 60 minutes ago (at most one an
    // hour, not one per clock hour). Found by its unique key, so no scan of the outbox.
    const [recent] = await tx
      .select({ id: outbox.id })
      .from(outbox)
      .where(
        and(
          eq(outbox.dedupeKey, hourKey(new Date(now.getTime() - HOUR_MS))),
          sql`(${outbox.payload}->>'queuedAt')::timestamptz > ${new Date(now.getTime() - HOUR_MS).toISOString()}::timestamptz`,
        ),
      );
    if (recent) return false;
    const [job] = await tx
      .insert(outbox)
      .values({
        type: 'email.alert_digest',
        payload: { queuedAt: now.toISOString() },
        dedupeKey: hourKey(now),
      })
      .onConflictDoNothing()
      .returning({ id: outbox.id });
    if (!job) return false;
    await tx.update(alerts).set({ queuedAt: now }).where(isNull(alerts.queuedAt));
    return true;
  });
}

const ctTime = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** Compact, single-line details of an alert (ids and counts); never more than 300 characters. */
function details(context: unknown): string {
  if (!context || typeof context !== 'object' || Object.keys(context).length === 0) return '';
  const text = JSON.stringify(context);
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/**
 * The alert email of one queued job: the alerts marked with its time, grouped by kind in the
 * database (count, first and last time, the latest details). Null when nothing is left.
 */
export async function buildAlertDigest(
  db: Db,
  config: AppConfig,
  queuedAt: Date,
): Promise<{ to: string; email: RenderedEmail } | null> {
  const to = alertRecipients(config);
  if (!to || Number.isNaN(queuedAt.getTime())) return null;
  const mine = eq(alerts.queuedAt, queuedAt);
  const [totals] = await db
    .select({
      total: sql<number>`count(*)::int`,
      kinds: sql<number>`count(distinct ${alerts.message})::int`,
    })
    .from(alerts)
    .where(mine);
  if (!totals?.total) return null;
  const first = sql`min(${alerts.createdAt})`.mapWith(alerts.createdAt);
  const groups = await db
    .select({
      message: alerts.message,
      count: sql<number>`count(*)::int`,
      first,
      last: sql`max(${alerts.createdAt})`.mapWith(alerts.createdAt),
      latest: sql`(array_agg(${alerts.context} order by ${alerts.createdAt} desc))[1]`.mapWith(
        alerts.context,
      ),
    })
    .from(alerts)
    .where(mine)
    .groupBy(alerts.message)
    .orderBy(asc(first), asc(alerts.message))
    .limit(KINDS_PER_EMAIL);
  const lines = groups.map((g) => {
    const detail = details(g.latest);
    const when =
      g.count === 1
        ? ctTime.format(g.first)
        : `${g.count} times, ${ctTime.format(g.first)} to ${ctTime.format(g.last)}`;
    return `${g.message} (${when}${detail ? `; ${detail}` : ''})`;
  });
  return {
    to,
    email: renderAlertDigest({
      environment: config.APP_ENV,
      total: totals.total,
      lines,
      moreKinds: Math.max(0, totals.kinds - groups.length),
      adminUrl: config.ADMIN_HOST ? `https://${config.ADMIN_HOST}/admin/payments` : null,
    }),
  };
}

/** Nightly: alerts older than ALERT_RETENTION_DAYS are deleted (review of D92, L6). */
export async function purgeOldAlerts(db: Db, now: Date): Promise<number> {
  const deleted = await db
    .delete(alerts)
    .where(
      sql`${alerts.createdAt} < ${now.toISOString()}::timestamptz - make_interval(days => ${ALERT_RETENTION_DAYS})`,
    )
    .returning({ id: alerts.id });
  return deleted.length;
}
