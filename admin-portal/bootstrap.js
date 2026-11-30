// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

const {
  KEYCLOAK_URL, REALM, CLIENT_ID, PORTAL_URL, BRAND_NAME,
  BOOTSTRAP_SUPER_ADMIN_EMAIL,
} = require('./config');
const crypto = require('crypto');

const { setClientSecret, getClientSecret } = require('./state');
const { sleep } = require('./util');
const { getKeycloakAdminToken, keycloakRealmApi } = require('./api');

// ── Bootstrap ───────────────────────────────────────────────────────────────
async function bootstrap() {
  console.log('[bootstrap] Starting admin portal bootstrap...');

  // 1. Wait for Keycloak health
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${KEYCLOAK_URL}/realms/master`);
      if (res.ok) {
        console.log('[bootstrap] Keycloak is up');
        break;
      }
    } catch {}
    if (i === 59) throw new Error('Keycloak not available after 5 minutes');
    console.log('[bootstrap] Waiting for Keycloak...');
    await sleep(5000);
  }

  const adminToken = await getKeycloakAdminToken();
  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  // 2. Ensure the shared realm exists, and ONLY that.
  //
  // The auth-gateway owns the realm's settings — themes, resetPasswordAllowed,
  // brute-force limits, session lifetimes — and converges them on every boot
  // (KeycloakAdapter.ownedRealmSettings / ensureSharedRealm). This used to
  // write its own overlapping set here, with different fields, and the two
  // disagreed: whichever container started first decided the fields the other
  // omitted. `accountTheme` was never set by either, and on an existing realm
  // `emailTheme` was never re-applied, so a realm could sit for months with a
  // themed login page, unthemed mail and a stock PatternFly account console.
  //
  // The portal is an OPTIONAL operator UI; the gateway is not optional. The
  // component that has to be running for the stack to work is the one that
  // guarantees the realm. So this creates the realm if nobody has yet — the
  // portal can still legitimately be first out of the gate — and then leaves
  // every setting alone.
  //
  // What the portal DOES still own is what an operator toggles on /settings:
  // registrationAllowed, verifyEmail and the SMTP relay. Those are written
  // from the settings routes, never from here, so a boot cannot revert them.
  const realmRes = await fetch(`${KEYCLOAK_URL}/admin/realms`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      realm: REALM,
      displayName: BRAND_NAME,
      displayNameHtml: BRAND_NAME,
      enabled: true,
      // Initial values for a realm that does not exist yet. The gateway's
      // convergence deliberately does not touch either of them afterwards.
      registrationAllowed: true,
      verifyEmail: false,
    }),
  });
  if (realmRes.status === 409) {
    console.log('[bootstrap] Shared realm already exists (auth-gateway owns its settings)');
  } else if (realmRes.ok || realmRes.status === 201) {
    console.log('[bootstrap] Shared realm created (auth-gateway will converge its settings)');
  } else {
    const err = await realmRes.text();
    throw new Error(`Failed to create realm: ${realmRes.status} ${err}`);
  }

  // 3. Create or find OIDC client 'admin-portal-app'
  // Refresh admin token in case realm creation took a while
  const adminToken2 = await getKeycloakAdminToken();
  const adminHeaders2 = { Authorization: `Bearer ${adminToken2}`, 'Content-Type': 'application/json' };

  const existingClients = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/clients?clientId=${CLIENT_ID}`,
    { headers: adminHeaders2 },
  );
  const clients = await existingClients.json();

  let clientUuid;
  if (clients.length > 0) {
    clientUuid = clients[0].id;
    console.log('[bootstrap] Client already exists, updating config...');
    await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients/${clientUuid}`, {
      method: 'PUT',
      headers: adminHeaders2,
      body: JSON.stringify({
        ...clients[0],
        // The account console renders "Back to <name>" from the referring
        // client's name; without one it would say "admin-portal-app".
        name: BRAND_NAME,
        baseUrl: PORTAL_URL + '/',
        // MERGE, do not replace. The auth-gateway registers its consent
        // gate's return URL on every client in the realm, and a bootstrap that
        // overwrote this list would leave the portal's own sign-in ungated
        // until the next gateway boot -- or for ever, if the portal happened
        // to boot last.
        redirectUris: Array.from(new Set([...(clients[0].redirectUris || []), PORTAL_URL + '/*'])),
        webOrigins: [PORTAL_URL],
        attributes: { ...clients[0].attributes, 'post.logout.redirect.uris': PORTAL_URL + '/*' },
      }),
    });
  } else {
    const clientRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients`, {
      method: 'POST',
      headers: adminHeaders2,
      body: JSON.stringify({
        clientId: CLIENT_ID,
        name: BRAND_NAME,
        baseUrl: PORTAL_URL + '/',
        enabled: true,
        publicClient: false,
        redirectUris: [PORTAL_URL + '/*'],
        webOrigins: [PORTAL_URL],
        attributes: { 'post.logout.redirect.uris': PORTAL_URL + '/*' },
        protocol: 'openid-connect',
        standardFlowEnabled: true,
        directAccessGrantsEnabled: false,
      }),
    });
    if (!clientRes.ok && clientRes.status !== 201) {
      const err = await clientRes.text();
      throw new Error(`Failed to create client: ${clientRes.status} ${err}`);
    }
    // Fetch the created client to get its UUID
    const createdClients = await fetch(
      `${KEYCLOAK_URL}/admin/realms/${REALM}/clients?clientId=${CLIENT_ID}`,
      { headers: adminHeaders2 },
    );
    const cc = await createdClients.json();
    clientUuid = cc[0].id;
    console.log('[bootstrap] Client created');
  }

  // 4. Fetch client secret
  const secretRes = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/clients/${clientUuid}/client-secret`,
    { headers: adminHeaders2 },
  );
  const secretData = await secretRes.json();
  setClientSecret(secretData.value);
  console.log(`[bootstrap] Client secret: ${getClientSecret().slice(0, 8)}...`);

  // 5. Create super-admin realm role (idempotent)
  const roleRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/roles`, {
    method: 'POST',
    headers: adminHeaders2,
    body: JSON.stringify({ name: 'super-admin' }),
  });
  if (roleRes.status === 409) {
    console.log('[bootstrap] super-admin role already exists');
  } else if (roleRes.ok || roleRes.status === 201) {
    console.log('[bootstrap] super-admin role created');
  } else {
    const err = await roleRes.text();
    console.warn(`[bootstrap] Failed to create super-admin role: ${roleRes.status} ${err}`);
  }

  // 6. Enable unmanaged user attributes for admin operations
  // Keycloak 26+ silently drops custom user attributes unless this is set
  const profileRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/profile`, { headers: adminHeaders2 });
  if (profileRes.ok) {
    const profile = await profileRes.json();
    if (profile.unmanagedAttributePolicy !== 'ADMIN_EDIT') {
      profile.unmanagedAttributePolicy = 'ADMIN_EDIT';
      await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/profile`, {
        method: 'PUT',
        headers: adminHeaders2,
        body: JSON.stringify(profile),
      });
      console.log('[bootstrap] Enabled unmanaged user attributes (ADMIN_EDIT)');
    } else {
      console.log('[bootstrap] Unmanaged user attributes already enabled');
    }
  }

  console.log('[bootstrap] Bootstrap complete!');
}

module.exports = { bootstrap };
