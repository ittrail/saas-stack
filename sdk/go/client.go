// Package stack is the IT-Trail SaaS Stack SDK for Go: sign-in and
// self-registration, so an app writes neither.
//
// # What this wraps and what it writes
//
// It does NOT reimplement OIDC. Discovery, JWKS caching, key rotation and
// signature verification are github.com/coreos/go-oidc/v3; the authorization
// request, the code exchange and PKCE are golang.org/x/oauth2. Those are
// exactly the places where a subtle bug is catastrophic and invisible, and
// there is no version of "our own" that is better than the one the whole Go
// ecosystem runs.
//
// What this package writes is the stack-specific part around them:
//
//   - The public-issuer / reachable-URL split (Config.Issuer vs
//     Config.DiscoveryURL), which is most of the pain of integrating here.
//   - state, nonce and PKCE minted, stored one-shot and CHECKED, behind a
//     storage interface that imposes no session library.
//   - The checks go-oidc leaves to the relying party: `nonce`, `azp` on a
//     multi-audience token, and a non-empty `sub`.
//   - The gateway token-endpoint override, which is what makes per-app
//     registration control and the `app_access_<appId>` stamp work.
//   - One error taxonomy, shared with the Node, Python and .NET SDKs.
//   - Self-registration (see Registrar) and the two links an app owes its
//     users (see AccountURL and PlanURL).
package stack

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const (
	wellKnownPath    = "/.well-known/openid-configuration"
	defaultClockSkew = 60 * time.Second
)

// DefaultScopes is what an app gets if it names none.
var DefaultScopes = []string{oidc.ScopeOpenID, "profile", "email"}

// DefaultSigningAlgs is the allow-list for ID-token signatures. Keycloak signs
// RS256. `none` is not on it and never can be, and neither is any HS*: with an
// HMAC algorithm the client secret becomes a token-FORGING key.
var DefaultSigningAlgs = []string{oidc.RS256, oidc.RS384, oidc.RS512, oidc.ES256, oidc.ES384, oidc.PS256}

// Config configures a Client.
type Config struct {
	// Issuer is the issuer as the BROWSER sees it —
	// https://auth.<domain>/realms/<realm>. This is the exact string that must
	// appear in every token's `iss`, and the origin the user is redirected to.
	Issuer string

	// DiscoveryURL is where to FETCH discovery from: the auth gateway's,
	// <gateway>/api/v1/<app_id>/.well-known/openid-configuration, over an
	// address this process can reach. THIS IS THE SETTING THAT MOST
	// INTEGRATIONS GET WRONG.
	//
	// The gateway names itself as the authorization endpoint, which is where the
	// stack asks for consent, offers the account selector and knows the app.
	// Discovery straight at Keycloak skips all of it without an error.
	//
	// Inside the stack it is almost always different: a container reaches
	// Keycloak at http://keycloak:8080 while tokens are issued by the public
	// hostname, and on a laptop the public hostname may resolve to 127.0.0.1 —
	// i.e. to the app's own container — so fetching the advertised URL hangs
	// or 404s.
	//
	// Keycloak answers a discovery request with FRONT-channel URLs
	// (authorization, logout) on its configured public hostname and
	// BACK-channel URLs (token, JWKS) on the origin it was asked over, and the
	// gateway asks it over the internal one. So with http://auth-gateway:3000/…
	// every URL comes out right from one document — the browser is sent to a
	// hostname it can resolve, and this process fetches keys over a hostname it
	// can reach.
	//
	// Accepts either the full well-known URL or the realm base; the
	// well-known suffix is added if missing. The `issuer` in the document is
	// still checked against Issuer, so this cannot be used to trust a
	// different realm by accident.
	//
	// Empty is the issuer's own, which is the realm without the gateway.
	DiscoveryURL string

	// ClientID is the OIDC client. The stack names it "<app_id>-app".
	ClientID string

	// ClientSecret for a confidential client. Leave both this and
	// ClientSecretFunc empty for a public client: PKCE then carries the whole
	// proof.
	ClientSecret string

	// ClientSecretFunc is a getter for the secret, for the case this repo's
	// apps actually have: the secret is learned from self-registration AFTER
	// the client is constructed, so a captured string would be the empty one
	// forever. It wins over ClientSecret when both are set and it returns
	// non-empty. See Registration.ClientSecret.
	ClientSecretFunc func() string

	// RedirectURI is this app's callback. It must be one of the redirect URIs
	// declared at registration, byte for byte, or Keycloak fails the request
	// with "Invalid parameter: redirect_uri" before the app sees anything.
	RedirectURI string

	// Scopes defaults to DefaultScopes. `openid` is added if absent.
	Scopes []string

	// TokenEndpoint sends the code exchange somewhere other than the realm's
	// own token endpoint.
	//
	// This is what makes per-app registration control work: point it at
	// https://auth-gw.saas-stack.<domain>/api/v1/<app_id>/protocol/openid-connect/token
	// and the gateway refuses a user this app has never seen when
	// acceptNewUsers is false, and otherwise stamps `app_access_<appId>`. It
	// proxies the realm's own response, so the ID token still validates
	// against the realm's keys and nothing else changes.
	//
	// Empty: the gateway's, when DiscoveryURL is the gateway's
	// (…/api/v1/<app_id>/.well-known/openid-configuration), so that both halves
	// of a sign-in pass the app's rules; otherwise the one discovery names.
	TokenEndpoint string

	// ClockSkew is the tolerance on `exp`. Default 60s. go-oidc has no skew
	// setting of its own, so this is applied by shifting the clock it verifies
	// against.
	ClockSkew time.Duration

	// SupportedSigningAlgs defaults to DefaultSigningAlgs.
	SupportedSigningAlgs []string

	// HTTPClient is used for discovery, JWKS and token requests. Default
	// http.DefaultClient.
	HTTPClient *http.Client
}

