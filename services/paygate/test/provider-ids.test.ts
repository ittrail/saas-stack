/** An id is one segment of the provider's path, whatever it holds. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { PaddleAdapter } from '../src/adapters/paddle/index.js';
import { StripeAdapter } from '../src/adapters/stripe/index.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

async function urls(run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    seen.push(u.pathname + u.search);
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try { await run().catch(() => undefined); } finally { globalThis.fetch = original; }
  return seen;
}

describe('ids in provider paths', () => {
  const stripe = new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent);
  const paddle = new PaddleAdapter({ apiKey: 'k', webhookSecret: 'wh', environment: 'sandbox' }, silent);

  it('address the object they name', async () => {
    assert.deepEqual(await urls(() => stripe.archiveProduct('prod_1')), ['/v1/products/prod_1']);
    assert.deepEqual(await urls(() => paddle.archiveProduct('pro_01abc')), ['/products/pro_01abc']);
    assert.deepEqual(await urls(() => stripe.listPrices('prod_1')), ['/v1/prices?product=prod_1&limit=100&active=true']);
  });

  it('never reach beyond it', async () => {
    assert.deepEqual(await urls(() => stripe.archiveProduct('../prices/price_1')), ['/v1/products/..%2Fprices%2Fprice_1']);
    assert.deepEqual(await urls(() => stripe.updateProduct('prod_1?active=false#', { name: 'x' })), ['/v1/products/prod_1%3Factive%3Dfalse%23']);
    assert.deepEqual(await urls(() => stripe.listPrices('prod_1&active=false')), ['/v1/prices?product=prod_1%26active%3Dfalse&limit=100&active=true']);
    assert.deepEqual(await urls(() => paddle.archivePrice('../products/pro_1')), ['/prices/..%2Fproducts%2Fpro_1']);
    for (const id of ['', '.', '..']) {
      assert.deepEqual(await urls(() => stripe.archiveProduct(id)), []);
      assert.deepEqual(await urls(() => paddle.archiveProduct(id)), []);
    }
  });
});
