/**
 * An in-memory Keycloak admin API, as a `fetch` implementation.
 *
 * Enough of `/admin/realms/{realm}` for the user, session, client and consent
 * calls the adapter makes, with Keycloak's own semantics where they matter to
 * a test: a user PUT replaces the attribute map wholesale, `?q=attr:value`
 * filters on an attribute, a `username` term is an infix match, and a session
 * lists the clients it holds. Every call is recorded, so a test can assert
 * what was SENT and not only what came back.
 */
import { randomUUID } from 'node:crypto';

export interface StubUser {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  emailVerified?: boolean;
  enabled?: boolean;
  attributes?: Record<string, string[]>;
  credentials?: unknown[];
}

export interface StubSession {
  id: string;
  userId: string;
  /** client uuid -> clientId, as Keycloak returns it. */
  clients: Record<string, string>;
}

export interface RecordedCall {
  method: string;
  path: string;
  body?: unknown;
  /** The request's Content-Type, when it sent one. */
  contentType?: string;
}

export interface StubMapper {
  id?: string;
  name: string;
  protocol?: string;
  protocolMapper: string;
  config: Record<string, string>;
}

export interface StubClientScope {
  id: string;
  name: string;
  description?: string;
  protocol: string;
  attributes: Record<string, string>;
  protocolMappers: StubMapper[];
}

export interface StubComponent {
  id: string;
  name: string;
  providerId: string;
  providerType: string;
  parentId: string;
  subType: string;
  config: Record<string, string[]>;
}

let nextId = 1;
function uuid(): string {
  const n = String(nextId++).padStart(12, '0');
  return `00000000-0000-4000-8000-${n}`;
}

export interface StubIdentityProvider {
  alias: string;
  providerId: string;
  trustEmail?: boolean;
  config?: Record<string, string>;
  [key: string]: unknown;
}

export class KeycloakStub {
  readonly users = new Map<string, StubUser>();
  readonly sessions = new Map<string, StubSession>();
  /** clientId -> internal id, for the clients the realm "has". */
  readonly clients = new Map<string, string>();
  /** internal id -> what was written on the client (redirect URIs, attributes, enabled…). */
  readonly clientState = new Map<string, Record<string, unknown>>();
  /** userId -> set of clientIds with a stored consent (or an offline token; Keycloak lists both). */
  readonly consents = new Map<string, Set<string>>();
  /** userId -> the realm roles the user holds, effective (composites and groups resolved). */
  readonly realmRoles = new Map<string, string[]>();
  /** The realm's own roles, as `GET /roles` lists them. */
  readonly roleNames: string[] = ['default-roles-saas-stack', 'offline_access', 'uma_authorization'];
  /** client internal id -> the realm roles scope-mapped onto it. */
  readonly clientRealmScope = new Map<string, Set<string>>();
  /** What the realm carries beyond its name: every field a PUT wrote. */
  readonly realm: Record<string, unknown> = { browserFlow: 'browser' };
  /** alias -> the required action, as Keycloak's own defaults have it. */
  readonly requiredActions = new Map<string, Record<string, unknown>>([
    ['CONFIGURE_TOTP', { alias: 'CONFIGURE_TOTP', name: 'Configure OTP', providerId: 'CONFIGURE_TOTP', enabled: true, defaultAction: false, priority: 54, config: {} }],
    ['TERMS_AND_CONDITIONS', { alias: 'TERMS_AND_CONDITIONS', name: 'Terms and Conditions', providerId: 'TERMS_AND_CONDITIONS', enabled: true, defaultAction: true, priority: 20, config: {} }],
  ]);
  /** The browser flow, flat, as `GET /authentication/flows/browser/executions` lists it in Keycloak 26. */
  readonly browserFlow: Array<Record<string, unknown> & { id: string; requirement: string; level: number; index: number }> = [
    { id: 'exec-cookie', displayName: 'Cookie', providerId: 'auth-cookie', requirement: 'ALTERNATIVE', level: 0, index: 0 },
    { id: 'exec-forms', displayName: 'forms', authenticationFlow: true, requirement: 'ALTERNATIVE', level: 0, index: 4 },
    { id: 'exec-pw', displayName: 'Username Password Form', providerId: 'auth-username-password-form', requirement: 'REQUIRED', level: 1, index: 0 },
    { id: 'exec-2fa', displayName: 'Browser - Conditional 2FA', authenticationFlow: true, requirement: 'CONDITIONAL', level: 1, index: 1 },
    { id: 'exec-cond', displayName: 'Condition - user configured', providerId: 'conditional-user-configured', requirement: 'REQUIRED', level: 2, index: 0 },
    { id: 'exec-otp', displayName: 'OTP Form', providerId: 'auth-otp-form', requirement: 'ALTERNATIVE', level: 2, index: 2 },
  ];
  /** The "first broker login" flow's review step and its config, as Keycloak 26 creates them. */
  readonly firstBrokerFlow: Array<{ id: string; providerId: string; requirement: string; authenticationConfig?: string }> = [
    { id: 'exec-review', providerId: 'idp-review-profile', requirement: 'REQUIRED', authenticationConfig: 'cfg-review' },
    { id: 'exec-create', providerId: 'idp-create-user-if-unique', requirement: 'ALTERNATIVE' },
  ];
  /** config id -> authenticator config. */
  /** The realm's identity providers, by alias, with their secrets masked as Keycloak answers them. */
  readonly identityProviders = new Map<string, StubIdentityProvider>();
  readonly authConfigs = new Map<string, { id: string; alias: string; config: Record<string, string> }>([
    ['cfg-review', { id: 'cfg-review', alias: 'review profile config', config: { 'update.profile.on.first.login': 'missing' } }],
  ]);
  readonly calls: RecordedCall[] = [];
  /** Answer every admin call with this status once; a test's way to break Keycloak. */
  failNextWith?: number;
  /**
   * Answer every call matching one of these with its status, for as long as it
   * is listed: a test's way to break Keycloak for ONE client and not the rest.
   */
  readonly failWhen: Array<{ method: string; path: RegExp; status: number }> = [];
  /** client internal id -> how many offline sessions it holds. Online sessions are `sessions`. */
  readonly offlineSessions = new Map<string, number>();