func (c *Config) validate() error {
	var missing []string
	if strings.TrimSpace(c.Issuer) == "" {
		missing = append(missing, "Issuer")
	}
	if strings.TrimSpace(c.ClientID) == "" {
		missing = append(missing, "ClientID")
	}
	if strings.TrimSpace(c.RedirectURI) == "" {
		missing = append(missing, "RedirectURI")
	}
	if len(missing) > 0 {
		return newError(CodeInvalidConfig, "Config is missing %s", strings.Join(missing, ", "))
	}
	if u, err := url.Parse(c.Issuer); err != nil || u.Scheme == "" || u.Host == "" {
		return newError(CodeInvalidConfig, "Issuer %q is not an absolute URL", c.Issuer)
	}
	if u, err := url.Parse(c.RedirectURI); err != nil || u.Scheme == "" || u.Host == "" {
		return newError(CodeInvalidConfig, "RedirectURI %q is not an absolute URL", c.RedirectURI)
	}
	if c.DiscoveryURL != "" {
		if u, err := url.Parse(c.DiscoveryURL); err != nil || u.Scheme == "" || u.Host == "" {
			return newError(CodeInvalidConfig, "DiscoveryURL %q is not an absolute URL", c.DiscoveryURL)
		}
	}
	if c.TokenEndpoint != "" {
		if u, err := url.Parse(c.TokenEndpoint); err != nil || u.Scheme == "" || u.Host == "" {
			return newError(CodeInvalidConfig, "TokenEndpoint %q is not an absolute URL", c.TokenEndpoint)
		}
	}
	if c.ClockSkew < 0 {
		return newError(CodeInvalidConfig, "ClockSkew must not be negative")
	}
	for _, alg := range c.SupportedSigningAlgs {
		if alg == "none" || strings.HasPrefix(alg, "HS") {
			// An HMAC ID token is signed with the client secret, so allowing
			// one turns the secret into a forging key; `none` needs no comment.
			return newError(CodeInvalidConfig, "SupportedSigningAlgs must not contain %q", alg)
		}
	}
	return nil
}

// discoveryBase is the base URL go-oidc should fetch discovery from. go-oidc
// appends the well-known path itself, so a full well-known URL is trimmed back.
func (c *Config) discoveryBase() string {
	base := c.DiscoveryURL
	if base == "" {
		return strings.TrimRight(c.Issuer, "/")
	}
	base = strings.TrimRight(base, "/")
	base = strings.TrimSuffix(base, wellKnownPath)
	return strings.TrimRight(base, "/")
}

var gatewayBase = regexp.MustCompile(`/api/v1/[^/]+$`)

// tokenEndpoint is where the code is exchanged, or "" for the endpoint that
// discovery names.
func (c *Config) tokenEndpoint() string {
	if c.TokenEndpoint == "" && c.DiscoveryURL != "" {
		if base := c.discoveryBase(); gatewayBase.MatchString(base) {
			return base + "/protocol/openid-connect/token"
		}
	}
	return c.TokenEndpoint
}

