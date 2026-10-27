/**
 * EntryHistory (M3.3, REQ-DASH-4, D39, D64): the member's entries for the current drawing, from
 * the stored ledger (never computed in the page): each paid month, the Early Bird part, the
 * annual bonus, limits, entries not counted and why, and (shown apart, never counted) the
 * entries still to come if the member stays.
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 560
 */
import { addPropertyControls, ControlType } from 'framer';
import { accountMessage, formatMonth, REMOVED_REASON_LABELS, type Entries } from './VfgCore.tsx';
import {
  ENTRIES_PATH,
  isDesignMode,
  makeStyles,
  Notice,
  serverControls,
  styleControls,
  useApiBase,
  useMemberData,
  type ServerProps,
  type StyleProps,
} from './VfgUi.tsx';

interface Props extends ServerProps, StyleProps {
  loginPath?: string;
  showUpcoming?: boolean;
  showRemoved?: boolean;
  dividerColor?: string;
}

export interface EntryRow {
  key: string;
  title: string;
  detail: string;
  amount: string;
  kind: 'counted' | 'removed' | 'upcoming';
}

const n = (value: number) => value.toLocaleString('en-US');
const signed = (value: number) => (value < 0 ? `−${n(-value)}` : `+${n(value)}`);

/** The rows of the entry history, in the order the page shows them. */
export function entryRows(e: Entries): EntryRow[] {
  const rows: EntryRow[] = e.months.map((m) => ({
    key: `m-${m.month}`,
    title: formatMonth(m.month),
    detail: [
      m.tierName,
      m.earlyBird > 0
        ? `${n(m.entries)} + ${n(m.earlyBird)} Early Bird${m.earlyBirdKept ? ' (kept)' : ''}`
        : null,
    ]
      .filter(Boolean)
      .join(' · '),
    amount: n(m.entries + m.earlyBird),
    kind: 'counted',
  }));
  if (e.bonus) {
    rows.push({
      key: 'bonus',
      title: 'Annual bonus',
      detail: e.bonus.tierName ?? '',
      amount: n(e.bonus.entries),
      kind: 'counted',
    });
  }
  e.adjustments.forEach((a, i) =>
    rows.push({
      key: `adj-${i}`,
      title: 'Correction',
      detail: '',
      amount: signed(a),
      kind: 'counted',
    }),
  );
  if (e.capAdjustment && e.capAdjustment.amount !== 0) {
    rows.push({
      key: 'cap',
      title:
        e.capAdjustment.limit === 'per_person_cap'
          ? 'Limit of entries per person'
          : e.capAdjustment.limit === 'plan_maximum'
            ? 'Plan maximum'
            : 'Correction',
      detail: '',
      amount: signed(e.capAdjustment.amount),
      kind: 'counted',
    });
  }
  e.removed.forEach((r, i) =>
    rows.push({
      key: `rm-${i}`,
      title: r.month
        ? formatMonth(r.month)
        : r.source === 'annual_bonus'
          ? 'Annual bonus'
          : 'Entries',
      detail: `Not counted: ${REMOVED_REASON_LABELS[r.reason] ?? r.reason}`,
      amount: n(r.entries),
      kind: 'removed',
    }),
  );
  e.upcoming.forEach((u, i) =>
    rows.push({
      key: `up-${i}`,
      title: formatMonth(u.month),
      detail: 'Still to come if you stay a member',
      amount: n(u.entries + u.earlyBird),
      kind: 'upcoming',
    }),
  );
  return rows;
}

const SAMPLE: Entries = {
  sweepstakes: {
    code: 'q2-2027',
    name: 'Q2 2027 Sweepstakes',
    drawDate: '2027-07-14',
    lastDay: '2027-06-30',
  },
  status: 'provisional',
  total: 100,
  computedAt: null,
  months: [
    {
      month: '2027-04',
      tierCode: 'patron',
      tierName: 'Patron',
      entries: 25,
      earlyBird: 25,
      earlyBirdKept: false,
    },
    {
      month: '2027-05',
      tierCode: 'patron',
      tierName: 'Patron',
      entries: 25,
      earlyBird: 25,
      earlyBirdKept: false,
    },
  ],
  bonus: null,
  adjustments: [],
  capAdjustment: null,
  upcoming: [
    { month: '2027-06', tierCode: 'patron', entries: 25, earlyBird: 25, source: 'monthly' },
  ],
  stillToCome: 50,
  removed: [],
  vip: {
    state: 'pending',
    verified: true,
    atRisk: false,
    lostReason: null,
    message:
      'Early Bird VIP: your monthly entries are doubled while you stay subscribed and a member through June 30.',
  },
};

export default function EntryHistory(props: Props) {
  const {
    loginPath = '/login',
    showUpcoming = true,
    showRemoved = true,
    dividerColor = '#EAECF0',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const loaded = useMemberData<{ entries: Entries }>(base, ENTRIES_PATH, loginPath);

  if (!design && loaded.state === 'error') {
    return (
      <Notice s={s} tone="error">
        {accountMessage(loaded.error)}
      </Notice>
    );
  }
  if (!design && loaded.state === 'loading') return <p style={s.muted}>Loading your entries…</p>;
  const e = design ? SAMPLE : loaded.state === 'ready' ? loaded.data.entries : SAMPLE;
  const rows = entryRows(e).filter(
    (r) => (showUpcoming || r.kind !== 'upcoming') && (showRemoved || r.kind !== 'removed'),
  );

  return (
    <div style={s.root}>
      <p style={{ ...s.heading, fontSize: '1.125em' }}>
        {n(e.total)} entries in the {e.sweepstakes.name}
        {e.status === 'final'
          ? ''
          : e.status === 'ineligible'
            ? ' (not eligible for this drawing)'
            : ' (provisional until the drawing closes)'}
      </p>
      {e.vip.message ? (
        <Notice s={s} tone={e.vip.state === 'lost' ? 'error' : 'info'}>
          {e.vip.message}
        </Notice>
      ) : null}
      {rows.length === 0 ? (
        <p style={s.muted}>
          No entries yet. Entries start with your first paid month from April 1, 2027.
        </p>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {rows.map((row) => (
            <li
              key={row.key}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: s.gap,
                padding: '12px 0',
                borderBottom: `1px solid ${dividerColor}`,
                opacity: row.kind === 'counted' ? 1 : 0.6,
              }}
            >
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <span>{row.title}</span>
                {row.detail ? <span style={s.muted}>{row.detail}</span> : null}
              </span>
              <span
                style={{
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                  textDecoration: row.kind === 'removed' ? 'line-through' : undefined,
                }}
              >
                {row.amount}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

addPropertyControls(EntryHistory, {
  ...serverControls,
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  showUpcoming: { type: ControlType.Boolean, title: 'Still to come', defaultValue: true },
  showRemoved: { type: ControlType.Boolean, title: 'Not counted', defaultValue: true },
  dividerColor: { type: ControlType.Color, title: 'Dividers', defaultValue: '#EAECF0' },
  ...styleControls,
});