  // ── What MCP authorization writes, with Keycloak 26.7's semantics as measured:
  // a scope PUT leaves its mappers alone, a duplicate mapper name is a 409, a
  // mapper PUT may even change the type, a repeated default-optional PUT is a
  // 409, deleting a scope drops it from the realm's default-optional list, and
  // a client-policies PUT replaces the whole list.
  readonly clientScopes = new Map<string, StubClientScope>();
  readonly defaultOptionalScopes = new Set<string>();
  /** The realm's default-DEFAULT scopes, which a new client holds without asking. */
  readonly defaultDefaultScopes = new Set<string>();
  /** client internal id -> the scope ids attached to it as optional. */
  readonly clientOptionalScopes = new Map<string, Set<string>>();
  /** client internal id -> the scope ids attached to it as default. */
  readonly clientDefaultScopes = new Map<string, Set<string>>();
  readonly components: StubComponent[] = [];
  clientProfiles: Array<Record<string, unknown>> = [];
  clientPolicies: Array<Record<string, unknown>> = [];
  /** Whether this Keycloak runs with `--features=cimd`. */
  cimdFeature = true;
  /**
   * The realm's localization texts: locale -> key -> text, as
   * `/admin/realms/{realm}/localization` serves them. A text is stored as it
   * was PUT (text/plain), and a locale left without texts is no longer listed.
   */
  readonly localization = new Map<string, Map<string, string>>();

  addClientScope(scope: {
    name: string;
    description?: string;
    protocol?: string;
    attributes?: Record<string, string>;
    protocolMappers?: StubMapper[];
  }): StubClientScope {
    const stored: StubClientScope = {
      name: scope.name,
      description: scope.description,
      protocol: scope.protocol ?? 'openid-connect',
      attributes: { ...(scope.attributes ?? {}) },
      id: uuid(),
      protocolMappers: (scope.protocolMappers ?? []).map((m) => ({ ...m, id: m.id ?? uuid() })),
    };
    this.clientScopes.set(stored.id, stored);
    return stored;
  }

  addComponent(component: Omit<StubComponent, 'id' | 'parentId' | 'providerType'>): StubComponent {
    const stored: StubComponent = {
      parentId: 'realm-uuid',
      providerType: 'org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy',
      ...component,
      id: uuid(),
    };
    this.components.push(stored);
    return stored;
  }

  anonymousPolicy(providerId: string): StubComponent | undefined {
    return this.components.find((c) => c.subType === 'anonymous' && c.providerId === providerId);
  }

  scopeNamed(name: string): StubClientScope | undefined {
    return [...this.clientScopes.values()].find((s) => s.name === name);
  }