func (c *Config) scopes() []string {
	if len(c.Scopes) == 0 {
		return DefaultScopes
	}
	for _, s := range c.Scopes {
		if s == oidc.ScopeOpenID {
			return c.Scopes
		}
	}
	// Without `openid` the realm returns no ID token at all, and the failure
	// surfaces much later as "the token response carried no id_token".
	return append([]string{oidc.ScopeOpenID}, c.Scopes...)
}

func (c *Config) secret() string {
	if c.ClientSecretFunc != nil {
		if s := c.ClientSecretFunc(); s != "" {
			return s
		}
	}
	return c.ClientSecret
}

// Client is a configured relying party for one app on the stack. Safe for
// concurrent use.
type Client struct {
	cfg Config

	mu       sync.Mutex
	provider *oidc.Provider
	meta     Metadata
}

// Metadata is the handful of discovery fields this package reads that go-oidc
// does not expose through its own accessors.
type Metadata struct {
	Issuer                     string   `json:"issuer"`
	EndSessionEndpoint         string   `json:"end_session_endpoint"`
	CodeChallengeMethods       []string `json:"code_challenge_methods_supported"`
	IDTokenSigningAlgsSupport  []string `json:"id_token_signing_alg_values_supported"`
	AuthorizationEndpointClaim string   `json:"authorization_endpoint"`
}

// New validates the configuration and returns a Client.
//
// It makes NO network call: discovery happens on first use. An app must be
// able to start while the realm is still coming up, and a stack that is
// briefly unreachable must not stop the app from serving.
func New(cfg Config) (*Client, error) {
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	cfg.Issuer = strings.TrimRight(cfg.Issuer, "/")
	if cfg.ClockSkew == 0 {
		cfg.ClockSkew = defaultClockSkew
	}
	if len(cfg.SupportedSigningAlgs) == 0 {
		cfg.SupportedSigningAlgs = DefaultSigningAlgs
	}
	return &Client{cfg: cfg}, nil
}

// Issuer is the public issuer this client trusts.
func (c *Client) Issuer() string { return c.cfg.Issuer }

// ClientID is this app's OIDC client id.
func (c *Client) ClientID() string { return c.cfg.ClientID }

// RedirectURI is the callback this client sends and exchanges with.
func (c *Client) RedirectURI() string { return c.cfg.RedirectURI }

// httpContext puts the configured HTTP client where go-oidc and oauth2 both
// look for it.
func (c *Client) httpContext(ctx context.Context) context.Context {
	if c.cfg.HTTPClient == nil {
		return ctx
	}
	return context.WithValue(oidc.ClientContext(ctx, c.cfg.HTTPClient), oauth2.HTTPClient, c.cfg.HTTPClient)
}

// Provider returns the discovered go-oidc provider, fetching discovery the
// first time and caching it after.
//
// A FAILED discovery is not cached: the realm may simply have been starting.
// A sync.Once would cache that failure for the life of the process.
func (c *Client) Provider(ctx context.Context) (*oidc.Provider, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.provider != nil {
		return c.provider, nil
	}

	ctx = c.httpContext(ctx)
	base := c.cfg.discoveryBase()
	if base != c.cfg.Issuer {
		// The whole issuer split, in one call: fetch from `base`, but require
		// and record the issuer as `c.cfg.Issuer`. go-oidc calls this
		// "insecure" because it disables the discovery-URL/issuer equality
		// rule; the equality it disables is the one Keycloak deliberately
		// breaks, and the check that matters — every token's `iss` equals
		// c.cfg.Issuer — is still enforced on every Verify below.
		ctx = oidc.InsecureIssuerURLContext(ctx, c.cfg.Issuer)
	}

	provider, err := oidc.NewProvider(ctx, base)
	if err != nil {
		var mismatch *oidc.IssuerMismatchError
		if errors.As(err, &mismatch) {
			return nil, wrapError(CodeIssuerMismatch, err,
				"discovery at %s advertises a different issuer than the configured %q; "+
					"if that is the internal address of the realm, Keycloak's hostname settings are wrong",
				base+wellKnownPath, c.cfg.Issuer)
		}
		return nil, wrapError(CodeDiscoveryFailed, err, "discovery at %s failed", base+wellKnownPath)
	}

	var meta Metadata
	if err := provider.Claims(&meta); err != nil {
		return nil, wrapError(CodeDiscoveryFailed, err, "discovery document at %s is not usable", base+wellKnownPath)
	}
	if meta.Issuer != c.cfg.Issuer {
		return nil, newError(CodeIssuerMismatch,
			"discovery at %s advertises issuer %q, but this client is configured for %q",
			base+wellKnownPath, meta.Issuer, c.cfg.Issuer)
	}

	c.provider, c.meta = provider, meta
	return provider, nil
}

