import type { Logger } from '@saas-stack/shared';

/**
 * The one thing PayGate asks the auth-gateway about people: who they are.
 *
 * PayGate keys everything by the stack's user id and stores no address, no
 * name — by design, so an erasure has less to erase. The operator's
 * cross-app listing needs both, and it needs to search by them, so it reads
 * the gateway's cross-app directory (`/internal/users`, PLATFORM_ADMIN_KEY
 * only, docs/auth-gateway-api.md § 11.2b). Every failure here degrades to "no name" rather
 * than to a listing that will not render: a subscriptions table without
 * addresses is still a subscriptions table.
 */
export interface DirectoryUser {
  userId: string;
  email: string | null;
  name: string | null;
  enabled: boolean;
}

interface DirectoryRow {
  userId: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  enabled?: boolean;
}

export class GatewayDirectory {
  constructor(
    private readonly gatewayUrl: string,
    private readonly platformAdminKey: string,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The ids of everyone the gateway's search matches, at most one page of a hundred. */
  async searchUserIds(query: string): Promise<string[]> {
    const rows = await this.list(new URLSearchParams({ search: query, perPage: '100' }));
    return rows.map((r) => r.userId);
  }

  /** Who these ids are. Ids the gateway does not know are simply absent. */
  async usersById(ids: string[]): Promise<Map<string, DirectoryUser>> {
    const out = new Map<string, DirectoryUser>();
    const unique = [...new Set(ids)];
    // The gateway caps a page at 100; a listing page never needs more, but a
    // caller that asks for more is served in slices rather than refused.
    for (let i = 0; i < unique.length; i += 100) {
      const slice = unique.slice(i, i + 100);
      const rows = await this.list(new URLSearchParams({ ids: slice.join(','), perPage: '100' }));
      for (const r of rows) {
        const name = [r.firstName, r.lastName].filter(Boolean).join(' ').trim();
        out.set(r.userId, {
          userId: r.userId,
          email: r.email ?? null,
          name: name || null,
          enabled: r.enabled !== false,
        });
      }
    }
    return out;
  }

  private async list(params: URLSearchParams): Promise<DirectoryRow[]> {
    try {
      const res = await this.fetchImpl(`${this.gatewayUrl.replace(/\/+$/, '')}/internal/users?${params.toString()}`, {
        headers: { Authorization: `Bearer ${this.platformAdminKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.logger.warn({ status: res.status }, 'The auth-gateway refused the user directory lookup; the listing carries no names');
        return [];
      }
      const body = (await res.json()) as { data?: DirectoryRow[] };
      return Array.isArray(body.data) ? body.data : [];
    } catch (err) {
      this.logger.warn({ err }, 'The auth-gateway could not be asked who these users are; the listing carries no names');
      return [];
    }
  }
}
