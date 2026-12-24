/**
 * A SUSPENSION, as it is kept on the Keycloak user (docs/operations.md).
 *
 * Three attributes in the REALM-WIDE namespace — never under an app's
 * `<app>.` prefix, so no app key can read, write or strip them — beside
 * `enabled: false`. The attributes are what tell a suspension apart from a
 * plain disabled account: who did it, when, and why.
 */
import { AppError } from './errors.js';

export const SUSPENDED_AT_ATTRIBUTE = 'suspended_at';
export const SUSPENDED_BY_ATTRIBUTE = 'suspended_by';
export const SUSPENSION_REASON_ATTRIBUTE = 'suspension_reason';

export const SUSPENSION_ATTRIBUTES = [
  SUSPENDED_AT_ATTRIBUTE,
  SUSPENDED_BY_ATTRIBUTE,
  SUSPENSION_REASON_ATTRIBUTE,
] as const;

/** Longest reason stored. It is shown on a page and sent to every app. */
export const MAX_SUSPENSION_REASON_LENGTH = 500;

/** The realm role no suspension may touch (the operators of the stack). */
export const PROTECTED_REALM_ROLE = 'super-admin';

export interface UserSuspension {
  /** ISO 8601, when the suspension began. */
  at: string;
  /** The acting operator's email. */
  by: string;
  /** Free text; empty when none was given. */
  reason: string;
}

/**
 * The suspension recorded on an attribute map, or null. `suspended_at` is
 * what makes an account suspended; the other two only describe it.
 */
export function suspensionFromAttributes(
  attributes: Record<string, string | string[] | undefined> | undefined,
): UserSuspension | null {
  const first = (key: string): string => {
    const value = attributes?.[key];
    return (Array.isArray(value) ? value[0] : value) ?? '';
  };
  const at = first(SUSPENDED_AT_ATTRIBUTE);
  if (!at) return null;
  return { at, by: first(SUSPENDED_BY_ATTRIBUTE), reason: first(SUSPENSION_REASON_ATTRIBUTE) };
}

/**
 * What a suspended account refuses: a bare enable, which would leave the
 * record and tell no app, and a deletion that does not say it means that.
 */
export class UserSuspendedError extends AppError {
  constructor(refused: 'enable' | 'delete') {
    super(
      refused === 'enable'
        ? 'This account is suspended. Lift the suspension (unsuspend) to enable it: that also removes the ' +
          'suspension record and tells every app the person uses.'
        : 'This account is suspended. Without the account the suspension would be gone and the person could register ' +
          'again at once, so it is deleted only on an order that says evenIfSuspended.',
      409,
      'USER_SUSPENDED',
    );
    this.name = 'UserSuspendedError';
  }
}

/** What the Keycloak half of a suspension did, step by step. */
export interface SuspensionResult {
  userId: string;
  email: string;
  suspension: UserSuspension;
  /** Sessions the user held before the logout; null when they could not be counted. */
  sessionsEnded: number | null;
  /** Client ids whose consent or offline token was revoked. */
  consentsRevoked: string[];
  /** Steps after the disable that did not complete. The disable stands regardless. */
  warnings: string[];
  /** The apps the user is a member of (`app_access_*`). */
  apps: string[];
}
