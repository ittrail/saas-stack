import { PLATFORM_CONSENT_SCOPE, ValidationError } from '@saas-stack/shared';

/** What an `app_id` looks like: lowercase, digits and inner hyphens, 2–50 characters. */
export const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
export const APP_ID_MAX_LENGTH = 50;

const GERMAN_LETTERS: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' };

/**
 * The app id a pending app gets from its name when the operator gives none
 * (docs/onboarding.md).
 *
 * "Demoapp Print" → `demoapp-print`, "Bücherei" → `buecherei`. A name that
 * leaves nothing usable, or the reserved `platform`, is refused rather than
 * guessed at: the id is permanent — it names the OIDC client, the paygate
 * routes and every consent record — so the operator picks it explicitly then.
 */
export function deriveAppId(name: string): string {
  const id = name
    .toLowerCase()
    .replace(/[äöüß]/g, (c) => GERMAN_LETTERS[c])
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, APP_ID_MAX_LENGTH + 1)
    .replace(/^-+|-+$/g, '')
    .slice(0, APP_ID_MAX_LENGTH)
    .replace(/-+$/, '');

  if (id.length < 2 || !APP_ID_PATTERN.test(id)) {
    throw new ValidationError(
      `No app id can be derived from the name "${name}". Give one explicitly (app_id): ` +
        'lowercase letters, digits and hyphens, 2 to 50 characters.',
      { path: 'app_id' },
    );
  }
  if (id === PLATFORM_CONSENT_SCOPE) {
    throw new ValidationError('"platform" is a reserved app id. Give another one explicitly (app_id).', { path: 'app_id' });
  }
  return id;
}
