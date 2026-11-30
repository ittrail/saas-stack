import { ValidationError } from '@saas-stack/shared';

/**
 * Metadata keys that drive fulfillment and must never be accepted from the
 * client — they are always set server-side from authenticated context and the
 * app's billing config.
 */
const RESERVED_METADATA_KEYS = new Set([
  'app_id',
  'user_id',
  'checkout_type',
  'credits',
  'credit_amount',
  'credit_type_id',
  // Derived from the price the server matched, never from the client: the
  // tier a subscription or a one-time purchase unlocks, its cycle, and the
  // language the customer's mail and Stripe documents are written in.
  'tier_key',
  'billing_cycle',
  'locale',
]);

/** Strip reserved keys so a client cannot inject fulfillment-controlling metadata. */
export function sanitizeCheckoutMetadata(
  metadata: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!metadata) return out;
  for (const [key, value] of Object.entries(metadata)) {
    if (!RESERVED_METADATA_KEYS.has(key)) out[key] = value;
  }
  return out;
}

export type CreditPackResolver = (
  appId: string,
  priceId: string,
) => Promise<{ credits: Array<{ id: string; amount: number }> } | null>;

/**
 * Derive the credit grant server-side from the purchased price(s). The client's
 * requested credit amounts are ignored entirely — each price must map to a
 * configured credit pack, and the grant is that pack's configured credits
 * (multiplied by quantity). Throws if any price has no matching credit pack.
 */
export async function resolveGrantedCredits(
  appId: string,
  items: Array<{ price_id: string; quantity?: number }>,
  resolve: CreditPackResolver,
): Promise<Array<{ id: string; amount: number }>> {
  const granted: Array<{ id: string; amount: number }> = [];
  for (const item of items) {
    const pack = await resolve(appId, item.price_id);
    if (!pack) {
      throw new ValidationError('No credit pack is configured for the requested price', {
        priceId: item.price_id,
      });
    }
    const quantity = item.quantity ?? 1;
    for (const credit of pack.credits) {
      granted.push({ id: credit.id, amount: credit.amount * quantity });
    }
  }
  return granted;
}