  addUser(user: Omit<StubUser, 'id'> & { id?: string }): StubUser {
    const id = user.id ?? uuid();
    const stored: StubUser = { enabled: true, emailVerified: false, ...user, id };
    this.users.set(id, stored);
    return stored;
  }

  addClient(clientId: string, id: string = uuid()): string {
    this.clients.set(clientId, id);
    return id;
  }

  /**
   * A client as anonymous dynamic registration leaves it: Keycloak uses the
   * generated UUID as BOTH its internal id and its clientId.
   */
  addDcrClient(id: string = randomUUID()): string {
    return this.addClient(id, id);
  }

  /**
   * A client as Keycloak's CIMD feature leaves it: an internal id of its own,
   * the document's URL as its clientId, and when the document has to be
   * fetched again. It holds the scopes that were the realm's default-optional
   * ones at that moment.
   */
  addDocumentClient(url: string, state: Record<string, unknown> = {}): string {
    const id = this.addClient(url);
    this.clientState.set(id, {
      publicClient: true,
      consentRequired: true,
      fullScopeAllowed: false,
      attributes: { 'cimd.cache.expiry.time.in.sec': '1797907515' },
      ...state,
    });
    this.clientOptionalScopes.set(id, new Set(this.defaultOptionalScopes));
    return id;
  }

  addSession(userId: string, clientIds: string[]): StubSession {
    const clients: Record<string, string> = {};
    for (const c of clientIds) clients[this.clients.get(c) ?? uuid()] = c;
    const session = { id: uuid(), userId, clients };
    this.sessions.set(session.id, session);
    return session;
  }

  callsTo(method: string, pathRe: RegExp): RecordedCall[] {
    return this.calls.filter((c) => c.method === method && pathRe.test(c.path));
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    let body: unknown;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    const contentType = new Headers(init?.headers).get('content-type') ?? undefined;
    this.calls.push({ method, path: url.pathname + url.search, body, ...(contentType ? { contentType } : {}) });
    if (this.failNextWith !== undefined && url.pathname.startsWith('/admin/')) {
      const status = this.failNextWith;
      this.failNextWith = undefined;
      return this.json(status, { error: 'stub failure' });
    }
    const failure = this.failWhen.find((f) => f.method === method && f.path.test(url.pathname));
    if (failure) return this.json(failure.status, { error: 'stub failure' });
    return this.route(method, url, body, rawBody, contentType);
  };

