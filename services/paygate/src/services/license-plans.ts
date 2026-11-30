import type { Entitlements } from '@saas-stack/shared';

export interface AppLicensingConfig {
  graceMonths?: number;
  plans?: Record<string, Record<string, number>>;
}

/**
 * The entitlements a licence for `plan` carries, or `null` when the app does
 * not license that plan at all — and then no licence is issued.
 *
 * `plans` is the list of LICENSABLE plans, not merely a table of limits. An
 * app often sells more through PayGate than licences: a hosted service's own
 * paid tiers are subscriptions to the service, not permission to run it
 * yourself. Issuing for every paid tier, with `{}` for the ones not listed,
 * meant exactly that: an app's first hosted Pro purchase was mailed a
 * signed licence with no entitlements, which its verifier reads as an
 * unlimited self-hosting licence. A listed plan with `{}` is still unlimited —
 * that is a decision someone wrote down; an unlisted one is no licence.
 */
export function licenseEntitlements(config: AppLicensingConfig, plan: string): Entitlements | null {
  const plans = config.plans;
  if (!plans || !Object.prototype.hasOwnProperty.call(plans, plan)) return null;
  return (plans[plan] ?? {}) as Entitlements;
}
