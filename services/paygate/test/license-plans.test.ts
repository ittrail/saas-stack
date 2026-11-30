/**
 * Which subscriptions get a licence. `licensing.plans` lists the LICENSABLE
 * plans: an app that also sells hosted tiers through PayGate (Example's
 * pro/studio) must not mail those customers a self-hosting licence. Before
 * this rule a plan absent from `plans` was licensed with `{}` — unlimited.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { licenseEntitlements } from '../src/services/license-plans.js';

const example = {
  graceMonths: 3,
  plans: {
    team: { max_custom_domains: 25 },
    business: { max_custom_domains: 250 },
    platform: {},
  },
};

describe('licenseEntitlements', () => {
  it('licenses a listed plan with its entitlements', () => {
    assert.deepEqual(licenseEntitlements(example, 'team'), { max_custom_domains: 25 });
  });

  it('licenses a listed plan with no limits as unlimited', () => {
    assert.deepEqual(licenseEntitlements(example, 'platform'), {});
  });

  it('issues nothing for a plan the app does not list', () => {
    assert.equal(licenseEntitlements(example, 'pro'), null);
    assert.equal(licenseEntitlements(example, 'studio'), null);
  });

  it('issues nothing when the app lists no plans at all', () => {
    assert.equal(licenseEntitlements({}, 'pro'), null);
    assert.equal(licenseEntitlements({ graceMonths: 3 }, 'team'), null);
  });

  it('is not fooled by inherited object keys', () => {
    assert.equal(licenseEntitlements(example, 'toString'), null);
    assert.equal(licenseEntitlements(example, '__proto__'), null);
  });
});
