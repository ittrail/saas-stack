/**
 * Integration probe for configureMcp against a real Keycloak.
 *
 * The repo has no test framework, so this is a standalone script rather than a
 * suite. It drives the adapter exactly as the onboarding route does, then
 * checks Keycloak's actual state and a real token — because the interesting
 * failures here are not type errors. The first run of this probe found that
 * writing a client-registration policy DELETED the realm's existing ones:
 * a component's parentId must be the realm UUID, and sending the realm name
 * silently reparents it. Nothing but a real Keycloak would have caught that.
 *
 * Run it against a throwaway container only — it removes a security policy:
 *
 *   docker run -d --name kc-probe -p 8085:8080  *     -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=probe-only-local  *     quay.io/keycloak/keycloak:26.7.2 start-dev
 *   npm run build --workspace=services/auth-gateway
 *   node --experimental-strip-types scripts/mcp-integration-probe.ts
 */
import { KeycloakAdapter } from '../services/auth-gateway/dist/adapters/keycloak/index.js';

const BASE = 'http://localhost:8085';
const REALM = 'itest';
const RESOURCE = 'https://app.example.com/mcp';

const logger = {
  info: () => {},
  warn: (o: unknown, m?: string) => console.log('   warn:', m ?? o),
  error: (o: unknown, m?: string) => console.log('   ERROR:', m ?? o),
  debug: () => {},
  child: () => logger,
} as never;

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}  ${detail}`);
  }
}

async function adminToken(): Promise<string> {
  const res = await fetch(`${BASE}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=password&client_id=admin-cli&username=admin&password=probe-only-local',
  });
  return (await res.json()).access_token;
}

