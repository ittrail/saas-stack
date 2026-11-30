// What a route parameter may be before any handler sees it.
//
// The portal's handlers put these values into the paths of calls to the
// auth-gateway, PayGate, the platform API and Keycloak, and those calls carry
// the platform admin key. Express hands a parameter over DECODED: `%2F`
// arrives as `/`, and `..` arrives as it is. Inside a path, either one turns
// the call into a different request. That was the public `/branding/:clientId`
// until 2026-10-25, and many operator pages still put `appId` and `userId`
// into their calls raw. Encoding at each call would not be enough on its own,
// because a bare `..` stays `..`. So every parameter is checked here, once,
// against what it can legitimately be. A value that is no such thing gets a
// 404 before any route runs.
//
// A new `:name` in a route needs a rule here; test/route-params.test.js fails
// until it has one.

// The platform's app id rule (platform-api services/app-id.ts).
const APP_ID = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
// Everything else here is a Keycloak or PayGate id, an IdP alias, a client id,
// or a document or action name. It must start with a letter or digit, so it
// is never `.` or `..`, and it may hold nothing that ends a path segment or
// starts a query or a fragment.
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,254}$/;

const PARAM_RULES = {
  appId: APP_ID,
  userId: TOKEN,
  keyId: TOKEN,
  rootId: TOKEN,
  orderId: TOKEN,
  clientId: TOKEN,
  alias: TOKEN,
  action: TOKEN,
  doc: TOKEN,
  realm: TOKEN,
};

/** Install the rules on `app`; `notFound(req, res)` answers a value that breaks one. */
function guardRouteParams(app, notFound) {
  for (const [name, rule] of Object.entries(PARAM_RULES)) {
    app.param(name, (req, res, next, value) => {
      if (typeof value === 'string' && rule.test(value)) return next();
      return notFound(req, res);
    });
  }
}

module.exports = { PARAM_RULES, guardRouteParams };
