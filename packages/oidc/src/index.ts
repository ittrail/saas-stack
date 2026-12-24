/**
 * @saas-stack/oidc — the stack's OIDC sign-in, once.
 *
 * Billing and account management became stack-hosted; sign-in was the last
 * thing every app still wrote for itself, and this repo proved the point by
 * containing two independent hand-rolled versions of it.
 *
 * Zero runtime dependencies: discovery, PKCE and JWS verification are all
 * `node:crypto` and `fetch`.
 *
 * See `docs/sdks.md` § 14.2 for the wire-level flow, which is what a non-Node app
 * implements instead of importing this.
 */
export { OidcClient } from './client.js';
export type { OidcClientConfig } from './client.js';
export { OidcError, isOidcError } from './errors.js';
export type { OidcErrorCode } from './errors.js';
export { cookieStore, objectStore, MemoryTransactionStore } from './store.js';
export type { CookieStoreOptions } from './store.js';
export { readUser, appAccess, hasAppAccess, realmRoles, isExpiring } from './claims.js';
export { accountUrl, planUrl, cancelUrl, deleteAccountUrl, safeReturnTo } from './urls.js';
export type { AccountUrlOptions } from './urls.js';
export { Registrar, BackgroundRegistration, registrationPayload, MAIL_TEMPLATE_KEYS, MAIL_LOCALES, LEGAL_LANGUAGES } from './registration.js';
export type {
  Amount,
  AppRegistration,
  AuthDeclaration,
  BillingDeclaration,
  ConsentDeclaration,
  CreditPack,
  CreditPackItem,
  CreditType,
  DcrDeclaration,
  EmailDeclaration,
  GdprDeclaration,
  LegalDeclaration,
  LegalLanguage,
  LegalText,
  LicensingDeclaration,
  Localized,
  MailTemplate,
  MailTemplateKey,
  McpDeclaration,
  McpScope,
  RegistrarConfig,
  RegistrationLogger,
  RegistrationResult,
  SmtpDeclaration,
  ThemeDeclaration,
  Tier,
  TierCredit,
} from './registration.js';
export { decodeJwtPayload, decodeJws, selectJwk, verifyJwsWithJwk } from './jws.js';
export type { DecodedJws, JwsHeader } from './jws.js';
export type {
  AuthorizationRequest,
  IdTokenClaims,
  Jwk,
  LoginResult,
  LoginTransaction,
  OidcMetadata,
  StackUser,
  TokenSet,
  TransactionStore,
} from './types.js';
