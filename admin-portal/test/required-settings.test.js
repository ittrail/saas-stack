// The settings without which the portal must not start. Started with none, it used to
// wait for Keycloak forever; the release's start check needs every image to stop at
// once and name what is missing (docs/configuration.md).
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { requiredSettingsMissing } = require('../config');

describe('requiredSettingsMissing', () => {
  it('names both keys, in order, when nothing is set', () => {
    assert.deepEqual(requiredSettingsMissing({}), ['PLATFORM_ADMIN_KEY', 'KEYCLOAK_SVC_CLIENT_SECRET']);
  });

  it('counts a value of only whitespace as missing', () => {
    assert.deepEqual(
      requiredSettingsMissing({ PLATFORM_ADMIN_KEY: ' ', KEYCLOAK_SVC_CLIENT_SECRET: 'x' }),
      ['PLATFORM_ADMIN_KEY'],
    );
  });

  it('names nothing when both are set', () => {
    assert.deepEqual(requiredSettingsMissing({ PLATFORM_ADMIN_KEY: 'k', KEYCLOAK_SVC_CLIENT_SECRET: 's' }), []);
  });
});
