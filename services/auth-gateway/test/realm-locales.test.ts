/**
 * The shared realm speaks the visitor's language. Until 2026-10-25 it never
 * had internationalization on, so Keycloak ignored an app's `ui_locales` and
 * the browser's Accept-Language and rendered every login page in English,
 * although the theme ships a message bundle for each of these locales.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { KeycloakAdapter, LOGIN_LOCALES } from '../src/adapters/keycloak/index.js';
import { KeycloakStub } from './keycloak-stub.js';
import { silentLogger } from './harness.js';

// A CommonJS package: no import.meta, so the theme is found from __dirname.
const THEME = pathToFileURL(join(__dirname, '../../../keycloak/themes/saas-stack/login/'));

function adapter(stub: KeycloakStub): KeycloakAdapter {
  return new KeycloakAdapter(
    'http://keycloak.test', undefined, undefined, silentLogger, 'saas-stack', 'SaaS Stack',
    'svc', 'svc-secret', undefined, false,
    { fetch: stub.fetch },
  );
}

describe('the shared realm\'s languages', () => {
  it('are converged on every boot: internationalization on, the theme\'s locales, English by default', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureSharedRealm();
    assert.equal(stub.realm.internationalizationEnabled, true);
    assert.deepEqual(stub.realm.supportedLocales, [...LOGIN_LOCALES]);
    assert.equal(stub.realm.defaultLocale, 'en');
  });

  it('come with mail links that work for half an hour, not five minutes', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureSharedRealm();
    assert.equal(stub.realm.actionTokenGeneratedByUserLifespan, 1800);
  });

  it('are exactly the locales the login theme ships, each with its message bundle', () => {
    const properties = readFileSync(new URL('theme.properties', THEME), 'utf8');
    const declared = /^locales=(.*)$/m.exec(properties)?.[1].split(',').map((l) => l.trim());
    assert.deepEqual(declared, [...LOGIN_LOCALES]);
    for (const locale of LOGIN_LOCALES) {
      assert.ok(readFileSync(new URL(`messages/messages_${locale}.properties`, THEME), 'utf8').length > 0, locale);
    }
  });
});
