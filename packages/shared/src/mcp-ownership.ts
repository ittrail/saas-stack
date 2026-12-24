import type { McpConfig } from './types/auth-provider.js';

/** The realm's cap on registered MCP clients unless `MCP_DCR_MAX_CLIENTS` says otherwise. */
export const MCP_DCR_DEFAULT_MAX_CLIENTS = 5000;

/**
 * WHOSE IS AN MCP SCOPE?
 *
 * Every app of the stack shares one realm, and a client scope there carries
 * the audience of one app. So a scope has one owner, and the rule for finding
 * it is stated once, for the platform API, the auth gateway and its Keycloak
 * adapter:
 *
 *   1. The name says it. Scopes are named `<appId>:<resource>:<action>`
 *      (docs/mcp.md), so a scope whose first part is the id of a registered
 *      app is that app's, whether or not the app declares it at the moment.
 *   2. Otherwise it is the app that declares it, and the one registered
 *      first when several do.
 */
export interface AppMcpNames {
  appId: string;
  /** The names in the app's `mcp.scopes`; empty for an app without MCP. */
  scopes: string[];
  /** The app's `mcp.resourceUrl`, when it has one. */
  resourceUrl?: string;
}

/** What an app's stored configuration declares for MCP. Reads anything: the column is free JSON. */
export function appMcpNames(app: { appId: string; config: unknown }): AppMcpNames {
  const mcp = (app.config as { mcp?: { resourceUrl?: unknown; scopes?: unknown } } | null | undefined)?.mcp;
  const scopes = Array.isArray(mcp?.scopes) ? mcp.scopes : [];
  return {
    appId: app.appId,
    scopes: scopes
      .map((scope: { name?: unknown } | null) => scope?.name)
      .filter((name): name is string => typeof name === 'string'),
    ...(typeof mcp?.resourceUrl === 'string' ? { resourceUrl: mcp.resourceUrl } : {}),
  };
}

/**
 * The apps in the order their claims count: as given (oldest first), and a
 * soft-deleted one after all the others. It keeps the names that begin with
 * its id, because registering it again brings it back.
 */
export function mcpClaimants(rows: ReadonlyArray<{ appId: string; config: unknown; deletedAt?: Date | null }>): AppMcpNames[] {
  return [...rows.filter((row) => !row.deletedAt), ...rows.filter((row) => row.deletedAt)].map(appMcpNames);
}

/** The app an MCP scope belongs to, or undefined when no app has a claim to it. `apps`: oldest first. */
export function mcpScopeOwner(apps: readonly AppMcpNames[], scope: string): string | undefined {
  const named = scope.includes(':') ? scope.slice(0, scope.indexOf(':')) : undefined;
  return (apps.find((app) => app.appId === named) ?? apps.find((app) => app.scopes.includes(scope)))?.appId;
}

/** Whether two resource identifiers name one resource: a trailing slash and the host's spelling make no difference. */
export function sameMcpResource(a: string | undefined, b: string | undefined): boolean {
  const bare = (url: string) => (URL.canParse(url) ? new URL(url).href : url).replace(/\/+$/, '');
  return a !== undefined && b !== undefined && bare(a) === bare(b);
}

/** The app a resource belongs to: the first that declares it. `apps`: oldest first. */
export function mcpResourceOwner(apps: readonly AppMcpNames[], resourceUrl: string): string | undefined {
  return apps.find((app) => sameMcpResource(app.resourceUrl, resourceUrl))?.appId;
}

export interface McpClaimProblem {
  code: 'MCP_SCOPE_TAKEN' | 'MCP_RESOURCE_TAKEN';
  message: string;
}

export function mcpScopeTaken(scope: string, why: string): McpClaimProblem {
  return {
    code: 'MCP_SCOPE_TAKEN',
    message: `mcp.scopes: '${scope}' ${why}. Name an app's own scopes <appId>:<resource>:<action>.`,
  };
}

export function mcpResourceTaken(resourceUrl: string, owner: string): McpClaimProblem {
  return {
    code: 'MCP_RESOURCE_TAKEN',
    message: `mcp.resourceUrl: '${resourceUrl}' is the resource of the app '${owner}'; tokens for it are that app's.`,
  };
}

/** Why an app may not declare these scopes and this resource, or null. `apps`: what is stored, oldest first. */
export function mcpClaimProblem(
  apps: readonly AppMcpNames[],
  appId: string,
  declared: Pick<McpConfig, 'resourceUrl' | 'scopes'>,
): McpClaimProblem | null {
  for (const { name } of declared.scopes) {
    const owner = mcpScopeOwner(apps, name);
    if (owner !== undefined && owner !== appId) return mcpScopeTaken(name, `belongs to the app '${owner}'`);
  }
  const owner = mcpResourceOwner(apps, declared.resourceUrl);
  return owner !== undefined && owner !== appId ? mcpResourceTaken(declared.resourceUrl, owner) : null;
}
