/**
 * BillingHistory (M3.3, REQ-DASH-2/4): the member's payments, newest first (account page), or
 * "Your impact, month by month" (dashboard): what was paid each month, net of refunds.
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 560
 */
import { addPropertyControls, ControlType } from 'framer';
import {
  accountMessage,
  formatInstant,
  formatMonth,
  PAYMENT_KIND_LABELS,
  PAYMENT_STATUS_LABELS,
  planLabel,
  type Dashboard,
  type Payment,
} from './VfgCore.tsx';
import {
  DASHBOARD_PATH,
  isDesignMode,
  makeStyles,
  Notice,
  PAYMENTS_PATH,
  serverControls,
  styleControls,
  useApiBase,
  useMemberData,
  type ServerProps,
  type StyleProps,
} from './VfgUi.tsx';

interface Props extends ServerProps, StyleProps {
  presentation?: 'standard' | 'editorial';
  show?: 'payments' | 'monthly';
  loginPath?: string;
  emptyText?: string;
  dividerColor?: string;
}

export interface Row {
  key: string;
  title: string;
  detail: string;
  amount: string;
}

export function paymentRows(payments: Payment[]): Row[] {
  return payments.map((p, i) => ({
    key: `${p.date}-${i}`,
    title: `${formatInstant(p.date)} · ${PAYMENT_KIND_LABELS[p.kind] ?? p.kind}`,
    detail: [
      p.tierName && p.billingPeriod ? planLabel(p.tierName, p.billingPeriod) : null,
      PAYMENT_STATUS_LABELS[p.status] ?? p.status,
    ]
      .filter(Boolean)
      .join(' · '),
    amount: p.amount,
  }));
}

export function monthlyRows(d: Dashboard): Row[] {
  return d.contributions.map((c) => ({
    key: c.month,
    title: formatMonth(c.month),
    detail: c.funded ? `Funded: ${c.funded}` : '',
    amount: c.amount,
  }));
}

const SAMPLE_ROWS: Row[] = [
  {
    key: '1',
    title: 'May 15, 2027 · Renewal',
    detail: 'Patron · Monthly · Paid',
    amount: '$25.00',
  },
  {
    key: '2',
    title: 'April 15, 2027 · First payment',
    detail: 'Patron · Monthly · Paid',
    amount: '$25.00',
  },
];

export default function BillingHistory(props: Props) {
  const {
    show = 'payments',
    loginPath = '/login',
    emptyText = 'No payments yet.',
    dividerColor = '#EAECF0',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const payments = useMemberData<{ payments: Payment[] }>(
    show === 'payments' ? base : null,
    PAYMENTS_PATH,
    loginPath,
  );
  const dashboard = useMemberData<Dashboard>(
    show === 'monthly' ? base : null,
    DASHBOARD_PATH,
    loginPath,
  );
  const loaded = show === 'payments' ? payments : dashboard;

  if (!design && loaded.state === 'error') {
    return (
      <Notice s={s} tone="error">
        {accountMessage(loaded.error)}
      </Notice>
    );
  }
  if (!design && loaded.state === 'loading') return <p style={s.muted}>Loading…</p>;
  const rows = design
    ? SAMPLE_ROWS
    : show === 'payments' && payments.state === 'ready'
      ? paymentRows(payments.data.payments)
      : dashboard.state === 'ready'
        ? monthlyRows(dashboard.data)
        : [];
  if (rows.length === 0) return <p style={s.muted}>{emptyText}</p>;

  return (
    <ul style={{ ...s.root, gap: 0, listStyle: 'none', margin: 0, padding: 0 }}>
      {rows.map((row) => (
        <li
          key={row.key}
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
            gap: s.gap,
            padding: props.presentation === 'editorial' ? '22px 0' : '12px 0',
            borderBottom: `1px solid ${dividerColor}`,
          }}
        >
          <span
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: props.presentation === 'editorial' ? 8 : 2,
              minWidth: 0,
            }}
          >
            <span>{row.title}</span>
            {row.detail ? <span style={s.muted}>{row.detail}</span> : null}
          </span>
          <span
            style={
              props.presentation === 'editorial'
                ? {
                    ...s.heading,
                    fontSize: 27,
                    margin: 0,
                    padding: 0,
                    border: 0,
                    whiteSpace: 'nowrap',
                  }
                : { fontWeight: 600, whiteSpace: 'nowrap' }
            }
          >
            {row.amount}
          </span>
        </li>
      ))}
    </ul>
  );
}

addPropertyControls(BillingHistory, {
  ...serverControls,
  presentation: {
    type: ControlType.Enum,
    title: 'Presentation',
    options: ['standard', 'editorial'],
    defaultValue: 'standard',
  },
  show: {
    type: ControlType.Enum,
    title: 'Show',
    options: ['payments', 'monthly'],
    optionTitles: ['Payments', 'Month by month'],
    defaultValue: 'payments',
  },
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  emptyText: { type: ControlType.String, title: 'Empty text', defaultValue: 'No payments yet.' },
  dividerColor: { type: ControlType.Color, title: 'Dividers', defaultValue: '#EAECF0' },
  ...styleControls,
});
