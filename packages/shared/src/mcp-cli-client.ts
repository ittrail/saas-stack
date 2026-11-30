/**
 * The rule for the id of an app's MCP CLI client (`mcp.cliClient.clientId`),
 * stated once for the registration schema, the SDK and the Keycloak adapter.
 */

/** Client ids the stack or Keycloak itself owns, which a CLI client may never take. */
export const RESERVED_CLIENT_IDS: ReadonlySet<string> = new Set([
  'account',
  'account-console',
  'admin-cli',
  'broker',
  'realm-management',
  'security-admin-console',
  'auth-gateway-session-check',
]);

export const CLI_CLIENT_ID_RE = /^[a-z0-9-]{3,64}$/;

/** Why a CLI client id is refused, or null when it is acceptable. */
export function cliClientIdProblem(clientId: string): string | null {
  if (!CLI_CLIENT_ID_RE.test(clientId)) return 'must be 3 to 64 lowercase letters, digits or "-"';
  if (clientId.endsWith('-app')) return 'is reserved: "<appId>-app" names an app\'s own client';
  if (RESERVED_CLIENT_IDS.has(clientId)) return 'is reserved: it names a client the stack or Keycloak manages';
  return null;
}
