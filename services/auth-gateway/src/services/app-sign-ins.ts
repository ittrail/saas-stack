/**
 * An app's own sign-in that starts at Keycloak instead of the gateway.
 *
 * Its client, `<app>-app`, is named in every sign-in of the app, so anybody can
 * write the address of Keycloak's own endpoint and get a code without having
 * seen the consent gate: no documents, no "registration is closed". Traefik asks
 * the gateway about every such request (`KEYCLOAK_EDGE_PATH`), and this says
 * which of them have to come from the gate.
 */

export interface AppSignIn {
  appId: string;
  /** What is asked for, the query and a posted form together. */
  params: URLSearchParams;
  /** It carries a request object: what it asks for cannot be read here. */
  hidden: boolean;
}

/** A request the app pushed to Keycloak itself, with its own credentials (RFC 9126). */
const PUSHED = 'urn:ietf:params:oauth:request_uri:';

/**
 * The app sign-in a request is, or null when the gate has no say in it: another
 * client, another realm, a request the app pushed itself, or the gate's own
 * login hop, whose code comes back to the gate and to nobody else.
 *
 * Only for parameters `checkAuthorizationRequest` found plain: each is there
 * once, whatever its case.
 */
export function appSignIn(
  request: { uri: string; body?: string },
  gate: { realm: string; returnUri: string },
): AppSignIn | null {
  const at = request.uri.indexOf('?');
  const query = at === -1 ? '' : request.uri.slice(at + 1);
  const params = new URLSearchParams([query, request.body ?? ''].filter(Boolean).join('&'));

  const app = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-app$/.exec(params.get('client_id') ?? '');
  if (!app) return null;

  const path = pathSegments(at === -1 ? request.uri : request.uri.slice(0, at));
  // Another realm only when it is plainly named: one spelled in some other way
  // may be this one to Keycloak.
  const realm = path[path.indexOf('realms') + 1] ?? '';
  if (realm !== gate.realm && /^[A-Za-z0-9_-]+$/.test(realm)) return null;

  const objects = [...params].filter(([name]) => /^request(?:_uri)?$/i.test(name));
  if (objects.length === 1 && objects[0][0] === 'request_uri' && objects[0][1].startsWith(PUSHED)) return null;
  const hidden = objects.length > 0;
  if (!hidden && params.get('redirect_uri') === gate.returnUri) return null;

  // The gate has one door. What this endpoint of Keycloak does, `prompt=create`
  // does there.
  if (path.at(-1)?.startsWith('registrations')) params.set('prompt', 'create');
  return { appId: app[1], params, hidden };
}

/** The segments of a path without the empty ones, its dot segments resolved. */
function pathSegments(path: string): string[] {
  try {
    return new URL(`http://keycloak${path.startsWith('/') ? '' : '/'}${path}`).pathname.split('/').filter(Boolean);
  } catch {
    return [];
  }
}
