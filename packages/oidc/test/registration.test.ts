/**
 * Self-registration: the payload shape, what is deliberately ABSENT from it,
 * the amount rule, and the promise that nothing here can fail a boot.
 *
 * These are the same checks `sdk/dotnet/test/.../RegistrationTests.cs` and
 * `sdk/python/tests/test_registration.py` make. The Node registrar exists so a
 * Node app stops hand-rolling `POST /api/v1/apps`; a hand-rolled version got
 * every one of these wrong at least once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';

import { MAIL_TEMPLATE_KEYS, Registrar, registrationPayload } from '../src/registration.js';
import type { AppRegistration } from '../src/registration.js';
import { isOidcError, OidcError } from '../src/errors.js';

const PLATFORM = 'https://platform.saas-stack.example.com';
const ADMIN_KEY = 'k'.repeat(48);

function declaration(over: Partial<AppRegistration> = {}): AppRegistration {
  return {
    appId: 'myapp',
    displayName: 'My App',
    domain: 'myapp.example.com',
    auth: {
      redirectUris: ['https://myapp.example.com/auth/callback'],
      webOrigins: ['https://myapp.example.com'],
    },
    billing: {
      tierAfterRegistration: 'free',
      tiers: [
        {
          key: 'free',
          displayName: { en: 'Free' },
          features: [{ en: 'Up to 3 sites' }],
        },
        {
          key: 'pro',
          displayName: { en: 'Pro' },
          monthlyPrice: '9.00',
          annualPrice: '90.00',
          currency: 'EUR',
          featured: true,
        },
      ],
    },
    ...over,
  };
}

function refuses(fn: () => unknown, contains: string): OidcError {
  const err = (() => {
    try {
      fn();
      return null;
    } catch (e: unknown) {
      return e;
    }
  })();
  assert.ok(err, 'expected the declaration to be refused, but it was accepted');
  assert.ok(isOidcError(err), `expected an OidcError, got ${String(err)}`);
  assert.equal(err.code, 'invalid_declaration');
  assert.ok(
    err.message.includes(contains),
    `expected the message to mention ${JSON.stringify(contains)}, got: ${err.message}`,
  );
  return err;
}

/** A stack made of one canned HTTP response, and a record of what it was sent. */
function fakeStack(response: { status: number; body: unknown } = { status: 201, body: created }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(typeof response.body === 'string' ? response.body : JSON.stringify(response.body), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { calls, fetch: fetchImpl, body: () => JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown> };
}

const created = {
  appId: 'myapp',
  displayName: 'My App',
  status: 'active',
  apiKey: 'ssk_test_abc123',
  auth: {
    tenantId: 'myapp',
    enabled: true,
    client: { clientId: 'myapp-app', secret: 'the-client-secret', redirectUris: [] },
  },
  createdAt: '2026-08-31T09:00:00.000Z',
};

const silent = { info: () => {}, error: () => {} };

// ── The payload shape ───────────────────────────────────────────────────────

test('the payload uses the wire names the stack validates', () => {
  const json = registrationPayload(declaration());

  // Snake case at the top level, camel case inside the blocks. The platform
  // API's schema is not strict, so a misspelled key is silently DROPPED rather
  // than rejected — which is why the names are asserted, not assumed.
  assert.equal(json.app_id, 'myapp');
  assert.equal(json.display_name, 'My App');
  assert.equal(json.domain, 'myapp.example.com');
  const auth = json.auth as Record<string, unknown>;
  assert.deepEqual(auth.redirectUris, ['https://myapp.example.com/auth/callback']);
  assert.deepEqual(auth.webOrigins, ['https://myapp.example.com']);
  assert.equal((json.billing as Record<string, unknown>).tierAfterRegistration, 'free');
});

test('the auth block carries where a sign-out lands and where a sign-in starts, and neither when unset', () => {
  const json = registrationPayload(
    declaration({
      auth: {
        redirectUris: ['https://myapp.example.com/auth/callback'],
        postLogoutRedirectUris: ['https://myapp.example.com/signed-out'],
        initiateLoginUri: 'https://myapp.example.com/auth/login',
      },
    }),
  );
  const auth = json.auth as Record<string, unknown>;
  assert.deepEqual(auth.postLogoutRedirectUris, ['https://myapp.example.com/signed-out']);
  assert.equal(auth.initiateLoginUri, 'https://myapp.example.com/auth/login');

  const bare = registrationPayload(declaration()).auth as Record<string, unknown>;
  assert.ok(!('postLogoutRedirectUris' in bare), 'omitted, so the client keeps Keycloak\'s "+"');
  assert.ok(!('initiateLoginUri' in bare));
});

test('a sign-out landing or a sign-in start that is not an absolute http(s) URL is refused', () => {
  const callback = ['https://myapp.example.com/auth/callback'];
  refuses(
    () => registrationPayload(declaration({ auth: { redirectUris: callback, initiateLoginUri: '/auth/login' } })),
    'auth.initiateLoginUri',
  );
  refuses(
    () => registrationPayload(declaration({ auth: { redirectUris: callback, postLogoutRedirectUris: ['javascript:alert(1)'] } })),
    'auth.postLogoutRedirectUris',
  );
});

test('the declaration cannot express anything the realm owns', () => {
  // Identity providers, password policy, MFA and realm registration are
  // realm-WIDE. The platform API rejects them with REALM_WIDE_SETTING because
  // an app that declared them would overwrite the operator's choice and every
  // other app's settings on every restart.
  //
  // The enforcement is the TYPE: this object literal does not compile, which is
  // what the @ts-expect-error asserts (TypeScript reports the first excess
  // property of a literal and stops, so one directive covers the four). If a
  // field for any of them is ever added to AuthDeclaration, the directive
  // becomes unused and `tsc` fails here.
  const bad: AppRegistration = declaration({
    auth: {
      redirectUris: ['https://myapp.example.com/auth/callback'],
      // @ts-expect-error realm-wide settings are not an app's to declare
      identityProviders: [{ alias: 'google' }],
      passwordPolicy: 'length(12)',
      mfa: { required: true },
      registrationEnabled: true,
    },
  });

  // And at runtime they do not survive either, because the payload is BUILT
  // key by key rather than spread from the caller's object.
  const auth = registrationPayload(bad).auth as Record<string, unknown>;
  for (const owned of ['identityProviders', 'passwordPolicy', 'mfa', 'registrationEnabled']) {
    assert.ok(!(owned in auth), `the declaration must not carry auth.${owned}`);
  }
  assert.ok(!('theme' in registrationPayload(bad)), 'the realm theme is the operator’s, not the app’s');
});

test('a tier declares an amount, and a provider price id is refused', () => {
  const tiers = (registrationPayload(declaration()).billing as Record<string, unknown>).tiers as Record<
    string,
    unknown
  >[];
  assert.equal(tiers[1]!.monthlyPrice, '9.00');
  assert.equal(tiers[1]!.currency, 'EUR');

  // The failure this catches: pasting a Stripe price id into a field the stack
  // reads as money. It would be accepted as a string and then create a product
  // priced at nothing.
  const withPriceId = declaration();
  // @ts-expect-error `price_…` is not an Amount — the compiler refuses it first
  withPriceId.billing!.tiers![1]!.monthlyPrice = 'price_1QxYzAbCdEf';
  refuses(() => registrationPayload(withPriceId), 'never a hand-made provider price id');

  // A value read from JSON or an environment variable never met the compiler,
  // so the runtime check has to stand on its own.
  const fromEnv = JSON.parse('{"key":"pro","displayName":{"en":"Pro"},"annualPrice":"price_1Qx"}') as never;
  const smuggled = declaration();
  smuggled.billing!.tiers![1] = fromEnv;
  refuses(() => registrationPayload(smuggled), 'declare an AMOUNT');

  // A credit pack's price is money too, and takes the same rule.
  const pack = declaration();
  pack.billing!.creditPacks = [
    // @ts-expect-error same rule, same compile error
    { key: 'boost', displayName: { en: 'Boost' }, credits: [{ id: 'runs', amount: 100 }], price: 'price_1Q' },
  ];
  refuses(() => registrationPayload(pack), 'credit pack "boost" price');
});

test('a tier with no amount keeps the price keys ABSENT, which is how free declares itself', () => {
  const tiers = (registrationPayload(declaration()).billing as Record<string, unknown>).tiers as Record<
    string,
    unknown
  >[];
  const free = tiers[0]!;
  assert.ok(!('monthlyPrice' in free), 'a free tier must omit the key, not send null or ""');
  assert.ok(!('annualPrice' in free));
});

test('every unset block is omitted, never null — convergence merges, and a null erases', () => {
  // The registration is convergent and the stack MERGES the config block, so an
  // omitted section keeps its stored value. A `null` on the wire would erase it
  // instead — which is exactly how a self-registering app once wiped its own
  // licence entitlements on every boot.
  const minimal: AppRegistration = {
    appId: 'myapp',
    displayName: 'My App',
    domain: undefined,
    billing: undefined,
    auth: { redirectUris: ['https://myapp.example.com/auth/callback'], webOrigins: undefined },
  };

  const json = JSON.stringify(registrationPayload(minimal));
  assert.ok(!json.includes('null'), `no key may be null, got ${json}`);
  for (const block of ['billing', 'mcp', 'licensing', 'email', 'domain', 'webOrigins']) {
    assert.ok(!json.includes(`"${block}"`), `an unset \`${block}\` must be absent, got ${json}`);
  }
});

test('an mcp cliClient is sent as declared, and a bad id is refused before the call', () => {
  const mcp = { resourceUrl: 'https://myapp.example.com/mcp', scopes: [{ name: 'sites:read' }] };
  const json = registrationPayload(declaration({ mcp: { ...mcp, cliClient: { clientId: 'myapp-git', displayName: 'My App Git' } } }));
  assert.deepEqual((json.mcp as Record<string, unknown>).cliClient, { clientId: 'myapp-git', displayName: 'My App Git' });
  assert.throws(() => registrationPayload(declaration({ mcp: { ...mcp, cliClient: { clientId: 'Bad_Id', displayName: 'x' } } })), /cliClient/);
  assert.throws(() => registrationPayload(declaration({ mcp: { ...mcp, cliClient: { clientId: 'myapp-app', displayName: 'x' } } })), /-app/);
  assert.ok(!('cliClient' in (registrationPayload(declaration({ mcp })).mcp as Record<string, unknown>)));
});

test('the mcp, licensing and email blocks carry what the stack reads', () => {
  const json = registrationPayload(
    declaration({
      mcp: {
        resourceUrl: 'https://myapp.example.com/mcp',
        scopes: [{ name: 'sites:read', displayName: { en: 'View your sites' } }],
        dcr: { enabled: true, maxClients: 500, consentRequired: true },
      },
      licensing: { graceMonths: 2, plans: { pro: { seats: 25 } } },
      email: { brandName: 'My App', templates: { 'subscription.started': { subject: 'Welcome aboard' } } },
    }),
  );

  const mcp = json.mcp as Record<string, unknown>;
  assert.equal(mcp.resourceUrl, 'https://myapp.example.com/mcp');
  assert.equal((mcp.scopes as Record<string, unknown>[])[0]!.name, 'sites:read');
  assert.equal((mcp.dcr as Record<string, unknown>).maxClients, 500);

  const licensing = json.licensing as Record<string, unknown>;
  assert.equal(licensing.graceMonths, 2);
  assert.deepEqual(licensing.plans, { pro: { seats: 25 } });

  const email = json.email as Record<string, unknown>;
  assert.deepEqual(email.templates, { 'subscription.started': { subject: 'Welcome aboard' } });
  // The mail SERVER is the operator's; only the wording is the app's.
  assert.ok(!('smtp' in email));
});

// ── Validation ──────────────────────────────────────────────────────────────

test('the app id rule is the platform API’s', () => {
  for (const appId of ['a', 'MyApp', '-myapp', 'myapp-', 'my_app', 'my app']) {
    refuses(() => registrationPayload(declaration({ appId })), 'appId');
  }
  assert.equal(registrationPayload(declaration({ appId: 'my-app-2' })).app_id, 'my-app-2');
});

test('a declaration with no usable callback is refused', () => {
  refuses(() => registrationPayload(declaration({ auth: { redirectUris: [] } })), 'at least one callback');
  refuses(
    () => registrationPayload(declaration({ auth: { redirectUris: ['/auth/callback'] } })),
    'absolute http(s) URL',
  );
});

test('a mail template key the stack does not ship is refused', () => {
  refuses(
    () =>
      registrationPayload(
        // @ts-expect-error not one of MAIL_TEMPLATE_KEYS
        declaration({ email: { templates: { 'subscription.stated': { subject: 'oops' } } } }),
      ),
    'is not a stack mail template',
  );
});

test('a tierAfterRegistration that names no declared tier is refused', () => {
  const bad = declaration();
  bad.billing!.tierAfterRegistration = 'startr';
  refuses(() => registrationPayload(bad), 'not one of the declared tiers');
});

// ── The call ────────────────────────────────────────────────────────────────

test('register posts the declaration to /api/v1/apps with the admin key as bearer', async () => {
  const stack = fakeStack();
  const result = await new Registrar({ platformUrl: PLATFORM, adminKey: ADMIN_KEY, fetch: stack.fetch }).register(
    declaration(),
  );

  assert.equal(stack.calls[0]!.url, `${PLATFORM}/api/v1/apps`);
  assert.equal(stack.calls[0]!.init.method, 'POST');
  assert.equal(
    (stack.calls[0]!.init.headers as Record<string, string>).authorization,
    `Bearer ${ADMIN_KEY}`,
  );
  assert.equal(stack.body().app_id, 'myapp');

  // The whole reason the registrar exists: this feeds straight into the client.
  assert.equal(result.clientId, 'myapp-app');
  assert.equal(result.clientSecret, 'the-client-secret');
  assert.equal(result.apiKey, 'ssk_test_abc123');
});

test('a converging call with no apiKey is success, not failure', async () => {
  // The platform API issues the API key exactly once, so a body without it means
  // "already registered" — the normal every-boot outcome.
  const stack = fakeStack({ status: 201, body: { appId: 'myapp', status: 'active' } });
  const result = await new Registrar({ platformUrl: PLATFORM, adminKey: ADMIN_KEY, fetch: stack.fetch }).register(
    declaration(),
  );
  assert.equal(result.status, 'active');
  assert.equal(result.apiKey, undefined);
});

test('a refusal from the stack is a registration_failed carrying the status and body', async () => {
  const stack = fakeStack({ status: 400, body: { error: 'Invalid app configuration' } });
  const err = await new Registrar({ platformUrl: PLATFORM, adminKey: ADMIN_KEY, fetch: stack.fetch })
    .register(declaration())
    .then(
      () => null,
      (e: unknown) => e,
    );
  assert.ok(isOidcError(err));
  assert.equal(err.code, 'registration_failed');
  assert.equal(err.status, 400);
  assert.deepEqual(err.details, { error: 'Invalid app configuration' });
});

// ── The boot path ───────────────────────────────────────────────────────────

test('a failed background registration never throws into the caller’s startup path', async () => {
  const logged: string[] = [];
  const unreachable = (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof globalThis.fetch;
  const registrar = new Registrar({
    platformUrl: PLATFORM,
    adminKey: ADMIN_KEY,
    fetch: unreachable,
    logger: { info: () => {}, error: (message) => logged.push(message) },
  });

  // No await, no catch — exactly what a boot path does.
  const registration = registrar.registerInBackground(declaration());

  await registration.done; // never rejects
  assert.equal(registration.result(), undefined);
  assert.equal(registration.error()?.code, 'registration_failed');
  assert.ok(logged[0]?.includes('the app is serving anyway'));

  // And the client secret resolves to a public client rather than hanging or
  // throwing, so the app still serves — the sign-in fails, the process does not.
  assert.equal(await registration.clientSecret(), '');
});

test('a malformed declaration is swallowed too, and logged as the bug it is', async () => {
  const logged: unknown[] = [];
  const registrar = new Registrar({
    platformUrl: PLATFORM,
    adminKey: ADMIN_KEY,
    fetch: fakeStack().fetch,
    logger: { info: () => {}, error: (_message, detail) => logged.push(detail) },
  });

  const registration = registrar.registerInBackground(declaration({ appId: 'Not An App Id' }));
  await registration.done;

  assert.equal(registration.error()?.code, 'invalid_declaration');
  assert.equal(logged.length, 1);
});

test('clientSecret waits for the registration, so a cold-start sign-in does not race it', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = (async () => {
    await gate;
    return new Response(JSON.stringify(created), { status: 201, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;

  const registration = new Registrar({
    platformUrl: PLATFORM,
    adminKey: ADMIN_KEY,
    fetch: slow,
    logger: silent,
  }).registerInBackground(declaration());

  // The first sign-in arrives before the stack has answered. Go returns "" here
  // and relies on a retry; Node can do better, because the config accepts an
  // async getter.
  const pending = registration.clientSecret();
  assert.equal(registration.result(), undefined);
  release();
  assert.equal(await pending, 'the-client-secret');

  // It is passed UNBOUND to OidcClientConfig.clientSecret, so it must not need
  // its receiver.
  const unbound = registration.clientSecret;
  assert.equal(await unbound(), 'the-client-secret');
});

test('the registrar refuses its own misconfiguration before any call', () => {
  refuses(() => new Registrar({ platformUrl: '', adminKey: ADMIN_KEY }), 'platformUrl is required');
  refuses(() => new Registrar({ platformUrl: 'platform.example.com', adminKey: ADMIN_KEY }), 'absolute http(s) URL');
  refuses(() => new Registrar({ platformUrl: PLATFORM, adminKey: '  ' }), 'needs appKey');
  refuses(() => new Registrar({ platformUrl: PLATFORM }), 'needs appKey');
});

// ── The app's own key ────────────────────────────────────────────────────────

test('the app key is preferred over the admin key, so the master key can leave the environment', async () => {
  const stack = fakeStack();
  await new Registrar({ platformUrl: PLATFORM, adminKey: ADMIN_KEY, appKey: 'ssk_test_own', fetch: stack.fetch }).register(
    declaration(),
  );
  assert.equal((stack.calls[0]!.init.headers as Record<string, string>).authorization, 'Bearer ssk_test_own');

  const alone = fakeStack();
  await new Registrar({ platformUrl: PLATFORM, appKey: 'ssk_test_own', fetch: alone.fetch }).register(declaration());
  assert.equal((alone.calls[0]!.init.headers as Record<string, string>).authorization, 'Bearer ssk_test_own');
});

test('a 403 on the app key says what the key is missing', async () => {
  const stack = fakeStack({ status: 403, body: { error: 'REGISTER_SCOPE_REQUIRED', message: 'no' } });
  const err = await new Registrar({ platformUrl: PLATFORM, appKey: 'ssk_test_old', fetch: stack.fetch })
    .register(declaration())
    .catch((e: unknown) => e);
  assert.ok(isOidcError(err));
  assert.equal(err.code, 'registration_failed');
  assert.match(err.message, /register scope/);
});

test('a key that is none is refused without repeating it', () => {
  for (const appKey of ['ssk_test_made\nup', 'ssk_test_made\r\nx: up', 'ssk_test_made up', 'ssk_test_made\u20acup']) {
    assert.throws(
      () => new Registrar({ platformUrl: PLATFORM, appKey }),
      (err: unknown) => isOidcError(err) && err.code === 'invalid_declaration' && !/made/.test(err.message),
    );
  }
});

// ── Theme, GDPR and consents ─────────────────────────────────────────────────

test('the declaration carries the theme, the GDPR endpoints and the consent documents', () => {
  const json = registrationPayload(
    declaration({
      theme: { primaryColor: '#123456', logoUrl: 'https://myapp.example.com/logo.png', displayName: 'My App' },
      gdpr: {
        deleteUserUrl: 'https://myapp.example.com/gdpr/delete',
        exportUserDataUrl: 'https://myapp.example.com/gdpr/export',
        suspendUserUrl: 'https://myapp.example.com/gdpr/suspend',
        webhookSecret: 's'.repeat(40),
      },
      consents: [
        { key: 'terms', version: '2026-09-08', url: 'https://myapp.example.com/terms' },
        { key: 'dpa', version: '1', url: 'https://myapp.example.com/dpa', required: true, title: { en: 'DPA' } },
      ],
    }),
  );
  assert.deepEqual(json.theme, { primaryColor: '#123456', logoUrl: 'https://myapp.example.com/logo.png', displayName: 'My App' });
  assert.deepEqual(json.gdpr, {
    deleteUserUrl: 'https://myapp.example.com/gdpr/delete',
    exportUserDataUrl: 'https://myapp.example.com/gdpr/export',
    suspendUserUrl: 'https://myapp.example.com/gdpr/suspend',
    webhookSecret: 's'.repeat(40),
  });
  assert.deepEqual(json.consents, [
    { key: 'terms', version: '2026-09-08', url: 'https://myapp.example.com/terms' },
    { key: 'dpa', version: '1', url: 'https://myapp.example.com/dpa', required: true, title: { en: 'DPA' } },
  ]);
});

test('an empty consents list reaches the stack; an omitted one does not', () => {
  assert.deepEqual(registrationPayload(declaration({ consents: [] })).consents, []);
  assert.equal('consents' in registrationPayload(declaration()), false);
});

test('a GDPR secret may be omitted on a converging boot, but not be short', () => {
  const urls = { deleteUserUrl: 'https://myapp.example.com/d', exportUserDataUrl: 'https://myapp.example.com/e' };
  assert.deepEqual(registrationPayload(declaration({ gdpr: urls })).gdpr, urls);
  refuses(() => registrationPayload(declaration({ gdpr: { ...urls, webhookSecret: 'short' } })), 'at least 32');
  refuses(() => registrationPayload(declaration({ gdpr: { ...urls, deleteUserUrl: '/relative' } })), 'absolute');
  refuses(() => registrationPayload(declaration({ gdpr: { ...urls, suspendUserUrl: '/relative' } })), 'absolute');
});

test('consent keys are lowercase and unique', () => {
  refuses(
    () => registrationPayload(declaration({ consents: [{ key: 'Terms', version: '1', url: 'https://myapp.example.com/t' }] })),
    'lowercase',
  );
  refuses(
    () =>
      registrationPayload(
        declaration({
          consents: [
            { key: 'terms', version: '1', url: 'https://myapp.example.com/t' },
            { key: 'terms', version: '2', url: 'https://myapp.example.com/t2' },
          ],
        }),
      ),
    'duplicate',
  );
});

// The stack's own list, read from the repository: a key the SDK lacks is an
// override the platform API would take and the SDK refuses before sending it.
function stackMailTemplateKeys(): string[] {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'packages/shared/src/mail-templates.ts'))) {
    const up = dirname(dir);
    assert.notEqual(up, dir, 'packages/shared/src/mail-templates.ts not found above the working directory');
    dir = up;
  }
  const source = readFileSync(join(dir, 'packages/shared/src/mail-templates.ts'), 'utf8');
  const list = /MAIL_TEMPLATE_KEYS = \[([\s\S]*?)\] as const/.exec(source);
  assert.ok(list, 'MAIL_TEMPLATE_KEYS not found in packages/shared/src/mail-templates.ts');
  const code = list[1].split(/\r?\n/).map((line) => line.replace(/\/\/.*$/, '')).join('\n');
  return [...code.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('the mail template keys are the ones the stack ships', () => {
  assert.deepEqual([...MAIL_TEMPLATE_KEYS], stackMailTemplateKeys());
  assert.equal((MAIL_TEMPLATE_KEYS as readonly string[]).includes('welcome'), false);
});

// ── Consumer commerce (docs/paygate-api.md) ──
//
// The fields the platform API learnt on 2026-10-23. A registrar that dropped
// them would make an unlisted promotion tier PUBLIC, without a word.

test('a tier carries its one-time price and whether it is listed; billing its reminder and webhook', () => {
  const json = registrationPayload(declaration({
    billing: {
      tierAfterRegistration: 'free',
      renewalReminder: { yearlyDays: 14, monthlyDays: 0 },
      entitlementWebhookUrl: 'https://myapp.example.com/hooks/entitlement',
      tiers: [
        { key: 'free', displayName: { en: 'Free' } },
        { key: 'alles', displayName: { en: 'All' }, monthlyPrice: '5.99', annualPrice: '49.99', oneTimePrice: '149.99' },
        { key: 'alles-code', displayName: { en: 'All (code)' }, annualPrice: '24.99', listed: false },
      ],
    },
  }));
  const billing = json.billing as Record<string, unknown>;
  assert.deepEqual(billing.renewalReminder, { yearlyDays: 14, monthlyDays: 0 });
  assert.equal(billing.entitlementWebhookUrl, 'https://myapp.example.com/hooks/entitlement');
  const tiers = billing.tiers as Array<Record<string, unknown>>;
  assert.equal(tiers[1].oneTimePrice, '149.99');
  assert.equal(tiers[2].listed, false);
  assert.ok(!('listed' in tiers[1]), 'an unset flag is left to the stack default');
});

test('a reminder outside what the stack accepts is refused at boot', () => {
  assert.throws(
    () => registrationPayload(declaration({ billing: { renewalReminder: { yearlyDays: 120 } } })),
    (err: unknown) => isOidcError(err) && /renewalReminder\.yearlyDays/.test((err as OidcError).message),
  );
});

test("the app's card-statement suffix is sent, and one Stripe would refuse is refused at boot", () => {
  const billing = registrationPayload(declaration({ billing: { statementDescriptorSuffix: 'DEMOAPP' } })).billing as Record<string, unknown>;
  assert.equal(billing.statementDescriptorSuffix, 'DEMOAPP');
  for (const bad of ['DEMOAPP*', 'ELEVENCHARS', '12345']) {
    assert.throws(
      () => registrationPayload(declaration({ billing: { statementDescriptorSuffix: bad } })),
      (err: unknown) => isOidcError(err) && /statementDescriptorSuffix/.test((err as OidcError).message),
      bad,
    );
  }
});

test('mail: the app language, and a template part per language', () => {
  const json = registrationPayload(declaration({
    email: {
      defaultLocale: 'de',
      templates: { 'subscription.started': { subject: { de: 'Willkommen', en: 'Welcome' }, text: 'All languages' } },
    },
  }));
  const email = json.email as Record<string, unknown>;
  assert.equal(email.defaultLocale, 'de');
  assert.deepEqual((email.templates as Record<string, unknown>)['subscription.started'], {
    subject: { de: 'Willkommen', en: 'Welcome' },
    text: 'All languages',
  });
  assert.ok(MAIL_TEMPLATE_KEYS.includes('subscription.renewal_upcoming'));
  assert.throws(() => registrationPayload(declaration({ email: { defaultLocale: 'it' as never } })), isOidcError);
  assert.throws(
    () => registrationPayload(declaration({ email: { templates: { 'subscription.started': { subject: { it: 'x' } as never } } } })),
    isOidcError,
  );
});

test("the app's own checkout wording (order S24): texts per language, or one https URL with {lang}", () => {
  const legal = {
    checkoutWaiver: { subscription: { de: 'Ihr Widerrufsrecht bleibt bestehen.', en: 'Your right of withdrawal remains.' }, payment: 'https://myapp.example.com/legal/waiver-{lang}.txt' },
    termsLine: { de: 'Ich habe die [AGB]({url}) gelesen.' },
    withdrawalInstructions: { subscription: { de: 'Widerrufsbelehrung …' } },
    modelForm: 'https://myapp.example.com/legal/form-{lang}.txt',
  };
  const json = registrationPayload(declaration({ legal }));
  assert.deepEqual(json.legal, legal);
  for (const bad of [
    { termsLine: { de: 'Ohne Link.' } },
    { checkoutWaiver: { subscription: { de: 'x'.repeat(1201) } } },
    { checkoutWaiver: { payment: 'http://myapp.example.com/w.txt' } },
    { checkoutWaiver: { subscription: { it: 'Recesso' } } },
    { modelForm: {} },
  ]) {
    assert.throws(() => registrationPayload(declaration({ legal: bad as never })), isOidcError, JSON.stringify(bad));
  }
});

test('a consent document can name the file the confirmation attaches, https only', () => {
  const json = registrationPayload(declaration({
    consents: [{ key: 'terms', version: '3', url: 'https://myapp.example.com/agb', documentUrl: 'https://myapp.example.com/agb-v3.pdf' }],
  }));
  assert.equal((json.consents as Array<Record<string, unknown>>)[0].documentUrl, 'https://myapp.example.com/agb-v3.pdf');
  assert.throws(
    () => registrationPayload(declaration({ consents: [{ key: 'terms', version: '3', url: 'https://x.example/agb', documentUrl: 'http://x.example/agb.pdf' }] })),
    isOidcError,
  );
});
