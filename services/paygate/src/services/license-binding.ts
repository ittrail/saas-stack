/**
 * Which installation a licence belongs to (cluster mode, milestone 0).
 *
 * A licence binds to the first installation ("cluster") that renews it with a
 * cluster id, and every other installation is refused until the holder
 * releases it. The rule is a pure function so the whole matrix is testable
 * without a database; the service applies the outcome.
 */

export type RenewalDecision = 'as_today' | 'bind' | 'resign' | 'current' | 'bound_elsewhere';

/** A cluster id as Example mints it: 26 characters of lowercase base32. */
export const CLUSTER_ID_PATTERN = /^[a-z2-7]{26}$/;

export interface BindingRow {
  /** The cluster the row is bound to, or null while unbound. */
  clusterId: string | null;
  /** The cluster the last release freed. It may not bind again until the next release. */
  previousClusterId: string | null;
  /** The `cluster_id` claim decoded from the stored licence key. */
  keyClusterId: string | null;
}

/**
 * One `license.bound_elsewhere` mail per holder per day. The cluster id is
 * chosen by the caller, so it must not be part of the key: anyone holding a
 * copy of a bound licence could otherwise mint one mail per invented id.
 */
export function boundElsewhereDedupeKey(now: Date): string {
  return `license_bound_${now.toISOString().slice(0, 10)}`;
}

/** A holder moves a licence at most once in this long; the operator is not held to it. */
const HOLDER_RELEASE_WINDOW_MS = 7 * 86_400_000;

export function releaseAllowed(
  by: 'holder' | 'operator',
  lastReleasedAt: Date | null,
  now: Date,
): { ok: true } | { ok: false; nextAllowedAt: Date } {
  if (by === 'operator' || lastReleasedAt === null) return { ok: true };
  const nextAllowedAt = new Date(lastReleasedAt.getTime() + HOLDER_RELEASE_WINDOW_MS);
  return nextAllowedAt.getTime() <= now.getTime() ? { ok: true } : { ok: false, nextAllowedAt };
}

/**
 * Why a release request is refused before anything is read, or null.
 *
 * A release names the installation the licence moves to (Ruling 9). An open
 * release would leave the licence unbound until the next renewal, and anyone
 * holding a copy of any key ever signed for the holder could win that race and
 * keep the licence. So a HOLDER must name the target. The operator may still
 * release without one, deliberately: the next installation that renews takes it.
 */
export function releaseTargetProblem(by: 'holder' | 'operator', target: string | undefined): string | null {
  if (target !== undefined && !CLUSTER_ID_PATTERN.test(target)) {
    return 'cluster_id must be 26 characters of a-z and 2-7';
  }
  if (by === 'holder' && target === undefined) {
    return 'cluster_id is required: a holder release names the installation the licence moves to';
  }
  return null;
}

export type ReleaseDecision =
  | { action: 'release' }
  | { action: 'not_bound' }
  | { action: 'already_bound_there' }
  | { action: 'too_soon'; nextAllowedAt: Date };

/**
 * What a release of this row does. A target equal to the current binding
 * changes nothing, so it is answered before the 7-day window is consulted and
 * never uses up the holder's week. A target equal to the cluster released last
 * time is allowed: moving back is a deliberate act.
 */
export function decideRelease(
  row: { clusterId: string | null; clusterReleasedAt: Date | null },
  by: 'holder' | 'operator',
  target: string | undefined,
  now: Date,
): ReleaseDecision {
  if (row.clusterId === null) return { action: 'not_bound' };
  if (target !== undefined && target === row.clusterId) return { action: 'already_bound_there' };
  const allowed = releaseAllowed(by, row.clusterReleasedAt, now);
  if (!allowed.ok) return { action: 'too_soon', nextAllowedAt: allowed.nextAllowedAt };
  return { action: 'release' };
}

export function decideRenewal(row: BindingRow, presented: string | undefined): RenewalDecision {
  if (row.clusterId === null) {
    if (presented === undefined) return 'as_today';
    if (presented === row.previousClusterId) return 'bound_elsewhere';
    return 'bind';
  }
  if (presented === undefined || presented !== row.clusterId) return 'bound_elsewhere';
  // Bound to the presenter. The key only needs signing again when the claim
  // never made it into it (signing failed after the claim was taken).
  return row.keyClusterId === row.clusterId ? 'current' : 'resign';
}
