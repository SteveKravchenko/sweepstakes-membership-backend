/**
 * Dashboard overrides (M3.3, REQ-DASH-1…3, C4): put the member's real numbers into Kirill's
 * text layers on /dashboard. The mockup's placeholder numbers never show on the live page: a
 * text layer stays blank until the data is in. Needs a MemberSettings component on the page.
 *
 * Text layers: withFirstName, withWelcome ("Welcome back, Ana"), withMemberSince, withTierName,
 * withPlan, withEntriesThisMonth, withDrawingTotal, withDrawingStatus, withStillToCome,
 * withMonthsAsMember, withTotalContributed, withPartnerName, withImpact, withDrawingName,
 * withPrize, withPrizeText, withDrawDate, withDaysUntilDraw.
 * Frames/buttons: withMemberOnly (shows the layer once the data is in), withVipOnly,
 * withNotVip, withImpactReportLink, withTripLink, withLogout.
 *
 * Overrides only run in Preview and on the published site; the canvas keeps Kirill's design.
 */
import type { ComponentType } from 'react';
import {
  apiBase,
  dashboardTexts,
  safeLink,
  SERVERS,
  type Dashboard,
  type DashboardText,
} from './VfgCore.tsx';
import {
  DEFAULT_SERVER,
  goTo,
  isDesignMode,
  memberSettings,
  useMemberData,
  useStore,
  type Loaded,
} from './VfgUi.tsx';

type Props = Record<string, unknown>;

const BLANK = ' ';

function useDashboard(): Loaded<Dashboard> {
  const settings = useStore(memberSettings);
  return useMemberData<Dashboard>(
    settings?.base ?? null,
    '/v1/me/dashboard',
    settings?.loginPath ?? '/login',
  );
}

function text(key: DashboardText) {
  return (Component: ComponentType<Props>): ComponentType<Props> =>
    function DashboardTextOverride(props) {
      const data = useDashboard();
      if (isDesignMode()) return <Component {...props} />;
      const value =
        data.state === 'ready'
          ? dashboardTexts(data.data)[key] || BLANK
          : data.state === 'error'
            ? '–'
            : BLANK;
      return <Component {...props} text={value} />;
    };
}

export function withFirstName(C: ComponentType<Props>): ComponentType<Props> {
  return text('firstName')(C);
}
export function withWelcome(C: ComponentType<Props>): ComponentType<Props> {
  return text('welcome')(C);
}
export function withMemberSince(C: ComponentType<Props>): ComponentType<Props> {
  return text('memberSince')(C);
}
export function withTierName(C: ComponentType<Props>): ComponentType<Props> {
  return text('tierName')(C);
}
export function withPlan(C: ComponentType<Props>): ComponentType<Props> {
  return text('plan')(C);
}
export function withEntriesThisMonth(C: ComponentType<Props>): ComponentType<Props> {
  return text('entriesThisMonth')(C);
}
export function withDrawingTotal(C: ComponentType<Props>): ComponentType<Props> {
  return text('drawingTotal')(C);
}
export function withDrawingStatus(C: ComponentType<Props>): ComponentType<Props> {
  return text('drawingStatus')(C);
}
export function withStillToCome(C: ComponentType<Props>): ComponentType<Props> {
  return text('stillToCome')(C);
}
export function withMonthsAsMember(C: ComponentType<Props>): ComponentType<Props> {
  return text('monthsAsMember')(C);
}
export function withTotalContributed(C: ComponentType<Props>): ComponentType<Props> {
  return text('totalContributed')(C);
}
export function withPartnerName(C: ComponentType<Props>): ComponentType<Props> {
  return text('partnerName')(C);
}
export function withImpact(C: ComponentType<Props>): ComponentType<Props> {
  return text('impact')(C);
}
export function withDrawingName(C: ComponentType<Props>): ComponentType<Props> {
  return text('drawingName')(C);
}
export function withPrize(C: ComponentType<Props>): ComponentType<Props> {
  return text('prize')(C);
}
/** The prize card's text under its title (Elena edits both in the M4 admin page). */
export function withPrizeText(C: ComponentType<Props>): ComponentType<Props> {
  return text('prizeText')(C);
}
export function withDrawDate(C: ComponentType<Props>): ComponentType<Props> {
  return text('drawDate')(C);
}
export function withDaysUntilDraw(C: ComponentType<Props>): ComponentType<Props> {
  return text('daysUntilDraw')(C);
}

/** Shows the layer only once the member's data is in (logged-out visitors go to login). */
export function withMemberOnly(Component: ComponentType<Props>): ComponentType<Props> {
  return function MemberOnlyOverride(props) {
    const data = useDashboard();
    if (isDesignMode() || data.state !== 'loading') return <Component {...props} />;
    return null;
  };
}

function vip(show: boolean) {
  return (Component: ComponentType<Props>): ComponentType<Props> =>
    function VipOverride(props) {
      const data = useDashboard();
      if (isDesignMode()) return <Component {...props} />;
      return data.state === 'ready' && data.data.welcome.vip === show ? (
        <Component {...props} />
      ) : null;
    };
}

/** The VIP badge: only for an Early Bird VIP with a confirmed email (D24). */
export function withVipOnly(C: ComponentType<Props>): ComponentType<Props> {
  return vip(true)(C);
}
export function withNotVip(C: ComponentType<Props>): ComponentType<Props> {
  return vip(false)(C);
}

function link(pick: (d: Dashboard) => string | null) {
  return (Component: ComponentType<Props>): ComponentType<Props> =>
    function LinkOverride(props) {
      const data = useDashboard();
      if (isDesignMode()) return <Component {...props} />;
      const url = data.state === 'ready' ? safeLink(pick(data.data)) : null;
      if (!url) return null;
      return (
        <Component
          {...props}
          onClick={() => {
            if (url.startsWith('/')) goTo(url);
            else window.open(url, '_blank', 'noopener');
          }}
        />
      );
    };
}

/** Links set by Elena in the content settings (https or a page of this site only, REQ-DASH-3). */
export function withImpactReportLink(C: ComponentType<Props>): ComponentType<Props> {
  return link((d) => d.cause.impactReportUrl)(C);
}
export function withTripLink(C: ComponentType<Props>): ComponentType<Props> {
  return link((d) => d.drawing.tripUrl)(C);
}

/** Log out (this device), then the login page. */
export function withLogout(Component: ComponentType<Props>): ComponentType<Props> {
  return function LogoutOverride(props) {
    const settings = useStore(memberSettings);
    if (isDesignMode()) return <Component {...props} />;
    return (
      <Component
        {...props}
        onClick={() => {
          // No MemberSettings on the page: the components' default server (D74), never a fixed one.
          const base = settings?.base ?? apiBase(DEFAULT_SERVER) ?? SERVERS.staging;
          // keepalive: the request finishes even if the click also opens another page.
          void fetch(`${base}/v1/auth/logout`, {
            method: 'POST',
            credentials: 'include',
            keepalive: true,
            headers: { 'X-VFG-Client': 'framer' },
          })
            .catch(() => undefined)
            .finally(() => goTo(settings?.loginPath ?? '/login'));
        }}
      />
    );
  };
}
