import type { Money } from './billing-provider.js';

export type StackEvent =
  | { type: 'user.created'; appId: string; userId: string; email: string }
  | { type: 'user.deleted'; appId: string; userId: string }
  | { type: 'user.login'; appId: string; userId: string }
  | { type: 'subscription.created'; appId: string; userId: string; tier: string }
  | { type: 'subscription.changed'; appId: string; userId: string; fromTier: string; toTier: string }
  | { type: 'subscription.cancelled'; appId: string; userId: string; tier: string }
  | { type: 'payment.succeeded'; appId: string; userId: string; amount: Money; paymentType: string }
  | { type: 'payment.failed'; appId: string; userId: string; reason: string }
  | { type: 'credits.purchased'; appId: string; userId: string; amount: number }
  | { type: 'credits.deducted'; appId: string; userId: string; amount: number; reason: string }
  | { type: 'credits.depleted'; appId: string; userId: string }
  | { type: 'app.created'; appId: string }
  | { type: 'app.updated'; appId: string }
  | { type: 'app.deleted'; appId: string };
