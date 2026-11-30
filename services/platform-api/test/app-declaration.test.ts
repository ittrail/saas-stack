/**
 * The declaration schema, and what leaves the process about it.
 *
 *   npm test --workspace=services/platform-api
 *
 * No stack: these are the two rules a registration is made of, checked at
 * the unit they live in.
 *
 *   1. STRICT ALL THE WAY DOWN. A key the schema does not know is a 400 that
 *      names it by its FULL path, wherever in the declaration it sits — not
 *      only at the top level, where it used to stop.
 *   2. SECRETS GO OUT REDACTED AND COME BACK RESOLVED. `GET /api/v1/apps/{id}`
 *      shows a marker in place of the GDPR signing secret and every identity
 *      provider's client secret; a client that writes the record back sends
 *      that marker, and the marker means "the one you already have". It is
 *      never stored as the secret, and a webhook signed with the real secret
 *      still verifies after the round trip.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import {
  AppError,
  GDPR_WEBHOOK_SECRET_REDACTED,
  IDP_CLIENT_SECRET_REDACTED,
  GdprSecretNotStoredError,
  redactAppConfig,
  resolveDeclaredGdprSecret,
} from '@saas-stack/shared';
import { appsRoutes, createAppSchema, describeIssues, updateAppSchema } from '../src/routes/apps.js';
import type { OrchestratorService } from '../src/services/orchestrator.js';

const validDeclaration = {
  app_id: 'unit-app',
  display_name: 'Unit App',
  auth: { redirectUris: ['https://unit.example.test/callback'] },
};

function issuePaths(body: unknown): string[] {
  const parsed = createAppSchema.safeParse(body);
  assert.equal(parsed.success, false, 'the declaration should have been refused');
  return describeIssues(parsed.success ? [] : parsed.error.issues).map((i) => i.path);
}

describe('the declaration schema is strict inside every block', () => {
  it('accepts the documented shape', () => {
    assert.equal(createAppSchema.safeParse(validDeclaration).success, true);
  });

  it('accepts an MCP block whose DCR names its own trusted hosts', () => {
    const parsed = createAppSchema.safeParse({
      ...validDeclaration,
      mcp: {
        resourceUrl: 'https://unit.example.test/mcp',
        scopes: [{ name: 'unit-app:things:read' }],
        dcr: { enabled: true, trustedHosts: ['agent.unit.example.test'] },
      },
    });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.deepEqual(parsed.data?.mcp?.dcr?.trustedHosts, ['agent.unit.example.test']);
  });

  it('accepts an MCP CLI client, and rejects a bad id or an unknown key', () => {
    const mcp = { resourceUrl: 'https://unit.example.test/mcp', scopes: [{ name: 'unit-app:things:read' }] };
    const ok = createAppSchema.safeParse({ ...validDeclaration, mcp: { ...mcp, cliClient: { clientId: 'unit-git', displayName: 'Unit Git' } } });
    assert.equal(ok.success, true, JSON.stringify(ok.error?.issues));
    assert.deepEqual(ok.data?.mcp?.cliClient, { clientId: 'unit-git', displayName: 'Unit Git' });
    for (const clientId of ['ab', 'Unit_Git', 'x'.repeat(65), 'has space', 'unit-app-app', 'other-app', 'admin-cli', 'account', 'broker']) {
      const bad = createAppSchema.safeParse({ ...validDeclaration, mcp: { ...mcp, cliClient: { clientId, displayName: 'x' } } });
      assert.equal(bad.success, false, `${clientId} must be rejected`);
    }
    const extra = createAppSchema.safeParse({ ...validDeclaration, mcp: { ...mcp, cliClient: { clientId: 'unit-git', displayName: 'x', secret: 'y' } } });
    assert.equal(extra.success, false);
    assert.equal(createAppSchema.safeParse({ ...validDeclaration, mcp }).success, true, 'optional');
  });

  it('accepts post-logout redirect URIs, and leaves them optional', () => {
    const parsed = createAppSchema.safeParse({
      ...validDeclaration,
      auth: {
        ...validDeclaration.auth,
        postLogoutRedirectUris: ['https://unit.example.test/signed-out', 'http://localhost:3000/'],
      },
    });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.deepEqual(parsed.data?.auth.postLogoutRedirectUris, ['https://unit.example.test/signed-out', 'http://localhost:3000/']);
    assert.equal(createAppSchema.safeParse(validDeclaration).data?.auth.postLogoutRedirectUris, undefined);
  });

  it('refuses a post-logout redirect that is not an absolute http(s) URL, by its index', () => {
    for (const bad of ['/signed-out', 'javascript:alert(1)', 'data:text/html,hi', '+']) {
      const paths = issuePaths({
        ...validDeclaration,
        auth: { ...validDeclaration.auth, postLogoutRedirectUris: ['https://unit.example.test/ok', bad] },
      });
      assert.deepEqual([...new Set(paths)], ['auth.postLogoutRedirectUris.1'], `'${bad}' should be refused`);
    }
  });

  it('accepts the address where the app starts a sign-in, and leaves it optional', () => {
    // The consent gate restarts a sign-in there when a login outlived its
    // flow (docs/authentication.md).
    const parsed = createAppSchema.safeParse({
      ...validDeclaration,
      auth: { ...validDeclaration.auth, initiateLoginUri: 'https://unit.example.test/login' },
    });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.equal(parsed.data?.auth.initiateLoginUri, 'https://unit.example.test/login');
    assert.equal(createAppSchema.safeParse(validDeclaration).data?.auth.initiateLoginUri, undefined);
  });

  it('refuses a sign-in address that is not an absolute http(s) URL', () => {
    for (const bad of ['/login', 'javascript:alert(1)', 'data:text/html,hi', '//evil.example.test/']) {
      const paths = issuePaths({
        ...validDeclaration,
        auth: { ...validDeclaration.auth, initiateLoginUri: bad },
      });
      assert.deepEqual([...new Set(paths)], ['auth.initiateLoginUri'], `'${bad}' should be refused`);
    }
  });

  it('names an unknown key inside auth by its path', () => {
    const paths = issuePaths({
      ...validDeclaration,
      auth: { ...validDeclaration.auth, redirectUri: 'https://typo.example.test' },
    });
    assert.deepEqual(paths, ['auth.redirectUri']);
  });

  it('names an unknown key inside a tier, with its index', () => {
    const paths = issuePaths({
      ...validDeclaration,
      billing: {
        tiers: [
          { key: 'free', displayName: { en: 'Free' } },
          { key: 'pro', displayName: { en: 'Pro' }, monthlyPrice: '9.99', descripton: 'oops' },
        ],
      },
    });
    assert.deepEqual(paths, ['billing.tiers.1.descripton']);
  });

  // Order S24: the app's own checkout wording, per kind and language, or
  // one https URL per text.
  it('accepts a legal block of texts per language and https URLs', () => {
    const parsed = createAppSchema.safeParse({
      ...validDeclaration,
      legal: {
        checkoutWaiver: {
          subscription: { de: 'Ihr Widerrufsrecht erlischt nicht mit dem Beginn der Leistung.', en: 'Your right of withdrawal does not lapse when the service starts.' },
          payment: 'https://unit.example.test/legal/waiver-payment-{lang}.txt',
        },
        termsLine: { de: 'Ich habe die [AGB]({url}) gelesen.' },
        withdrawalInstructions: { subscription: { de: 'Widerrufsbelehrung …' }, payment: 'https://unit.example.test/legal/w-{lang}.txt' },
        modelForm: { en: 'To {legalName} …' },
      },
    });
    assert.equal(parsed.success, true, JSON.stringify(parsed.success ? null : parsed.error.issues));
  });

  it('refuses legal wording Stripe or the order page could not show', () => {
    assert.deepEqual(issuePaths({ ...validDeclaration, legal: { termsLine: { de: 'Ich stimme den AGB zu.' } } }), ['legal.termsLine.de']);
    assert.deepEqual(issuePaths({ ...validDeclaration, legal: { checkoutWaiver: { subscription: { de: 'x'.repeat(1201) } } } }), ['legal.checkoutWaiver.subscription.de']);
    assert.deepEqual(issuePaths({ ...validDeclaration, legal: { checkoutWaiver: { payment: 'http://unit.example.test/w.txt' } } }), ['legal.checkoutWaiver.payment']);
    assert.deepEqual(issuePaths({ ...validDeclaration, legal: { checkoutWaiver: { subscription: { it: 'Recesso' } } } }), ['legal.checkoutWaiver.subscription.it']);
    assert.deepEqual(issuePaths({ ...validDeclaration, legal: { withdrawalForm: {} } }), ['legal.withdrawalForm']);
  });

  it('a legal block may be removed with null', () => {
    assert.equal(createAppSchema.safeParse({ ...validDeclaration, legal: null }).success, true);
  });

  it('names unknown keys in mcp, licensing, email, gdpr, consents and theme', () => {
    assert.deepEqual(
      issuePaths({ ...validDeclaration, mcp: { resourceUrl: 'https://a.test/mcp', scopes: [{ name: 'a:b:c' }], dcr: { enabled: true, maxClient: 1 } } }),
      ['mcp.dcr.maxClient'],
    );
    assert.deepEqual(issuePaths({ ...validDeclaration, licensing: { graceMonth: 1 } }), ['licensing.graceMonth']);
    assert.deepEqual(
      issuePaths({ ...validDeclaration, email: { templates: { 'payment.failed': { subjekt: 'x' } } } }),
      ['email.templates.payment.failed.subjekt'],
    );
    assert.deepEqual(
      issuePaths({ ...validDeclaration, gdpr: { deleteUserUrl: 'https://a.test/d', exportUserDataUrl: 'https://a.test/e', secret: 'x' } }),
      ['gdpr.secret'],
    );
    assert.deepEqual(
      issuePaths({ ...validDeclaration, consents: [{ key: 'terms', version: '1', url: 'https://a.test/t', requird: true }] }),
      ['consents.0.requird'],
    );
    assert.deepEqual(issuePaths({ ...validDeclaration, theme: { primaryColour: '#000' } }), ['theme.primaryColour']);
  });

  it('accepts an optional gdpr.suspendUserUrl, refuses one that is not a URL, and names a misspelt one', () => {
    const gdpr = { deleteUserUrl: 'https://a.test/d', exportUserDataUrl: 'https://a.test/e', webhookSecret: 's'.repeat(32) };
    assert.equal(createAppSchema.safeParse({ ...validDeclaration, gdpr }).success, true, 'it stays optional');
    const parsed = createAppSchema.safeParse({ ...validDeclaration, gdpr: { ...gdpr, suspendUserUrl: 'https://a.test/s' } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data?.gdpr?.suspendUserUrl, 'https://a.test/s', 'kept, not stripped');
    assert.deepEqual(issuePaths({ ...validDeclaration, gdpr: { ...gdpr, suspendUserUrl: 'not a url' } }), ['gdpr.suspendUserUrl']);
    assert.deepEqual(issuePaths({ ...validDeclaration, gdpr: { ...gdpr, suspendUrl: 'https://a.test/s' } }), ['gdpr.suspendUrl']);
    assert.equal(updateAppSchema.safeParse({ gdpr: { ...gdpr, suspendUserUrl: 'https://a.test/s' } }).success, true, 'PATCH takes it too');
  });

  it('is as strict on PATCH, because PATCH borrows the same block shapes', () => {
    const parsed = updateAppSchema.safeParse({ licensing: { plans: {}, grace: 2 } });
    assert.equal(parsed.success, false);
    assert.deepEqual(describeIssues(parsed.success ? [] : parsed.error.issues).map((i) => i.path), ['licensing.grace']);
  });

  it('answers 400 through the route, naming the nested path', async () => {
    const fastify = Fastify({ logger: false });
    fastify.setErrorHandler((error, _request, reply) => {
      if (error instanceof AppError) {
        return reply.status(error.statusCode).send({ error: error.code, message: error.message, details: error.details });
      }
      return reply.status(500).send({ error: 'INTERNAL_ERROR' });
    });
    const orchestrator = {
      onboardApp: async () => {
        throw new Error('the orchestrator must not be reached for a refused declaration');
      },
    } as unknown as OrchestratorService;
    await fastify.register(appsRoutes(orchestrator, async () => undefined, async (request) => {
      request.registrant = { kind: 'platform' };
    }));

    const res = await fastify.inject({
      method: 'POST',
      url: '/api/v1/apps',
      payload: { ...validDeclaration, billing: { tiers: [{ key: 'pro', displayName: { en: 'Pro' }, price: '1' }] } },
    });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error: string; details: { issues: Array<{ path: string; message: string }> } };
    assert.equal(body.error, 'VALIDATION_ERROR');
    assert.deepEqual(body.details.issues.map((i) => i.path), ['billing.tiers.0.price']);
    await fastify.close();
  });
});

describe('secrets leave redacted and come back resolved', () => {
  const secret = 'a-real-gdpr-signing-secret-of-forty-characters!!';
  const idpSecret = 'google-oauth-client-secret';
  const stored = {
    gdpr: { deleteUserUrl: 'https://a.test/d', exportUserDataUrl: 'https://a.test/e', webhookSecret: secret },
    auth: {
      redirectUris: ['https://a.test/cb'],
      identityProviders: [{ type: 'google', clientId: 'cid', clientSecret: idpSecret, enabled: true }],
    },
    licensing: { graceMonths: 1 },
  };

  it('GET shows markers, never the secrets', () => {
    const shown = redactAppConfig(stored);
    assert.equal(shown.gdpr.webhookSecret, GDPR_WEBHOOK_SECRET_REDACTED);
    assert.equal(shown.auth.identityProviders[0].clientSecret, IDP_CLIENT_SECRET_REDACTED);
    assert.equal(shown.gdpr.deleteUserUrl, stored.gdpr.deleteUserUrl, 'the URLs survive');
    assert.equal(shown.auth.identityProviders[0].clientId, 'cid', 'the client id survives');
    assert.deepEqual(shown.licensing, stored.licensing, 'blocks without secrets are untouched');
    assert.ok(!JSON.stringify(shown).includes(secret));
    assert.ok(!JSON.stringify(shown).includes(idpSecret));
  });

  it('the marker validates on the way back in and resolves to the stored secret', () => {
    const shown = redactAppConfig(stored);
    assert.equal(createAppSchema.safeParse({ ...validDeclaration, gdpr: shown.gdpr }).success, true);
    assert.equal(updateAppSchema.safeParse({ gdpr: shown.gdpr }).success, true);

    const resolved = resolveDeclaredGdprSecret(shown.gdpr, stored);
    assert.equal(resolved.webhookSecret, secret);

    // The whole point: a webhook signed the way platform-api signs them
    // still verifies after a GET → PATCH round trip.
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ event: 'user.delete', userId: 'u1' });
    const signed = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    const verified = crypto.createHmac('sha256', resolved.webhookSecret).update(`${ts}.${body}`).digest('hex');
    assert.equal(signed, verified);
    assert.notEqual(
      crypto.createHmac('sha256', GDPR_WEBHOOK_SECRET_REDACTED).update(`${ts}.${body}`).digest('hex'),
      signed,
      'the marker itself must never verify a webhook',
    );
  });

  it('an omitted secret keeps the stored one; a real one replaces it', () => {
    const withoutSecret: { deleteUserUrl: string; exportUserDataUrl: string; webhookSecret?: string } = {
      deleteUserUrl: 'https://a.test/d2',
      exportUserDataUrl: 'https://a.test/e',
    };
    const kept = resolveDeclaredGdprSecret(withoutSecret, stored);
    assert.equal(kept.webhookSecret, secret);
    assert.equal(kept.deleteUserUrl, 'https://a.test/d2');

    const fresh = 'a-brand-new-secret-that-is-long-enough-to-pass';
    const replaced = resolveDeclaredGdprSecret({ ...stored.gdpr, webhookSecret: fresh }, stored);
    assert.equal(replaced.webhookSecret, fresh);
  });

  it('the marker with nothing stored behind it is refused, not stored', () => {
    assert.throws(
      () => resolveDeclaredGdprSecret({ ...stored.gdpr, webhookSecret: GDPR_WEBHOOK_SECRET_REDACTED }, {}),
      GdprSecretNotStoredError,
    );
    assert.throws(
      () => resolveDeclaredGdprSecret({ ...stored.gdpr, webhookSecret: GDPR_WEBHOOK_SECRET_REDACTED }, { gdpr: { webhookSecret: GDPR_WEBHOOK_SECRET_REDACTED } }),
      GdprSecretNotStoredError,
      'a stored marker is not a stored secret',
    );
  });

});
