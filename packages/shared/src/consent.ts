import { createHash } from 'node:crypto';

/**
 * The consent documents a user has to accept, and the layers that decide which
 * they are.
 *
 * The scope `platform` is the PLATFORM terms — the operator's terms
 * for running the identity, billing and licensing platform — accepted **once,
 * ever**, at a user's first registration anywhere on the stack. It is
 * stack-owned: it arrives from the environment, it is always presented first,
 * and no registration payload can declare, rename or replace it.
 *
 * Every other scope is an **app id**, and an app declares an ORDERED LIST of
 * documents rather than one. Each entry has its own `key`, its own version,
 * its own checkbox and its own record, because a real consumer already needs
 * more than one: Other App must have its Terms accepted AND a separate Art. 28
 * Data Processing Agreement, and an app that has to build the second gate
 * itself is an app this feature failed.
 *
 *   `(scope, key, version)` identifies a document.
 *   `(user_id, scope, key, version)` identifies a decision about one.
 *
 * The app's list resolves the way `mail-templates.ts` resolves a mail:
 *
 *   Layer 1 — a **stack default** (`APP_TERMS_DEFAULT_*` on the auth-gateway),
 *             unset by default, because an operator who has not written a
 *             standard product terms document should not have one invented.
 *   Layer 2 — the app's **own declaration**: `consents` (the general form) or
 *             `terms` (the one-document shorthand) in its registration
 *             payload, beside `email` and `licensing`.
 *
 * See `docs/authentication.md`.
 */

/** The one scope no app may ever claim. */
export const PLATFORM_CONSENT_SCOPE = 'platform';

/**
 * The key of the document the singular `terms` shorthand declares, and of the
 * platform's own. `terms` is not magic anywhere else: it is simply the key an
 * app gets when it declares one document without naming it.
 */
export const DEFAULT_CONSENT_KEY = 'terms';

/**
 * A key is a stable identifier inside one app, so it is deliberately narrow:
 * it ends up in a URL-safe form value, a database column and an audit query,
 * and a key that could contain a colon or a space would make all three
 * ambiguous.
 */
export const CONSENT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * A ceiling, so a declaration cannot turn one sign-in into a wall of
 * checkboxes. Three is a lot; twenty is absurd and is where the refusal is.
 */
export const MAX_APP_CONSENT_DOCUMENTS = 20;

/** Where a document's declaration came from. Recorded, so an audit can tell. */
export type ConsentDocumentSource = 'operator' | 'app' | 'stack-default';

/** What a user did about one document. A decline is a decision, not an absence. */
export type ConsentDecision = 'accepted' | 'declined';

/**
 * The singular `terms` block — the SHORTHAND, kept working for ever.
 *
 * It is exactly a one-element `consents` list with `key: "terms"` and
 * `required: true`, and it is normalised into one on the way in. Example
 * declares this form; nothing about it needs to change when another app on the
 * stack declares three documents.
 */
export interface AppTermsConfig {
  /** Opaque. Raising it asks every user again; it does not invalidate the old records. */
  version: string;
  /** Where the document itself lives. Shown as a link on the gate. */
  url: string;
  /** locale -> heading. Falls back to the app's display name. */
  title?: Record<string, string>;
  /**
   * The document ITSELF — a PDF, plain-text, Markdown or HTML file — that the
   * stack fetches once per version, archives, and attaches to the contract
   * confirmation it mails (order S22: the terms on a durable medium; a link
   * alone is not one). It always goes out as a PDF (order S25): a PDF as
   * served, anything else set as one by the stack and archived beside the
   * original; the file is named from the title in the mail's language. Not
   * part of the version's identity: adding it to a version already accepted
   * changes nothing anybody agreed to.
   */
  documentUrl?: string;
}

/** One entry of the general `consents` list. */
export interface AppConsentConfig extends AppTermsConfig {
  /** The document's identity within the app: `terms`, `dpa`, `marketing`, … */
  key: string;
  /**
   * Whether proceeding requires it. DEFAULTS TO TRUE — a document an app
   * bothered to declare is presumed to be one it needs.
   *
   * A `false` entry is shown, is recordable and does not block. That is what a
   * marketing or analytics consent needs, and recording the REFUSAL of one is
   * as valuable as recording its acceptance: "they were asked and said no" is
   * a different fact from "nobody ever asked".
   */
  required?: boolean;
}

/** One document a sign-in may have to collect. */
export interface ConsentDocument {
  scope: string;
  key: string;
  version: string;
  url: string;
  title: Record<string, string>;
  source: ConsentDocumentSource;
  required: boolean;
}

/**
 * The identity of a document's CONTENT, for the immutability rule.
 *
 * A version that can silently mean two different documents is not a version:
 * every consent already recorded against it becomes a lie the moment the text
 * moves underneath it. So content is hashed, and re-declaring a
 * `(scope, key, version)` with a different hash is refused rather than
 * overwritten.
 *
 * The title map is canonicalised (keys sorted) before hashing, so re-declaring
 * the same titles in a different key order is not a change.
 *
 * `required` is NOT hashed and is not part of a document's identity. It is a
 * property of the declaration — whether this app blocks on it — and not of the
 * text a person read. An app that decides an optional document has become
 * mandatory should not have to publish a new document to say so, and every
 * record already taken against that version still says exactly what its
 * subject decided.
 */
