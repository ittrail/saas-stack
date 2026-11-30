/**
 * A throwaway app for the suites that need a SECOND app beside the demo app.
 *
 * A fresh development stack has exactly one app, `test-app`, which the demo
 * app registers when it starts. A suite that proves something ACROSS apps (a
 * listing that spans two, a page that must stay closed to a stranger, an MCP
 * sign-in for an app with an `mcp` block) registers its own second app here,
 * under a name stamped with the run, and removes it again afterwards, the way
 * the lifecycle and compliance suites always have. Set the suite's app
 * variable to use an app that is already registered instead; that app is
 * then neither changed nor removed.
 */

export interface FixtureAppOptions {
  /** platform-api's base URL. */
  platformUrl: string;
  /** PLATFORM_ADMIN_KEY. */
  adminKey: string;
  appId: string;
  displayName: string;
  /** The stack's BASE_DOMAIN; the app's domain and redirect URIs live under it. */
  baseDomain: string;
  /** The port the stack is reached on locally (`8080`). */
  port: string;
  /** Further blocks of the declaration, such as `mcp`. */
  declaration?: Record<string, unknown>;
}

async function platform(
  options: Pick<FixtureAppOptions, 'platformUrl' | 'adminKey'>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${options.platformUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${options.adminKey}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

/** Registers the app, or throws with platform-api's answer. */
export async function registerFixtureApp(options: FixtureAppOptions): Promise<void> {
  const origin = `http://${options.appId}.${options.baseDomain}:${options.port}`;
  const res = await platform(options, 'POST', '/api/v1/apps', {
    app_id: options.appId,
    display_name: options.displayName,
    domain: `${options.appId}.${options.baseDomain}`,
    auth: { redirectUris: [`${origin}/callback`], webOrigins: [origin] },
    ...options.declaration,
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`could not register the fixture app ${options.appId}: ${res.status} ${res.text.slice(0, 300)}`);
  }
}

/** Removes the app for good: its Keycloak client, roles and record. Never throws. */
export async function removeFixtureApp(
  options: Pick<FixtureAppOptions, 'platformUrl' | 'adminKey' | 'appId'>,
): Promise<number> {
  try {
    const res = await platform(
      options,
      'DELETE',
      `/api/v1/apps/${encodeURIComponent(options.appId)}?hard=true&purge_licensing=true`,
    );
    return res.status;
  } catch {
    return 0;
  }
}