async function admin(method: string, path: string, body?: unknown) {
  const t = await adminToken();
  const res = await fetch(`${BASE}/admin${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${t}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function claims(jwt: string): Record<string, unknown> {
  const p = jwt.split('.')[1];
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}

async function main() {
  // ── fixture: a realm and an app client, as onboarding would leave them ──
  await admin('POST', '/realms', { realm: REALM, enabled: true });
  await admin('POST', `/realms/${REALM}/clients`, {
    clientId: 'itest-app',
    enabled: true,
    protocol: 'openid-connect',
    publicClient: false,
    secret: 'itest-secret',
    serviceAccountsEnabled: true,
    standardFlowEnabled: true,
    redirectUris: ['http://localhost:9/cb'],
  });

  // The operator's cap is set low here, so the probe can see an app raise it
  // (42) and fail to lower it (7).
  const adapter = new KeycloakAdapter(
    BASE, 'admin', 'probe-only-local', logger, REALM,
    undefined, undefined, undefined, undefined, undefined,
    { mcpMaxClients: 10 },
  );

  console.log('== configureMcp ==');
  await adapter.configureMcp('itest', {
    resourceUrl: RESOURCE,
    scopes: [
      { name: 'itest:things:read', displayName: { en: 'View your things' } },
      { name: 'itest:things:write', displayName: { en: 'Change your things' } },
    ],
    dcr: { enabled: true, maxClients: 42, consentRequired: true },
  });
  check('configureMcp completed', true);

  // ── scopes exist and carry the audience mapper ──
  const scopes = (await admin('GET', `/realms/${REALM}/client-scopes`)).json as {
    id: string;
    name: string;
    protocolMappers?: { protocolMapper: string; config: Record<string, string> }[];
  }[];
  const read = scopes.find((s) => s.name === 'itest:things:read');
  check('read scope created', !!read);
  const mapper = read?.protocolMappers?.find((m) => m.protocolMapper === 'oidc-audience-mapper');
  check('audience mapper attached', !!mapper);
  check(
    'audience mapper points at the resource',
    mapper?.config['included.custom.audience'] === RESOURCE,
    String(mapper?.config['included.custom.audience']),
  );

  // ── attached to the app client as OPTIONAL, not default ──
  const clients = (await admin('GET', `/realms/${REALM}/clients?clientId=itest-app`)).json as { id: string }[];
  const cid = clients[0].id;
  const opt = (await admin('GET', `/realms/${REALM}/clients/${cid}/optional-client-scopes`)).json as { name: string }[];
  const def = (await admin('GET', `/realms/${REALM}/clients/${cid}/default-client-scopes`)).json as { name: string }[];
  check('scope attached as optional', opt.some((s) => s.name === 'itest:things:read'));
  check(
    'scope NOT attached as default',
    !def.some((s) => s.name === 'itest:things:read'),
    'a default scope would hand the audience to every request',
  );

  // ── the real reason all of this exists: audience follows the request ──
  async function token(scope?: string): Promise<Record<string, unknown> | null> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: 'itest-app',
      client_secret: 'itest-secret',
    });
    if (scope) body.set('scope', scope);
    const res = await fetch(`${BASE}/realms/${REALM}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const payload = (await res.json()) as { access_token?: string; error?: string };
    // After revocation Keycloak refuses the scope outright rather than issuing
    // a token without it, which is a stronger answer than we asked for.
    return payload.access_token ? claims(payload.access_token) : null;
  }
  const plain = (await token())!;
  const asked = (await token('itest:things:read'))!;
  const audOf = (c: Record<string, unknown>) => (Array.isArray(c.aud) ? c.aud : [c.aud]) as string[];
  check('no audience without asking for the scope', !audOf(plain).includes(RESOURCE), JSON.stringify(plain.aud));
  check('audience present when the scope is requested', audOf(asked).includes(RESOURCE), JSON.stringify(asked.aud));
  check('scope name lands in the token', String(asked.scope ?? '').includes('itest:things:read'), String(asked.scope));

  // ── policies ──
  const TYPE = 'org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy';
  const comps = (await admin('GET', `/realms/${REALM}/components?type=${TYPE}`)).json as {
    providerId: string;
    subType?: string;
    config?: Record<string, string[]>;
  }[];
  const anon = comps.filter((c) => c.subType === 'anonymous');
  // Narrowed, not removed: the sender is not checked, the client's URIs are.
  const trustedHosts = anon.find((c) => c.providerId === 'trusted-hosts');
  check(
    'trusted-hosts narrowed, not removed',
    trustedHosts?.config?.['host-sending-registration-request-must-match']?.[0] === 'false' &&
      trustedHosts?.config?.['client-uris-must-match']?.[0] === 'true' &&
      (trustedHosts?.config?.['trusted-hosts'] ?? []).includes('localhost'),
    JSON.stringify(trustedHosts?.config),
  );
  const max = anon.find((c) => c.providerId === 'max-clients');
  check('max-clients raised by the app above the operator cap', max?.config?.['max-clients']?.[0] === '42', JSON.stringify(max?.config));
  check('consent-required present', anon.some((c) => c.providerId === 'consent-required'));
  const allowed = anon.find((c) => c.providerId === 'allowed-client-templates');
  const allowedScopes = allowed?.config?.['allowed-client-scopes'] ?? [];
  check('allowed scopes include ours', allowedScopes.includes('itest:things:read'), JSON.stringify(allowedScopes));
  check(
    'allowed scopes do not include another app\'s',
    !allowedScopes.includes('example:sites:read'),
    JSON.stringify(allowedScopes),
  );

  // ── anonymous DCR now works, and the client comes back consent-gated ──
  const dcr = await fetch(`${BASE}/realms/${REALM}/clients-registrations/openid-connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'itest dynamic client',
      redirect_uris: ['http://localhost:9/cb'],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const reg = await dcr.json();
  check('anonymous DCR succeeds', !!reg.client_id, JSON.stringify(reg).slice(0, 160));
  const evil = await fetch(`${BASE}/realms/${REALM}/clients-registrations/openid-connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'untrusted redirect',
      redirect_uris: ['https://evil.example/cb'],
      token_endpoint_auth_method: 'none',
    }),
  });
  check('a redirect URI on an untrusted host is refused', !evil.ok, String(evil.status));
  if (reg.client_id) {
    const made = (await admin('GET', `/realms/${REALM}/clients?clientId=${reg.client_id}`)).json as {
      consentRequired: boolean;
    }[];
    check('registered client is consent-gated', made[0]?.consentRequired === true);
  }

  // ── idempotence: onboarding re-runs, and re-running must not break ──
  await adapter.configureMcp('itest', {
    resourceUrl: RESOURCE,
    scopes: [{ name: 'itest:things:read', displayName: { en: 'View your things' } }],
    dcr: { enabled: true, maxClients: 7, consentRequired: true },
  });
  const comps2 = (await admin('GET', `/realms/${REALM}/components?type=${TYPE}`)).json as {
    providerId: string;
    subType?: string;
    config?: Record<string, string[]>;
  }[];
  const max2 = comps2.find((c) => c.subType === 'anonymous' && c.providerId === 'max-clients');
  check(
    're-run updates policy instead of duplicating, and an app cannot go below the operator cap',
    max2?.config?.['max-clients']?.[0] === '10',
    JSON.stringify(max2?.config),
  );
  const dupes = comps2.filter((c) => c.subType === 'anonymous' && c.providerId === 'max-clients').length;
  check('exactly one max-clients policy', dupes === 1, String(dupes));

  // ── revocation ──
  console.log('== revokeMcp ==');
  const cfg = {
    resourceUrl: RESOURCE,
    scopes: [
      { name: 'itest:things:read', displayName: { en: 'View your things' } },
      { name: 'itest:things:write', displayName: { en: 'Change your things' } },
    ],
  };
  await adapter.revokeMcp('itest', cfg);

  const after = (await admin('GET', `/realms/${REALM}/client-scopes`)).json as { name: string }[];
  check('scopes removed', !after.some((s) => s.name === 'itest:things:read'));

  // The point of removing the scopes: a token can no longer carry the audience,
  // so anything holding one loses the resource within a token lifetime, without
  // having to identify the clients at all.
  const afterTok = await token('itest:things:read');
  check(
    'no audience obtainable after revoke',
    afterTok === null || !audOf(afterTok).includes(RESOURCE),
    afterTok === null ? 'scope refused outright' : JSON.stringify(afterTok.aud),
  );

  const comps3 = (await admin('GET', `/realms/${REALM}/components?type=${TYPE}`)).json as {
    providerId: string;
    subType?: string;
    config?: Record<string, string[]>;
  }[];
  const locked = comps3.find((c) => c.subType === 'anonymous' && c.providerId === 'trusted-hosts');
  check(
    'trusted-hosts locked again',
    locked?.config?.['host-sending-registration-request-must-match']?.[0] === 'true' &&
      (locked?.config?.['trusted-hosts'] ?? []).length === 0,
    JSON.stringify(locked?.config),
  );

  const dcr2 = await fetch(`${BASE}/realms/${REALM}/clients-registrations/openid-connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'should be refused',
      redirect_uris: ['http://localhost:9/cb'],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const reg2 = await dcr2.json();
  check('anonymous DCR refused again', !reg2.client_id, JSON.stringify(reg2).slice(0, 120));

  // Revoking twice must not throw: an operator clicking the switch again is
  // not an error condition.
  await adapter.revokeMcp('itest', cfg);
  check('revoke is idempotent', true);
  console.log(`\n== configureMcp integration: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('probe crashed:', e);
  process.exit(1);
});