export function consentContentHash(url: string, title: Record<string, string>): string {
  const canonical = Object.keys(title)
    .sort()
    .map((k) => `${k} ${title[k]}`)
    .join('');
  return createHash('sha256').update(`${url}\n${canonical}`).digest('hex');
}

/**
 * The value one checkbox carries, and the string the server counts.
 *
 * All three parts, because all three are needed to tell two presented
 * documents apart: the same app can ask for `terms` and `dpa` at once, and the
 * same key can exist at two versions across a bump.
 */
export function consentFormValue(doc: Pick<ConsentDocument, 'scope' | 'key' | 'version'>): string {
  return `${doc.scope}:${doc.key}:${doc.version}`;
}

/** Whether a declared block is usable. Both fields are required once present. */
export function isUsableTerms(terms: unknown): terms is AppTermsConfig {
  if (typeof terms !== 'object' || terms === null) return false;
  const t = terms as Record<string, unknown>;
  return (
    typeof t.version === 'string' &&
    t.version.trim() !== '' &&
    typeof t.url === 'string' &&
    t.url.trim() !== ''
  );
}

/** Whether a `consents` entry is usable: a valid key on top of the above. */
export function isUsableConsent(entry: unknown): entry is AppConsentConfig {
  if (!isUsableTerms(entry)) return false;
  const key = (entry as unknown as Record<string, unknown>).key;
  return typeof key === 'string' && CONSENT_KEY_PATTERN.test(key.trim());
}

/**
 * Whatever an app declared, as the canonical ordered list — or `null` for
 * "this app declared nothing, so a stack default may still apply".
 *
 * The three states of each block are the ones `email.smtp` already draws, and
 * they are what makes decision 4 of the brief hold: DECLARING FEWER DOCUMENTS
 * NEVER DELETES CONSENT HISTORY. A document that drops out of the list simply
 * stops being asked; its rows in `consent_records` are untouched, and
 * re-declaring the same key and version later starts asking again without
 * asking the people who already answered.
 *
 *   `consents: [...]` — exactly these documents, in this order
 *   `consents: []`    — this app asks for nothing of its own (an explicit
 *                       declaration, so it also beats the stack default)
 *   `consents: null`  — the same opt-out, spelled the way `terms: null` is
 *   absent            — fall through to `terms`, then to the stack default
 */
export function normalizeAppConsents(
  declaredConsents: unknown,
  declaredTerms: unknown,
): AppConsentConfig[] | null {
  if (Array.isArray(declaredConsents)) {
    return declaredConsents.filter(isUsableConsent).map((c) => ({
      key: c.key.trim(),
      version: c.version.trim(),
      url: c.url.trim(),
      title: c.title ?? {},
      required: c.required !== false,
      ...documentUrlOf(c),
    }));
  }
  if (declaredConsents === null) return [];
  if (declaredTerms === null) return [];
  if (isUsableTerms(declaredTerms)) {
    return [
      {
        key: DEFAULT_CONSENT_KEY,
        version: declaredTerms.version.trim(),
        url: declaredTerms.url.trim(),
        title: declaredTerms.title ?? {},
        required: true,
        ...documentUrlOf(declaredTerms),
      },
    ];
  }
  return null;
}

/**
 * The document the contract confirmation attaches (order S22), when declared
 * as a usable https URL. Dropping it here — the one place every declared list
 * passes through — once meant no app's terms were ever attached.
 */
function documentUrlOf(doc: AppTermsConfig): { documentUrl?: string } {
  const url = typeof doc.documentUrl === 'string' ? doc.documentUrl.trim() : '';
  return url.startsWith('https://') ? { documentUrl: url } : {};
}

/**
 * The app's documents, in declared order, or `[]` when nothing supplies any.
 *
 * An empty list is a legitimate, common answer: an app that has declared
 * nothing on a stack with no default asks for the platform document alone.
 * Nothing here invents a document, for the same reason nothing in the
 * licensing config invents a limit — a terms page nobody wrote is worse than
 * no terms page.
 */
export function resolveAppConsents(
  appId: string,
  declaredConsents: unknown,
  declaredTerms: unknown,
  stackDefault: { version: string; url: string; title?: Record<string, string> } | null,
): ConsentDocument[] {
  const declared = normalizeAppConsents(declaredConsents, declaredTerms);
  if (declared !== null) {
    return declared.map((c) => ({
      scope: appId,
      key: c.key,
      version: c.version,
      url: c.url,
      title: c.title ?? {},
      source: 'app' as const,
      required: c.required !== false,
    }));
  }
  if (stackDefault && stackDefault.version && stackDefault.url) {
    return [
      {
        scope: appId,
        key: DEFAULT_CONSENT_KEY,
        version: stackDefault.version,
        url: stackDefault.url,
        title: stackDefault.title ?? {},
        source: 'stack-default',
        required: true,
      },
    ];
  }
  return [];
}

/**
 * The operator's platform document, or null when it is not configured.
 *
 * It has no key of its own to declare: it is always `terms` in the `platform`
 * scope, always required, and always presented first.
 */
export function resolvePlatformTerms(
  version: string,
  url: string,
  title?: Record<string, string>,
): ConsentDocument | null {
  if (!version.trim() || !url.trim()) return null;
  return {
    scope: PLATFORM_CONSENT_SCOPE,
    key: DEFAULT_CONSENT_KEY,
    version: version.trim(),
    url: url.trim(),
    title: title ?? {},
    source: 'operator',
    required: true,
  };
}
