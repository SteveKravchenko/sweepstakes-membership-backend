/**
 * Checkout page overrides (M3.3, K4, K14): connect Kirill's Plan Summary component and his plan
 * buttons to the plan the Checkout component buys. In Framer: select the layer → Code Overrides
 * → file "CheckoutOverrides" → the override below.
 *
 * - `withPlanSummary` on the Plan Summary instance: shows the variant of the chosen plan.
 * - `withPickExplorer` / `withPickPatron` / `withPickAmbassador` / `withPickMonthly` /
 *   `withPickAnnual` on the tier chips and the Monthly/Annual switch: choose the plan.
 * - `withPlanName` / `withPlanPrice` / `withPlanBillingLine` / `withPlanRenewLine` on text
 *   layers, if a design shows the plan as plain text (prices come from the database, REQ-PLAN-4).
 *
 * Overrides only run in Preview and on the published site; the canvas keeps Kirill's design.
 */
import { useEffect, type ComponentType } from 'react';
import { planLabel } from './VfgCore.tsx';
import {
  checkoutLocked,
  checkoutPlan,
  checkoutPlans,
  isDesignMode,
  readPlanFromUrl,
  useStore,
} from './VfgUi.tsx';

type Props = Record<string, unknown>;

/**
 * Kirill's six Plan Summary variants (handoff: Explorer, Patron, Ambassador × Monthly, Annual).
 * If his variant names differ, change only the names on the right.
 */
export const PLAN_SUMMARY_VARIANTS: Record<string, { monthly: string; annual: string }> = {
  explorer: { monthly: 'Explorer Monthly', annual: 'Explorer Annual' },
  patron: { monthly: 'Patron Monthly', annual: 'Patron Annual' },
  ambassador: { monthly: 'Ambassador Monthly', annual: 'Ambassador Annual' },
};

function usePlan() {
  useEffect(() => {
    if (!isDesignMode()) readPlanFromUrl(Object.keys(PLAN_SUMMARY_VARIANTS));
  }, []);
  return useStore(checkoutPlan);
}

export function withPlanSummary(Component: ComponentType<Props>): ComponentType<Props> {
  return function PlanSummaryOverride(props) {
    const plan = usePlan();
    const variant = PLAN_SUMMARY_VARIANTS[plan.tier]?.[plan.period];
    return <Component {...props} {...(variant && !isDesignMode() ? { variant } : {})} />;
  };
}

function pick(change: Partial<{ tier: string; period: 'monthly' | 'annual' }>) {
  return (Component: ComponentType<Props>): ComponentType<Props> =>
    function PickOverride(props) {
      usePlan();
      return (
        <Component
          {...props}
          onClick={() => {
            // While a purchase may be under way the plan can't change (it is resent as is).
            if (checkoutLocked.get()) return;
            const plan = checkoutPlan.get();
            const next = { ...plan, ...change };
            checkoutPlan.set(next);
            // Keep the address in step, so a reload shows the same plan (K4).
            const url = new URL(window.location.href);
            url.searchParams.set('tier', next.tier);
            url.searchParams.set('period', next.period);
            window.history.replaceState(window.history.state, '', url);
          }}
        />
      );
    };
}

export function withPickExplorer(Component: ComponentType<Props>): ComponentType<Props> {
  return pick({ tier: 'explorer' })(Component);
}
export function withPickPatron(Component: ComponentType<Props>): ComponentType<Props> {
  return pick({ tier: 'patron' })(Component);
}
export function withPickAmbassador(Component: ComponentType<Props>): ComponentType<Props> {
  return pick({ tier: 'ambassador' })(Component);
}
export function withPickMonthly(Component: ComponentType<Props>): ComponentType<Props> {
  return pick({ period: 'monthly' })(Component);
}
export function withPickAnnual(Component: ComponentType<Props>): ComponentType<Props> {
  return pick({ period: 'annual' })(Component);
}

function planText(which: 'name' | 'price' | 'billing' | 'renew') {
  return (Component: ComponentType<Props>): ComponentType<Props> =>
    function PlanTextOverride(props) {
      const plan = usePlan();
      const plans = useStore(checkoutPlans);
      if (isDesignMode()) return <Component {...props} />;
      const tier = plans?.tiers.find((t) => t.code === plan.tier);
      const variant = tier?.plans[plan.period];
      const text =
        !tier || !variant
          ? ' '
          : which === 'name'
            ? planLabel(tier.name, plan.period)
            : which === 'price'
              ? variant.priceLabel
              : which === 'billing'
                ? variant.billingLine
                : variant.autoRenewLine;
      return <Component {...props} text={text} />;
    };
}

export function withPlanName(Component: ComponentType<Props>): ComponentType<Props> {
  return planText('name')(Component);
}
export function withPlanPrice(Component: ComponentType<Props>): ComponentType<Props> {
  return planText('price')(Component);
}
export function withPlanBillingLine(Component: ComponentType<Props>): ComponentType<Props> {
  return planText('billing')(Component);
}
export function withPlanRenewLine(Component: ComponentType<Props>): ComponentType<Props> {
  return planText('renew')(Component);
}