// Metadata returns the discovery fields this package reads, fetching discovery
// if needed.
func (c *Client) Metadata(ctx context.Context) (Metadata, error) {
	if _, err := c.Provider(ctx); err != nil {
		return Metadata{}, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.meta, nil
}

func (c *Client) oauthConfig(ctx context.Context) (*oauth2.Config, error) {
	provider, err := c.Provider(ctx)
	if err != nil {
		return nil, err
	}
	endpoint := provider.Endpoint()
	if tokenURL := c.cfg.tokenEndpoint(); tokenURL != "" {
		endpoint.TokenURL = tokenURL
	}
	return &oauth2.Config{
		ClientID:     c.cfg.ClientID,
		ClientSecret: c.cfg.secret(),
		Endpoint:     endpoint,
		RedirectURL:  c.cfg.RedirectURI,
		Scopes:       c.cfg.scopes(),
	}, nil
}

func (c *Client) verifier(ctx context.Context) (*oidc.IDTokenVerifier, error) {
	provider, err := c.Provider(ctx)
	if err != nil {
		return nil, err
	}
	skew := c.cfg.ClockSkew
	return provider.VerifierContext(c.httpContext(ctx), &oidc.Config{
		ClientID:             c.cfg.ClientID,
		SupportedSigningAlgs: c.cfg.SupportedSigningAlgs,
		// go-oidc has no clock-tolerance setting; shifting the clock it
		// compares `exp` against is the same thing, and keeps the skew in one
		// place rather than in a reimplemented expiry check.
		Now: func() time.Time { return time.Now().Add(-skew) },
	}), nil
}

// AuthOptions are the optional parameters of an authorization request.
type AuthOptions struct {
	// ReturnTo is the page of this app to go to after the sign-in. It is
	// handed back on the callback in Result.Transaction.ReturnTo; the SDK
	// never redirects to it. Anything that is not a path of the app (or an
	// address on the redirect URI's origin) becomes "/": see SafeReturnTo.
	ReturnTo string
	// Scopes overrides Config.Scopes for this one request.
	Scopes []string
	// Prompt is `prompt`, e.g. "login" to force reauthentication or "none" for
	// a silent check.
	Prompt string
	// LoginHint pre-fills the username on the realm's login page.
	LoginHint string
	// UILocales is `ui_locales`, e.g. "de".
	UILocales string
	// MaxAge, when non-nil, is `max_age` in seconds.
	MaxAge *int
	// Extra is anything else the realm accepts, e.g. kc_idp_hint=google to
	// jump straight to a social provider.
	Extra map[string]string
}

// AuthorizationRequest is what to do with the browser, plus the transaction
// that was stored for it.
type AuthorizationRequest struct {
	// URL to send the browser to.
	URL         string
	State       string
	Nonce       string
	Transaction Transaction
}

// CreateAuthorizationRequest mints state, nonce and a PKCE verifier, hands the
// transaction to store, and returns the URL to send the browser to.
//
// All three are required, and each answers a different attack: `state` binds
// the callback to this browser (CSRF), `nonce` binds the ID TOKEN to this
// login (replay of a token issued elsewhere), and PKCE binds the CODE to this
// client instance (a code stolen out of a redirect, a proxy log or a referer
// header is useless without the verifier, which never leaves this process).
func (c *Client) CreateAuthorizationRequest(ctx context.Context, store TransactionStore, opts *AuthOptions) (*AuthorizationRequest, error) {
	if store == nil {
		return nil, newError(CodeInvalidConfig, "CreateAuthorizationRequest needs a TransactionStore")
	}
	if opts == nil {
		opts = &AuthOptions{}
	}

	oauthCfg, err := c.oauthConfig(ctx)
	if err != nil {
		return nil, err
	}
	meta, err := c.Metadata(ctx)
	if err != nil {
		return nil, err
	}
	if len(meta.CodeChallengeMethods) > 0 && !contains(meta.CodeChallengeMethods, "S256") {
		return nil, newError(CodeDiscoveryFailed,
			"the realm at %s does not advertise S256 PKCE support (%s)",
			c.cfg.Issuer, strings.Join(meta.CodeChallengeMethods, ", "))
	}

	state, err := randomToken()
	if err != nil {
		return nil, wrapError(CodeInvalidState, err, "could not generate `state`")
	}
	nonce, err := randomToken()
	if err != nil {
		return nil, wrapError(CodeInvalidNonce, err, "could not generate `nonce`")
	}
	// oauth2.GenerateVerifier is RFC 7636 §4.1 compliant: 32 random bytes,
	// base64url, which is exactly 43 characters from the unreserved set.
	verifier := oauth2.GenerateVerifier()

	returnTo := opts.ReturnTo
	if returnTo != "" {
		returnTo = c.ownPath(returnTo)
	}
	tx := Transaction{
		State:        state,
		Nonce:        nonce,
		CodeVerifier: verifier,
		ReturnTo:     returnTo,
		CreatedAt:    time.Now(),
	}
	if err := store.Put(ctx, state, tx); err != nil {
		return nil, wrapError(CodeInvalidState, err, "the transaction store refused the login")
	}

	authOpts := []oauth2.AuthCodeOption{
		oidc.Nonce(nonce),
		oauth2.S256ChallengeOption(verifier),
	}
	if opts.Prompt != "" {
		authOpts = append(authOpts, oauth2.SetAuthURLParam("prompt", opts.Prompt))
	}
	if opts.LoginHint != "" {
		authOpts = append(authOpts, oauth2.SetAuthURLParam("login_hint", opts.LoginHint))
	}
	if opts.UILocales != "" {
		authOpts = append(authOpts, oauth2.SetAuthURLParam("ui_locales", opts.UILocales))
	}
	if opts.MaxAge != nil {
		authOpts = append(authOpts, oauth2.SetAuthURLParam("max_age", strconv.Itoa(*opts.MaxAge)))
	}
	for k, v := range opts.Extra {
		authOpts = append(authOpts, oauth2.SetAuthURLParam(k, v))
	}
	if len(opts.Scopes) > 0 {
		scoped := *oauthCfg
		scoped.Scopes = opts.Scopes
		oauthCfg = &scoped
	}

	return &AuthorizationRequest{
		URL:         oauthCfg.AuthCodeURL(state, authOpts...),
		State:       state,
		Nonce:       nonce,
		Transaction: tx,
	}, nil
}

// TokenSet is what the token endpoint gave back.
type TokenSet struct {
	AccessToken string
	TokenType   string
	// RefreshToken is a NEW one on every refresh — Keycloak rotates them.
	// Store what comes back or the next refresh fails on a consumed token.
	RefreshToken string
	// IDToken is the raw JWT. Keep it: it is the logout hint.
	IDToken string
	Expiry  time.Time
	Scope   string
	// Raw is the oauth2 token, for anything else in the response.
	Raw *oauth2.Token
}

// Result is a completed sign-in.
type Result struct {
	Tokens *TokenSet
	// Claims of the ID token, after signature, iss, aud/azp, exp/nbf, nonce
	// and sub checks.
	Claims Claims
	// User is the session-shaped subset of those claims.
	User User
	// IDToken is go-oidc's own verified token object, for anything this
	// package does not surface.
	IDToken *oidc.IDToken
	// Transaction is the consumed transaction — it carries the app's ReturnTo.
	Transaction Transaction
}

// HandleCallback finishes a sign-in.
//
// It consumes the transaction, checks `state`, exchanges the code with the
// PKCE verifier, and VALIDATES the ID token. Every check is a rejection, not a
// warning.
//
// Pass r.URL.Query().
func (c *Client) HandleCallback(ctx context.Context, store TransactionStore, query url.Values) (*Result, error) {
	if store == nil {
		return nil, newError(CodeInvalidConfig, "HandleCallback needs a TransactionStore")
	}

	state := query.Get("state")
	if state == "" {
		return nil, newError(CodeInvalidState, "the callback carried no `state`")
	}

	// Consume the transaction FIRST, so a code can never be redeemed twice.
	tx, found, err := store.Take(ctx, state)
	if err != nil {
		return nil, wrapError(CodeInvalidState, err, "the transaction store failed")
	}
	// Before anything else is read: the redirect URI is a public address, and
	// everything on it may come from a link somebody else wrote. A callback
	// that belongs to no login of this browser gets none of its words passed on.
	if !found {
		return nil, newError(CodeInvalidState, "no login is in flight for this `state` (expired, replayed, or forged)")
	}
	if !subtleEqual(tx.State, state) {
		return nil, newError(CodeInvalidState, "`state` does not match the login this browser started")
	}

	if authErr := query.Get("error"); authErr != "" {
		// An error carries no code, so there is nothing in it to replay, and the
		// same login may still succeed: a verification mail continues it in a
		// second tab, and the realm then sends the FIRST tab back with an error.
		// So it goes back, for the callback that carries the code.
		if err := store.Put(ctx, state, tx); err != nil {
			return nil, wrapError(CodeInvalidState, err, "the transaction store failed")
		}
		return nil, &Error{
			Code:                  CodeAuthorizationError,
			Message:               "the identity provider refused the request",
			OAuthError:            authErr,
			OAuthErrorDescription: query.Get("error_description"),
		}
	}
	code := query.Get("code")
	if code == "" {
		return nil, newError(CodeInvalidState, "the callback carried no `code`")
	}

	oauthCfg, err := c.oauthConfig(ctx)
	if err != nil {
		return nil, err
	}
	tok, err := oauthCfg.Exchange(c.httpContext(ctx), code, oauth2.VerifierOption(tx.CodeVerifier))
	if err != nil {
		return nil, oauthError(err, "the authorization-code exchange")
	}

	tokens := newTokenSet(tok)
	if tokens.IDToken == "" {
		return nil, newError(CodeInvalidIDToken, "the token response carried no `id_token` (is `openid` in the scope?)")
	}

	idToken, claims, err := c.verify(ctx, tokens.IDToken, tx.Nonce)
	if err != nil {
		return nil, err
	}

	return &Result{
		Tokens:      tokens,
		Claims:      claims,
		User:        claims.User(),
		IDToken:     idToken,
		Transaction: tx,
	}, nil
}

// Verify validates an ID token the way a relying party must, without a nonce
// to compare against.
//
// Prefer HandleCallback, which has one. Use this only for a token that reached
// you some other way — and know that without a nonce you cannot tell this
// login's token from a replayed one.
func (c *Client) Verify(ctx context.Context, rawIDToken string) (*oidc.IDToken, Claims, error) {
	return c.verify(ctx, rawIDToken, "")
}

// VerifyWithNonce validates an ID token and requires `nonce` to equal the one
// given.
func (c *Client) VerifyWithNonce(ctx context.Context, rawIDToken, nonce string) (*oidc.IDToken, Claims, error) {
	return c.verify(ctx, rawIDToken, nonce)
}

func (c *Client) verify(ctx context.Context, rawIDToken, nonce string) (*oidc.IDToken, Claims, error) {
	verifier, err := c.verifier(ctx)
	if err != nil {
		return nil, Claims{}, err
	}

	// go-oidc does, in one call: signature against the realm's JWKS (cached,
	// with a rate-limited refetch on an unknown kid, which is key rotation),
	// the signing-algorithm allow-list, `iss` against the configured issuer,
	// `aud` containing the client id, and `exp`/`nbf`. Everything below is
	// what it deliberately leaves to the relying party.
	idToken, err := verifier.Verify(c.httpContext(ctx), rawIDToken)
	if err != nil {
		return nil, Claims{}, verifyError(err)
	}

	var raw map[string]any
	if err := idToken.Claims(&raw); err != nil {
		return nil, Claims{}, wrapError(CodeInvalidIDToken, err, "the ID token's claims are not a JSON object")
	}
	claims := claimsFromMap(raw)

	// `azp`. OIDC Core §3.1.3.7: when `aud` names anyone besides this client,
	// `azp` must be this client. go-oidc checks only membership in `aud`.
	if len(idToken.Audience) > 1 && claims.AuthorizedParty != c.cfg.ClientID {
		return nil, Claims{}, newError(CodeInvalidAudience,
			"the ID token has audiences %s and `azp` is %q, not %q",
			strings.Join(idToken.Audience, ", "), claims.AuthorizedParty, c.cfg.ClientID)
	}

	// `nonce`. This is what makes the token THIS login's rather than a
	// replayed one — and it is the check a hand-rolled flow has nothing to
	// compare against, because it never sent a nonce.
	if nonce != "" {
		if idToken.Nonce == "" {
			return nil, Claims{}, newError(CodeInvalidNonce, "a `nonce` was sent but the ID token carries none")
		}
		if !subtleEqual(idToken.Nonce, nonce) {
			return nil, Claims{}, newError(CodeInvalidNonce, "the ID token `nonce` is not the one this login issued")
		}
	}

	// `sub`. The stable user id — key your records on it, never on the email.
	if strings.TrimSpace(idToken.Subject) == "" {
		return nil, Claims{}, newError(CodeInvalidIDToken, "the ID token has no `sub`")
	}

	return idToken, claims, nil
}

// Refresh swaps a refresh token for a fresh token set.
//
// Keycloak returns a NEW refresh token; store what comes back, or the next
// refresh fails on a consumed one. A 4xx with `invalid_grant` means the
// session is over — end yours rather than retrying.
func (c *Client) Refresh(ctx context.Context, refreshToken string) (*TokenSet, error) {
	if refreshToken == "" {
		return nil, newError(CodeTokenRequestFailed, "Refresh needs a refresh token")
	}
	oauthCfg, err := c.oauthConfig(ctx)
	if err != nil {
		return nil, err
	}
	// A zero Expiry means "expired", which is what makes TokenSource actually
	// perform the refresh instead of handing the input back.
	src := oauthCfg.TokenSource(c.httpContext(ctx), &oauth2.Token{RefreshToken: refreshToken})
	tok, err := src.Token()
	if err != nil {
		return nil, oauthError(err, "the refresh")
	}
	return newTokenSet(tok), nil
}

// LogoutOptions configure an RP-initiated logout URL.
type LogoutOptions struct {
	// PostLogoutRedirectURI is where the user lands afterwards. Keycloak
	// ignores it unless IDTokenHint or the client id names the session, and
	// unless it is a registered post-logout redirect URI.
	PostLogoutRedirectURI string
	// IDTokenHint is the id_token stored at sign-in. It is the specified way
	// to say WHICH session to end, and it is what skips Keycloak's "are you
	// sure" page.
	IDTokenHint string
	// State is echoed back on the post-logout redirect.
	State string
}

// LogoutURL returns the RP-initiated logout URL (OIDC RP-Initiated Logout 1.0
// §2).
//
// Destroy your own session FIRST: an IdP logout that fails must not leave the
// user signed into your app.
func (c *Client) LogoutURL(ctx context.Context, opts LogoutOptions) (string, error) {
	meta, err := c.Metadata(ctx)
	if err != nil {
		return "", err
	}
	endpoint := meta.EndSessionEndpoint
	if endpoint == "" {
		endpoint = c.cfg.Issuer + "/protocol/openid-connect/logout"
	}
	params := url.Values{}
	if opts.IDTokenHint != "" {
		params.Set("id_token_hint", opts.IDTokenHint)
	}
	// Keycloak wants client_id when there is no id_token_hint and tolerates
	// both. Always sending it keeps the redirect working after a session
	// destroyed without keeping the ID token.
	params.Set("client_id", c.cfg.ClientID)
	if opts.PostLogoutRedirectURI != "" {
		params.Set("post_logout_redirect_uri", opts.PostLogoutRedirectURI)
	}
	if opts.State != "" {
		params.Set("state", opts.State)
	}
	sep := "?"
	if strings.Contains(endpoint, "?") {
		sep = "&"
	}
	return endpoint + sep + params.Encode(), nil
}

// AccountURL is AccountURL(c.Issuer(), opts) with this client as the referrer
// already filled in.
func (c *Client) AccountURL(opts AccountURLOptions) string {
	if opts.Referrer == "" {
		opts.Referrer = c.cfg.ClientID
	}
	if opts.ReferrerURI == "" {
		opts.ReferrerURI = c.cfg.RedirectURI
	}
	return AccountURL(c.cfg.Issuer, opts)
}

func newTokenSet(tok *oauth2.Token) *TokenSet {
	ts := &TokenSet{
		AccessToken:  tok.AccessToken,
		TokenType:    tok.TokenType,
		RefreshToken: tok.RefreshToken,
		Expiry:       tok.Expiry,
		Raw:          tok,
	}
	if id, ok := tok.Extra("id_token").(string); ok {
		ts.IDToken = id
	}
	if scope, ok := tok.Extra("scope").(string); ok {
		ts.Scope = scope
	}
	return ts
}

func contains(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}