  private json(status: number, payload: unknown, headers: Record<string, string> = {}): Response {
    return new Response(payload === undefined ? null : JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }

  private route(method: string, url: URL, body: unknown, rawBody?: string, contentType = ''): Response {
    const p = url.pathname;

    if (p === '/realms/master/protocol/openid-connect/token') {
      return this.json(200, { access_token: 'stub-admin-token', expires_in: 300 });
    }
    if (p.match(/^\/realms\/[^/]+\/\.well-known\/oauth-authorization-server$/)) {
      return this.json(200, {
        issuer: `${url.origin}${p.slice(0, p.indexOf('/.well-known'))}`,
        ...(this.cimdFeature ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (p === '/realms/master') return this.json(200, { realm: 'master' });
    if (p.match(/^\/admin\/realms\/[^/]+\/client-session-stats$/) && method === 'GET') {
      const stats = [...this.clients].map(([clientId, id]) => ({
        id,
        clientId,
        active: String([...this.sessions.values()].filter((s) => id in s.clients).length),
        offline: String(this.offlineSessions.get(id) ?? 0),
      }));
      return this.json(200, stats.filter((s) => s.active !== '0' || s.offline !== '0'));
    }
    if (p === '/admin/serverinfo') {
      return this.json(200, { themes: { login: [{ name: 'saas-stack' }, { name: 'keycloak' }] } });
    }

    let m: RegExpMatchArray | null;

    // ── users ──
    if (p.match(/^\/admin\/realms\/[^/]+\/users$/)) {
      if (method === 'POST') {
        const u = body as Omit<StubUser, 'id'>;
        for (const existing of this.users.values()) {
          if (existing.username === u.username) {
            return this.json(409, { errorMessage: 'User exists with same username' });
          }
        }
        const created = this.addUser(u);
        return this.json(201, undefined, { location: `${url.origin}${p}/${created.id}` });
      }
      if (method === 'GET') {
        const first = this.first(url);
        return this.json(200, this.filter(url).slice(first, first + this.max(url)));
      }
    }
    if (p.match(/^\/admin\/realms\/[^/]+\/users\/count$/) && method === 'GET') {
      return this.json(200, this.filter(url).length);
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)$/))) {
      const user = this.users.get(m[1]);
      if (!user) return this.json(404, { error: 'User not found' });
      if (method === 'GET') return this.json(200, user);
      if (method === 'PUT') {
        // What the body does not name stays. With attributes in it, the map is
        // replaced as a whole, and the name and the address count as part of
        // it: one that is missing is cleared.
        const { attributes, email, firstName, lastName, ...account } = body as Partial<StubUser>;
        Object.assign(user, account);
        const profile = { email, firstName, lastName };
        if (attributes) Object.assign(user, profile, { attributes });
        else Object.assign(user, Object.fromEntries(Object.entries(profile).filter(([, v]) => v !== undefined)));
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        this.users.delete(m[1]);
        return new Response(null, { status: 204 });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)\/(reset-password|execute-actions-email)$/))) {
      if (!this.users.has(m[1])) return this.json(404, { error: 'User not found' });
      return new Response(null, { status: 204 });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)\/logout$/)) && method === 'POST') {
      for (const [id, s] of this.sessions) if (s.userId === m[1]) this.sessions.delete(id);
      return new Response(null, { status: 204 });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)\/sessions$/)) && method === 'GET') {
      const userId = m[1];
      const list = [...this.sessions.values()].filter((s) => s.userId === userId);
      return this.json(200, list.map((s) => ({ id: s.id, userId: s.userId, clients: s.clients })));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)\/consents$/)) && method === 'GET') {
      if (!this.users.has(m[1])) return this.json(404, { error: 'User not found' });
      return this.json(200, [...(this.consents.get(m[1]) ?? [])].map((clientId) => ({ clientId, grantedClientScopes: [] })));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)\/role-mappings\/realm\/composite$/)) && method === 'GET') {
      if (!this.users.has(m[1])) return this.json(404, { error: 'User not found' });
      return this.json(200, (this.realmRoles.get(m[1]) ?? ['default-roles-saas-stack']).map((name) => ({ id: `role-${name}`, name })));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/users\/([^/]+)\/consents\/([^/]+)$/)) && method === 'DELETE') {
      const set = this.consents.get(m[1]);
      const clientId = decodeURIComponent(m[2]);
      if (!set?.has(clientId)) return this.json(404, { error: 'Consent nor offline token not found' });
      set.delete(clientId);
      return new Response(null, { status: 204 });
    }
    if (p.match(/^\/admin\/realms\/[^/]+\/users\/[^/]+\/federated-identity$/) && method === 'GET') {
      return this.json(200, []);
    }

    // ── sessions ──
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/sessions\/([^/]+)$/)) && method === 'DELETE') {
      if (!this.sessions.delete(m[1])) return this.json(404, { error: 'Session not found' });
      return new Response(null, { status: 204 });
    }

    // ── the realm ──
    if (p === '/admin/realms' && method === 'POST') {
      // The shared realm exists on every stack that has booted once.
      return this.json(409, { errorMessage: 'Conflict detected. See logs for details' });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+$/))) {
      if (method === 'PUT') {
        // Keycloak's realm PUT is partial: only the fields sent change. The
        // device flow's lifetimes are the exception: unsent, they go back to
        // Keycloak's default (DefaultExportImportManager.updateRealm).
        Object.assign(this.realm, { oauth2DeviceCodeLifespan: 600 }, body as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }
      if (method === 'GET') return this.json(200, { id: 'realm-uuid', realm: m[0].split('/').pop(), enabled: true, ...this.realm });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/authentication\/required-actions\/([^/]+)$/))) {
      const alias = m[1];
      if (method === 'PUT') {
        this.requiredActions.set(alias, { ...(this.requiredActions.get(alias) ?? {}), ...(body as Record<string, unknown>) });
        return new Response(null, { status: 204 });
      }
      if (method === 'GET') {
        const action = this.requiredActions.get(alias);
        return action ? this.json(200, action) : this.json(404, { error: 'Required action not found' });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/authentication\/config\/([^/]+)$/))) {
      const cfg = this.authConfigs.get(m[1]);
      if (!cfg) return this.json(404, { error: 'Could not find authenticator config' });
      if (method === 'GET') return this.json(200, cfg);
      if (method === 'PUT') {
        this.authConfigs.set(m[1], { ...cfg, ...(body as Record<string, unknown>), id: m[1] } as typeof cfg);
        return new Response(null, { status: 204 });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/authentication\/executions\/([^/]+)\/config$/)) && method === 'POST') {
      const execution = this.firstBrokerFlow.find((e) => e.id === m![1]);
      if (!execution) return this.json(404, { error: 'Execution not found' });
      const id = `cfg-${this.authConfigs.size + 1}`;
      this.authConfigs.set(id, { id, ...(body as { alias: string; config: Record<string, string> }) });
      execution.authenticationConfig = id;
      return new Response(null, { status: 201 });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/authentication\/flows\/([^/]+)\/executions$/)) && decodeURIComponent(m[1]) === 'first broker login') {
      if (method === 'GET') return this.json(200, this.firstBrokerFlow);
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/authentication\/flows\/([^/]+)\/executions$/))) {
      if (m[1] !== 'browser') return this.json(404, { error: 'Flow not found' });
      if (method === 'GET') return this.json(200, this.browserFlow);
      if (method === 'PUT') {
        const rep = body as { id: string; requirement: string };
        const execution = this.browserFlow.find((e) => e.id === rep.id);
        if (!execution) return this.json(404, { error: 'Execution not found' });
        execution.requirement = rep.requirement;
        return new Response(null, { status: 204 });
      }
    }

    // ── realm roles and role scope ──
    if (p.match(/^\/admin\/realms\/[^/]+\/roles$/) && method === 'GET') {
      return this.json(200, this.roleNames.map((name) => ({ id: `role-${name}`, name })));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)\/scope-mappings\/realm$/))) {
      if (![...this.clients.values()].includes(m[1])) return this.json(404, { error: 'Could not find client' });
      const held = this.clientRealmScope.get(m[1]) ?? new Set<string>();
      if (method === 'GET') return this.json(200, [...held].map((name) => ({ id: `role-${name}`, name })));
      if (method === 'POST') {
        for (const role of body as Array<{ id: string; name: string }>) {
          if (!this.roleNames.includes(role.name) || role.id !== `role-${role.name}`) return this.json(404, { error: 'Could not find role' });
          held.add(role.name);
        }
        this.clientRealmScope.set(m[1], held);
        return new Response(null, { status: 204 });
      }
    }
    // ── clients ──
    if (p.match(/^\/admin\/realms\/[^/]+\/clients$/)) {
      if (method === 'GET') {
        const wanted = url.searchParams.get('clientId');
        // `?q=key:value` filters on a client attribute, as Keycloak's does.
        const q = url.searchParams.get('q');
        const [qKey, qValue] = q ? [q.slice(0, q.indexOf(':')), q.slice(q.indexOf(':') + 1)] : [];
        const list = [...this.clients.entries()]
          .filter(([clientId]) => !wanted
            || (url.searchParams.get('search') === 'true' ? clientId.toLowerCase().includes(wanted.toLowerCase()) : clientId === wanted))
          .filter(([, id]) =>
            !qKey || ((this.clientState.get(id)?.attributes as Record<string, string> | undefined)?.[qKey] === qValue))
          .map(([clientId, id]) => this.clientRepresentation(clientId, id));
        // Keycloak pages only when asked to; without `first`/`max` it answers
        // with every client.
        if (!url.searchParams.has('first') && !url.searchParams.has('max')) return this.json(200, list);
        const first = this.first(url);
        return this.json(200, list.slice(first, first + this.max(url)));
      }
      if (method === 'POST') {
        const rep = body as { clientId: string; redirectUris?: string[]; webOrigins?: string[] };
        if (this.clients.has(rep.clientId)) return this.json(409, { errorMessage: 'Client already exists' });
        const id = this.addClient(rep.clientId);
        this.clientState.set(id, { ...rep });
        // As Keycloak does (AbstractLoginProtocolFactory hands a new client the
        // realm's lists, RepresentationToModel.updateClientScopes then replaces
        // them): a client created WITHOUT scope lists gets the realm's default
        // and default-optional scopes (every MCP app's, in a shared realm); one
        // created with either list gets exactly what the lists name.
        const named = (names: string[]) =>
          new Set([...this.clientScopes.values()].filter((sc) => names.includes(sc.name)).map((sc) => sc.id));
        const asked = body as { defaultClientScopes?: string[]; optionalClientScopes?: string[] };
        const listed = asked.optionalClientScopes !== undefined || asked.defaultClientScopes !== undefined;
        this.clientOptionalScopes.set(id, listed ? named(asked.optionalClientScopes ?? []) : new Set(this.defaultOptionalScopes));
        this.clientDefaultScopes.set(id, listed ? named(asked.defaultClientScopes ?? []) : new Set(this.defaultDefaultScopes));
        return this.json(201, undefined, { location: `${url.origin}${p}/${id}` });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)$/))) {
      const id = m[1];
      const clientId = [...this.clients.entries()].find(([, v]) => v === id)?.[0];
      if (!clientId) return this.json(404, { error: 'Client not found' });
      if (method === 'GET') return this.json(200, this.clientRepresentation(clientId, id));
      if (method === 'PUT') {
        // Keycloak MERGES a client's attribute map on PUT: a key it is not
        // sent is kept, and an empty value removes one (checked against
        // 26.7.3). Every other field is replaced when it is sent.
        const current = this.clientState.get(id) ?? {};
        const rep = body as Record<string, unknown>;
        const next: Record<string, unknown> = { ...current, ...rep };
        if (rep.attributes !== undefined) {
          const merged: Record<string, string> = { ...((current.attributes as Record<string, string>) ?? {}) };
          for (const [key, value] of Object.entries(rep.attributes as Record<string, string>)) {
            if (value === '' || value === null) delete merged[key];
            else merged[key] = value;
          }
          next.attributes = merged;
        }
        this.clientState.set(id, next);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        this.clients.delete(clientId);
        this.clientState.delete(id);
        return new Response(null, { status: 204 });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)\/(session-count|offline-session-count)$/)) && method === 'GET') {
      const id = m[1];
      if (![...this.clients.values()].includes(id)) return this.json(404, { error: 'Could not find client' });
      const count = m[2] === 'session-count'
        ? [...this.sessions.values()].filter((s) => id in s.clients).length
        : this.offlineSessions.get(id) ?? 0;
      return this.json(200, { count });
    }
    if (p.match(/^\/admin\/realms\/[^/]+\/clients\/[^/]+\/protocol-mappers\/models$/)) {
      if (method === 'POST') return new Response(null, { status: 201 });
      if (method === 'GET') return this.json(200, []);
    }

    // ── client scopes ──
    if (p.match(/^\/admin\/realms\/[^/]+\/client-scopes$/)) {
      if (method === 'GET') return this.json(200, [...this.clientScopes.values()]);
      if (method === 'POST') {
        const rep = body as StubClientScope;
        if (this.scopeNamed(rep.name)) return this.json(409, { errorMessage: `Client Scope ${rep.name} already exists` });
        const created = this.addClientScope(rep);
        return this.json(201, undefined, { location: `${url.origin}${p}/${created.id}` });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/client-scopes\/([^/]+)$/))) {
      const scope = this.clientScopes.get(m[1]);
      if (!scope) return this.json(404, { error: 'Could not find client scope' });
      if (method === 'GET') return this.json(200, scope);
      if (method === 'PUT') {
        // Keycloak updates name, description, protocol and attributes; the
        // mappers of a scope are only ever changed through their own routes.
        const rep = body as Partial<StubClientScope>;
        Object.assign(scope, {
          name: rep.name ?? scope.name,
          description: rep.description,
          protocol: rep.protocol ?? scope.protocol,
          attributes: rep.attributes ?? {},
        });
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        this.clientScopes.delete(m[1]);
        this.defaultOptionalScopes.delete(m[1]);
        for (const set of this.clientOptionalScopes.values()) set.delete(m[1]);
        return new Response(null, { status: 204 });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/client-scopes\/([^/]+)\/protocol-mappers\/models$/))) {
      const scope = this.clientScopes.get(m[1]);
      if (!scope) return this.json(404, { error: 'Could not find client scope' });
      if (method === 'GET') return this.json(200, scope.protocolMappers);
      if (method === 'POST') {
        const rep = body as StubMapper;
        if (scope.protocolMappers.some((x) => x.name === rep.name)) {
          return this.json(409, { errorMessage: 'Protocol mapper exists with same name' });
        }
        scope.protocolMappers.push({ ...rep, id: uuid() });
        return new Response(null, { status: 201 });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/client-scopes\/([^/]+)\/protocol-mappers\/models\/([^/]+)$/)) && method === 'PUT') {
      const scope = this.clientScopes.get(m[1]);
      const index = scope?.protocolMappers.findIndex((x) => x.id === m![2]) ?? -1;
      if (!scope || index === -1) return this.json(404, { error: 'Model not found' });
      scope.protocolMappers[index] = { ...(body as StubMapper), id: m[2] };
      return new Response(null, { status: 204 });
    }
    if (p.match(/^\/admin\/realms\/[^/]+\/default-default-client-scopes$/) && method === 'GET') {
      return this.json(200, [...this.defaultDefaultScopes].map((id) => ({ id, name: this.clientScopes.get(id)?.name })));
    }
    if (p.match(/^\/admin\/realms\/[^/]+\/default-optional-client-scopes$/) && method === 'GET') {
      return this.json(200, [...this.defaultOptionalScopes].map((id) => ({ id, name: this.clientScopes.get(id)?.name })));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/default-optional-client-scopes\/([^/]+)$/))) {
      if (!this.clientScopes.has(m[1])) return this.json(404, { error: 'Client scope not found' });
      if (method === 'PUT') {
        if (this.defaultOptionalScopes.has(m[1])) return this.json(409, { error: 'conflict', error_description: 'Duplicate resource error' });
        this.defaultOptionalScopes.add(m[1]);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        if (!this.defaultOptionalScopes.delete(m[1])) return this.json(404, { error: 'Client scope not found' });
        return new Response(null, { status: 204 });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)\/optional-client-scopes\/([^/]+)$/)) && method === 'PUT') {
      if (!this.clientScopes.has(m[2])) return this.json(404, { error: 'Client scope not found' });
      const set = this.clientOptionalScopes.get(m[1]) ?? new Set<string>();
      set.add(m[2]);
      this.clientOptionalScopes.set(m[1], set);
      return new Response(null, { status: 204 });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)\/(optional|default)-client-scopes$/)) && method === 'GET') {
      const held = (m[2] === 'optional' ? this.clientOptionalScopes : this.clientDefaultScopes).get(m[1]) ?? new Set<string>();
      return this.json(200, [...held].map((id) => ({ id, name: this.clientScopes.get(id)?.name })));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)\/(optional|default)-client-scopes\/([^/]+)$/)) && method === 'DELETE') {
      const set = (m[2] === 'optional' ? this.clientOptionalScopes : this.clientDefaultScopes).get(m[1]);
      if (!set?.delete(m[3])) return this.json(404, { error: 'Client scope not found' });
      return new Response(null, { status: 204 });
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/clients\/([^/]+)\/default-client-scopes\/([^/]+)$/)) && method === 'PUT') {
      if (!this.clientScopes.has(m[2])) return this.json(404, { error: 'Client scope not found' });
      const set = this.clientDefaultScopes.get(m[1]) ?? new Set<string>();
      set.add(m[2]);
      this.clientDefaultScopes.set(m[1], set);
      return new Response(null, { status: 204 });
    }

    // ── client-registration policies (components) ──
    if (p.match(/^\/admin\/realms\/[^/]+\/components$/)) {
      if (method === 'GET') {
        const type = url.searchParams.get('type');
        return this.json(200, this.components.filter((c) => !type || c.providerType === type));
      }
      if (method === 'POST') {
        const created = this.addComponent(body as StubComponent);
        return this.json(201, undefined, { location: `${url.origin}${p}/${created.id}` });
      }
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/components\/([^/]+)$/))) {
      const index = this.components.findIndex((c) => c.id === m![1]);
      if (index === -1) return this.json(404, { error: 'Could not find component' });
      if (method === 'PUT') {
        this.components[index] = { ...(body as StubComponent), id: m[1] };
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        this.components.splice(index, 1);
        return new Response(null, { status: 204 });
      }
    }

    // ── client policies ──
    if (p.match(/^\/admin\/realms\/[^/]+\/client-policies\/profiles$/)) {
      if (method === 'GET') return this.json(200, { profiles: this.clientProfiles });
      if (method === 'PUT') {
        const { profiles } = body as { profiles: Array<Record<string, unknown>> };
        const alien = profiles.find((profile) => !this.cimdFeature && JSON.stringify(profile).includes('client-id-metadata-document'));
        if (alien) return this.json(400, { errorMessage: `Profile ${String(alien.name)} contains invalid executor` });
        this.clientProfiles = (body as { profiles: Array<Record<string, unknown>> }).profiles;
        return new Response(null, { status: 204 });
      }
    }
    if (p.match(/^\/admin\/realms\/[^/]+\/client-policies\/policies$/)) {
      if (method === 'GET') return this.json(200, { policies: this.clientPolicies });
      if (method === 'PUT') {
        const { policies } = body as { policies: Array<Record<string, unknown>> };
        // As measured on 26.8.4: a policy may only name conditions this
        // server has, and `client-id-uri` comes with the CIMD feature.
        const alien = policies.find((policy) => !this.cimdFeature && JSON.stringify(policy).includes('client-id-uri'));
        if (alien) return this.json(400, { errorMessage: `Policy ${String(alien.name)} contains invalid condition client-id-uri` });
        const profiles = new Set(this.clientProfiles.map((profile) => profile.name));
        if (policies.some((policy) => (policy.profiles as string[]).some((name) => !profiles.has(name)))) {
          return this.json(400, { errorMessage: 'Policy refers to a profile that does not exist' });
        }
        this.clientPolicies = policies;
        return new Response(null, { status: 204 });
      }
    }

    // ── realm localization texts (Keycloak 26.7: RealmLocalizationResource) ──
    if (p.match(/^\/admin\/realms\/[^/]+\/localization$/) && method === 'GET') {
      return this.json(200, [...this.localization.entries()].filter(([, texts]) => texts.size > 0).map(([l]) => l).sort());
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/localization\/([^/]+)$/)) && method === 'GET') {
      return this.json(200, Object.fromEntries(this.localization.get(decodeURIComponent(m[1])) ?? []));
    }
    if ((m = p.match(/^\/admin\/realms\/[^/]+\/localization\/([^/]+)\/([^/]+)$/))) {
      const locale = decodeURIComponent(m[1]);
      const key = decodeURIComponent(m[2]);
      if (method === 'PUT') {
        // @Consumes(TEXT_PLAIN): anything else is a 415, as in Keycloak.
        if (!contentType.startsWith('text/plain')) return this.json(415, { error: 'Unsupported Media Type' });
        const texts = this.localization.get(locale) ?? new Map<string, string>();
        texts.set(key, rawBody ?? '');
        this.localization.set(locale, texts);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        const texts = this.localization.get(locale);
        if (!texts?.delete(key)) return this.json(404, { error: 'Localization text not found' });
        if (texts.size === 0) this.localization.delete(locale);
        return new Response(null, { status: 204 });
      }
    }

    // ── identity providers ──
    if (p.match(/^\/admin\/realms\/[^/]+\/identity-provider\/instances$/)) {
      if (method === 'GET') return this.json(200, [...this.identityProviders.values()]);
      if (method === 'POST') {
        const idp = body as StubIdentityProvider;
        this.identityProviders.set(idp.alias, idp);
        return new Response(null, { status: 201 });
      }
    }
    const idpMatch = p.match(/^\/admin\/realms\/[^/]+\/identity-provider\/instances\/([^/]+)$/);
    if (idpMatch) {
      const alias = decodeURIComponent(idpMatch[1]);
      const idp = this.identityProviders.get(alias);
      if (!idp) return this.json(404, { error: 'HTTP 404 Not Found' });
      if (method === 'GET') return this.json(200, idp);
      if (method === 'PUT') {
        this.identityProviders.set(alias, body as StubIdentityProvider);
        return new Response(null, { status: 204 });
      }
    }

    return this.json(404, { error: `stub has no route for ${method} ${p}` });
  }

  private clientRepresentation(clientId: string, id: string): Record<string, unknown> {
    const state = this.clientState.get(id) ?? {};
    return {
      id,
      clientId,
      name: clientId,
      secret: `secret-of-${clientId}`,
      redirectUris: [],
      webOrigins: [],
      enabled: true,
      publicClient: false,
      ...state,
    };
  }

  private first(url: URL): number {
    return Number(url.searchParams.get('first') ?? 0);
  }
  private max(url: URL): number {
    return Number(url.searchParams.get('max') ?? 100);
  }

  private filter(url: URL): StubUser[] {
    const q = url.searchParams.get('q');
    const email = url.searchParams.get('email');
    const username = url.searchParams.get('username');
    const search = url.searchParams.get('search');
    const enabled = url.searchParams.get('enabled');
    return [...this.users.values()].filter((u) => {
      if (q) {
        for (const pair of q.split(' ')) {
          const [k, v] = pair.split(':');
          if (!(u.attributes?.[k] ?? []).includes(v)) return false;
        }
      }
      if (email && (u.email ?? '').toLowerCase() !== email.toLowerCase()) return false;
      if (username && !(u.username ?? '').toLowerCase().includes(username.toLowerCase())) return false;
      if (search && !JSON.stringify(u).toLowerCase().includes(search.toLowerCase())) return false;
      if (enabled !== null && String(u.enabled ?? true) !== enabled) return false;
      return true;
    });
  }
}
