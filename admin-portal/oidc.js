// The portal's sign-in, which the portal no longer implements.
//
// What used to live here — an authorization URL assembled by hand, a code
// exchange, a `parseJwt` of the ID token that was trusted without being
// verified, and a refresh — is now `@saas-stack/oidc`, shared with test-app
// and specified in docs/sdks.md § 14.2 for apps the package cannot serve.

const { OidcClient, objectStore } = require('@saas-stack/oidc');
const { KEYCLOAK_URL, KEYCLOAK_PUBLIC_URL, REALM, CLIENT_ID, REDIRECT_URI, AUTH_GATEWAY_URL } = require('./config');
const { getClientSecret } = require('./state');

const oidc = new OidcClient({
  // What the BROWSER is sent to, and therefore the `iss` every token carries.
  issuer: `${KEYCLOAK_PUBLIC_URL}/realms/${REALM}`,
  // What THIS CONTAINER can reach. The two differ everywhere the stack runs:
  // in-cluster that is `http://keycloak:8080`, and on a laptop the public
  // hostname resolves to 127.0.0.1, which from in here is the portal itself.
  // Keycloak answers a discovery request over the internal address with
  // front-channel URLs (auth, logout) on its configured public hostname and
  // back-channel URLs (token, JWKS) on the address it was asked over, so both
  // halves come out right from this one document.
  // Through the AUTH-GATEWAY's discovery, not Keycloak's own — and that is
  // the whole reason this line is not the obvious one.
  //
  // The gateway serves Keycloak's document with `authorization_endpoint`
  // rewritten to its own, so the browser goes through the consent gate on its
  // way to the login page. Everything else in the document is Keycloak's
  // untouched: `issuer` still checks against `issuer` above, and the
  // back-channel URLs still come back on the internal origin the gateway asked
  // over, which is exactly the issuer split this client was built for.
  //
  // The portal signs in as the app id `admin-portal`, which is deliberately
  // not a registered app: it is a platform surface, so its operators are asked
  // for the PLATFORM terms and for no product's terms at all.
  discoveryUrl: `${AUTH_GATEWAY_URL}/api/v1/admin-portal/.well-known/openid-configuration`,
  clientId: CLIENT_ID,
  // A getter, not a value: bootstrap learns the secret from the auth-gateway
  // after this module is loaded, and a captured string would be '' forever.
  clientSecret: getClientSecret,
  redirectUri: REDIRECT_URI,
  // Said, because the package would otherwise follow the discovery above to the
  // gateway's token endpoint. That one is for registered apps; the portal
  // exchanges and refreshes at the realm, outside the gateway's request limit.
  tokenEndpoint: `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`,
});

/**
 * The login's state/nonce/PKCE-verifier live on the express session that is
 * already there, so nothing new has to be stored or expired.
 */
const loginStore = (req) => objectStore(req.session);

module.exports = { oidc, loginStore };
