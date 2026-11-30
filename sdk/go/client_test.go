package stack

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// These tests cover the parts this SDK OWNS. Signature verification, JWKS
// caching and key rotation belong to github.com/coreos/go-oidc/v3 and are
// tested there; re-testing them here would only prove that the wrapper calls
// them.

func TestConfigValidate(t *testing.T) {
	valid := Config{
		Issuer:      "https://auth.example.test/realms/saas-stack",
		ClientID:    "demo-app",
		RedirectURI: "https://demo.example.test/auth/callback",
	}

	tests := []struct {
		name    string
		mutate  func(*Config)
		wantErr bool
		wantIn  string
	}{
		{name: "minimal valid", mutate: func(*Config) {}},
		{name: "no issuer", mutate: func(c *Config) { c.Issuer = "" }, wantErr: true, wantIn: "Issuer"},
		{name: "no client id", mutate: func(c *Config) { c.ClientID = " " }, wantErr: true, wantIn: "ClientID"},
		{name: "no redirect uri", mutate: func(c *Config) { c.RedirectURI = "" }, wantErr: true, wantIn: "RedirectURI"},
		{name: "relative issuer", mutate: func(c *Config) { c.Issuer = "/realms/x" }, wantErr: true, wantIn: "absolute URL"},
		{name: "relative redirect uri", mutate: func(c *Config) { c.RedirectURI = "/auth/callback" }, wantErr: true, wantIn: "absolute URL"},
		{name: "relative discovery url", mutate: func(c *Config) { c.DiscoveryURL = "keycloak:8080" }, wantErr: true, wantIn: "DiscoveryURL"},
		{name: "absolute discovery url", mutate: func(c *Config) { c.DiscoveryURL = "http://keycloak:8080/realms/saas-stack" }},
		{name: "relative token endpoint", mutate: func(c *Config) { c.TokenEndpoint = "/token" }, wantErr: true, wantIn: "TokenEndpoint"},
		{name: "negative skew", mutate: func(c *Config) { c.ClockSkew = -time.Second }, wantErr: true, wantIn: "ClockSkew"},
		// An HMAC ID token is signed with the client secret, so allowing HS*
		// turns the secret into a token-forging key. `none` needs no comment.
		{name: "alg none", mutate: func(c *Config) { c.SupportedSigningAlgs = []string{"none"} }, wantErr: true, wantIn: `"none"`},
		{name: "alg HS256", mutate: func(c *Config) { c.SupportedSigningAlgs = []string{"RS256", "HS256"} }, wantErr: true, wantIn: `"HS256"`},
		{name: "alg ES256", mutate: func(c *Config) { c.SupportedSigningAlgs = []string{"ES256"} }},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := valid
			tc.mutate(&cfg)
			_, err := New(cfg)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected an error")
				}
				if CodeOf(err) != CodeInvalidConfig {
					t.Fatalf("code = %q, want %q", CodeOf(err), CodeInvalidConfig)
				}
				if !strings.Contains(err.Error(), tc.wantIn) {
					t.Fatalf("error %q does not mention %q", err, tc.wantIn)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

// The issuer split is the setting most integrations get wrong, so the mapping
// from what an app writes to what gets fetched is pinned here.
func TestDiscoveryBase(t *testing.T) {
	tests := []struct {
		name         string
		issuer       string
		discoveryURL string
		want         string
	}{
		{
			name:   "no split: fetched from the issuer itself",
			issuer: "https://auth.example.test/realms/saas-stack",
			want:   "https://auth.example.test/realms/saas-stack",
		},
		{
			name:   "trailing slash on the issuer is not part of it",
			issuer: "https://auth.example.test/realms/saas-stack/",
			want:   "https://auth.example.test/realms/saas-stack",
		},
		{
			name:         "internal base URL",
			issuer:       "https://auth.example.test/realms/saas-stack",
			discoveryURL: "http://keycloak:8080/realms/saas-stack",
			want:         "http://keycloak:8080/realms/saas-stack",
		},
		{
			name:         "full well-known URL is trimmed back for go-oidc",
			issuer:       "https://auth.example.test/realms/saas-stack",
			discoveryURL: "http://keycloak:8080/realms/saas-stack/.well-known/openid-configuration",
			want:         "http://keycloak:8080/realms/saas-stack",
		},
		{
			name:         "well-known URL with a trailing slash",
			issuer:       "https://auth.example.test/realms/saas-stack",
			discoveryURL: "http://keycloak:8080/realms/saas-stack/.well-known/openid-configuration/",
			want:         "http://keycloak:8080/realms/saas-stack",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := Config{Issuer: tc.issuer, DiscoveryURL: tc.discoveryURL}
			if got := cfg.discoveryBase(); got != tc.want {
				t.Fatalf("discoveryBase() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestConfigScopes(t *testing.T) {
	tests := []struct {
		name string
		in   []string
		want []string
	}{
		{name: "default", in: nil, want: DefaultScopes},
		{name: "kept as given", in: []string{"openid", "email"}, want: []string{"openid", "email"}},
		// Without `openid` the realm returns no ID token at all, and the
		// failure surfaces much later as "the token response carried no
		// id_token".
		{name: "openid is added", in: []string{"email", "profile"}, want: []string{"openid", "email", "profile"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := (&Config{Scopes: tc.in}).scopes()
			if strings.Join(got, " ") != strings.Join(tc.want, " ") {
				t.Fatalf("scopes() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestConfigSecretPrefersTheGetter(t *testing.T) {
	// An app learns its secret from self-registration AFTER the client is
	// built, so a captured string would be the empty one forever.
	live := ""
	cfg := Config{ClientSecret: "static", ClientSecretFunc: func() string { return live }}
	if got := cfg.secret(); got != "static" {
		t.Fatalf("with an empty getter, secret() = %q, want the static one", got)
	}
	live = "learned-at-boot"
	if got := cfg.secret(); got != "learned-at-boot" {
		t.Fatalf("secret() = %q, want the getter's value", got)
	}
}

// discoveryServer stands in for a realm. It answers with whatever issuer it is
// told to claim, which is how the issuer-split behaviour is exercised without
// a Keycloak.
func discoveryServer(t *testing.T, claimedIssuer string) *httptest.Server {
	t.Helper()
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != wellKnownPath {
			http.NotFound(w, r)
			return
		}
		issuer := claimedIssuer
		if issuer == "" {
			issuer = srv.URL
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer": issuer,
			// Front-channel URLs on the PUBLIC hostname, back-channel on the
			// origin the request came in over: exactly what Keycloak does.
			"authorization_endpoint":                issuer + "/protocol/openid-connect/auth",
			"end_session_endpoint":                  issuer + "/protocol/openid-connect/logout",
			"token_endpoint":                        srv.URL + "/protocol/openid-connect/token",
			"jwks_uri":                              srv.URL + "/protocol/openid-connect/certs",
			"code_challenge_methods_supported":      []string{"plain", "S256"},
			"id_token_signing_alg_values_supported": []string{"RS256"},
		})
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestCreateAuthorizationRequest(t *testing.T) {
	const publicIssuer = "https://auth.example.test/realms/saas-stack"
	srv := discoveryServer(t, publicIssuer)

	client, err := New(Config{
		Issuer:       publicIssuer,
		DiscoveryURL: srv.URL, // the reachable address, not the advertised one
		ClientID:     "demo-app",
		ClientSecret: "s3cret",
		RedirectURI:  "https://demo.example.test/auth/callback",
	})
	if err != nil {
		t.Fatal(err)
	}

	store := NewMemoryStore(0)
	maxAge := 300
	req, err := client.CreateAuthorizationRequest(context.Background(), store, &AuthOptions{
		ReturnTo:  "/dashboard",
		Prompt:    "login",
		LoginHint: "ada@example.test",
		UILocales: "de",
		MaxAge:    &maxAge,
		Extra:     map[string]string{"kc_idp_hint": "google"},
	})
	if err != nil {
		t.Fatal(err)
	}

	u, err := url.Parse(req.URL)
	if err != nil {
		t.Fatal(err)
	}
	// The browser must be sent to the PUBLIC hostname even though discovery
	// was fetched from the internal one. This is the whole issuer split.
	if !strings.HasPrefix(req.URL, publicIssuer+"/protocol/openid-connect/auth") {
		t.Fatalf("authorization URL is %q, want it on the public issuer %q", req.URL, publicIssuer)
	}

	q := u.Query()
	for _, tc := range []struct{ key, want string }{
		{"client_id", "demo-app"},
		{"redirect_uri", "https://demo.example.test/auth/callback"},
		{"response_type", "code"},
		{"scope", "openid profile email"},
		{"state", req.State},
		{"nonce", req.Nonce},
		{"code_challenge_method", "S256"},
		{"prompt", "login"},
		{"login_hint", "ada@example.test"},
		{"ui_locales", "de"},
		{"max_age", "300"},
		{"kc_idp_hint", "google"},
	} {
		if got := q.Get(tc.key); got != tc.want {
			t.Errorf("%s = %q, want %q", tc.key, got, tc.want)
		}
	}

	if req.State == "" || req.Nonce == "" || req.State == req.Nonce {
		t.Fatalf("state and nonce must both exist and differ (%q / %q)", req.State, req.Nonce)
	}
	if req.Transaction.CodeVerifier == "" {
		t.Fatal("no PKCE verifier was minted")
	}
	// The verifier itself must never leave this process — only its hash.
	if strings.Contains(req.URL, req.Transaction.CodeVerifier) {
		t.Fatal("the authorization URL carries the PKCE VERIFIER, not just the challenge")
	}
	if got, want := q.Get("code_challenge"), s256(req.Transaction.CodeVerifier); got != want {
		t.Fatalf("code_challenge = %q, want S256 of the stored verifier (%q)", got, want)
	}
	if n := len(req.Transaction.CodeVerifier); n < 43 || n > 128 {
		t.Fatalf("PKCE verifier is %d characters; RFC 7636 §4.1 requires 43–128", n)
	}
	if req.Transaction.ReturnTo != "/dashboard" {
		t.Fatalf("ReturnTo = %q", req.Transaction.ReturnTo)
	}

	// It really was stored, under its state, one-shot.
	tx, found, err := store.Take(context.Background(), req.State)
	if err != nil || !found {
		t.Fatalf("the transaction was not stored: found=%v err=%v", found, err)
	}
	if tx.Nonce != req.Nonce || tx.CodeVerifier != req.Transaction.CodeVerifier {
		t.Fatal("the stored transaction is not the one that was returned")
	}
}

func TestCreateAuthorizationRequestGeneratesFreshValues(t *testing.T) {
	srv := discoveryServer(t, "")
	client, err := New(Config{
		Issuer:      srv.URL,
		ClientID:    "demo-app",
		RedirectURI: "https://demo.example.test/auth/callback",
	})
	if err != nil {
		t.Fatal(err)
	}
	store := NewMemoryStore(0)
	seen := map[string]bool{}
	for i := 0; i < 25; i++ {
		req, err := client.CreateAuthorizationRequest(context.Background(), store, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, v := range []string{req.State, req.Nonce, req.Transaction.CodeVerifier} {
			if seen[v] {
				t.Fatalf("a value repeated across logins: %q", v)
			}
			seen[v] = true
		}
	}
}

// The issuer in the document is checked against the configured issuer. Getting
// this wrong is not cosmetic: `iss` is validated against it, so a mismatch
// would either reject every real token or accept one from the wrong realm.
func TestIssuerMismatchIsRefused(t *testing.T) {
	srv := discoveryServer(t, "https://auth.other.test/realms/somewhere-else")
	client, err := New(Config{
		Issuer:       "https://auth.example.test/realms/saas-stack",
		DiscoveryURL: srv.URL,
		ClientID:     "demo-app",
		RedirectURI:  "https://demo.example.test/auth/callback",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Provider(context.Background())
	if err == nil {
		t.Fatal("a realm advertising a different issuer must be refused")
	}
	if CodeOf(err) != CodeIssuerMismatch {
		t.Fatalf("code = %q, want %q (%v)", CodeOf(err), CodeIssuerMismatch, err)
	}
}

func TestDiscoveryFailureIsNotCached(t *testing.T) {
	// An app must be able to start while the realm is still coming up; a
	// sync.Once around discovery would cache the failure for the life of the
	// process.
	up := false
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !up {
			http.Error(w, "starting", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                 srv.URL,
			"authorization_endpoint": srv.URL + "/auth",
			"token_endpoint":         srv.URL + "/token",
			"jwks_uri":               srv.URL + "/certs",
		})
	}))
	defer srv.Close()

	client, err := New(Config{Issuer: srv.URL, ClientID: "demo-app", RedirectURI: "https://demo.example.test/cb"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Provider(context.Background()); err == nil {
		t.Fatal("expected the first attempt to fail")
	} else if CodeOf(err) != CodeDiscoveryFailed {
		t.Fatalf("code = %q, want %q", CodeOf(err), CodeDiscoveryFailed)
	}
	up = true
	if _, err := client.Provider(context.Background()); err != nil {
		t.Fatalf("the second attempt must succeed once the realm is up: %v", err)
	}
}

func TestHandleCallbackRefusals(t *testing.T) {
	srv := discoveryServer(t, "")
	client, err := New(Config{Issuer: srv.URL, ClientID: "demo-app", RedirectURI: "https://demo.example.test/cb"})
	if err != nil {
		t.Fatal(err)
	}

	// A live login, to have a real state to replay.
	store := NewMemoryStore(0)
	req, err := client.CreateAuthorizationRequest(context.Background(), store, nil)
	if err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name       string
		query      url.Values
		store      TransactionStore
		wantCode   ErrorCode
		wantOAuth  string
		wantDetail string
	}{
		{
			name:     "no state at all",
			query:    url.Values{"code": {"abc"}},
			store:    NewMemoryStore(0),
			wantCode: CodeInvalidState,
		},
		{
			name:     "state nobody started",
			query:    url.Values{"state": {"forged"}, "code": {"abc"}},
			store:    NewMemoryStore(0),
			wantCode: CodeInvalidState,
		},
		{
			// The IdP's own refusal must reach the app as its own words: a
			// gateway 403 with access_denied means registration is closed for
			// this app, not that the user typed the wrong password.
			name:      "the IdP refused",
			query:     url.Values{"state": {"anything"}, "error": {"access_denied"}, "error_description": {"registration is closed"}},
			store:     NewMemoryStore(0),
			wantCode:  CodeAuthorizationError,
			wantOAuth: "access_denied",
		},
		{
			name:     "state with no code",
			query:    url.Values{"state": {req.State}},
			store:    store,
			wantCode: CodeInvalidState,
		},
		{
			// The transaction was consumed by the previous case even though it
			// failed, so this replay finds nothing.
			name:     "replay of a consumed transaction",
			query:    url.Values{"state": {req.State}, "code": {"abc"}},
			store:    store,
			wantCode: CodeInvalidState,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := client.HandleCallback(context.Background(), tc.store, tc.query)
			if err == nil {
				t.Fatal("expected a refusal")
			}
			if CodeOf(err) != tc.wantCode {
				t.Fatalf("code = %q, want %q (%v)", CodeOf(err), tc.wantCode, err)
			}
			if tc.wantOAuth != "" {
				e, _ := AsError(err)
				if e.OAuthError != tc.wantOAuth {
					t.Fatalf("OAuthError = %q, want %q", e.OAuthError, tc.wantOAuth)
				}
				if e.OAuthErrorDescription == "" {
					t.Fatal("the IdP's error_description was dropped; it is the sentence to show the user")
				}
			}
		})
	}
}

func TestLogoutURL(t *testing.T) {
	const publicIssuer = "https://auth.example.test/realms/saas-stack"
	srv := discoveryServer(t, publicIssuer)
	client, err := New(Config{
		Issuer: publicIssuer, DiscoveryURL: srv.URL,
		ClientID: "demo-app", RedirectURI: "https://demo.example.test/cb",
	})
	if err != nil {
		t.Fatal(err)
	}

	got, err := client.LogoutURL(context.Background(), LogoutOptions{
		PostLogoutRedirectURI: "https://demo.example.test/",
		IDTokenHint:           "the.id.token",
		State:                 "xyz",
	})
	if err != nil {
		t.Fatal(err)
	}
	// The end-session endpoint is FRONT-channel, so it must be the public one
	// even though discovery came from the internal address.
	if !strings.HasPrefix(got, publicIssuer+"/protocol/openid-connect/logout?") {
		t.Fatalf("logout URL = %q, want it on the public issuer", got)
	}
	u, _ := url.Parse(got)
	q := u.Query()
	if q.Get("id_token_hint") != "the.id.token" {
		t.Errorf("id_token_hint = %q", q.Get("id_token_hint"))
	}
	// Keycloak ignores post_logout_redirect_uri unless the session is named;
	// client_id is always sent so the redirect survives a destroyed session.
	if q.Get("client_id") != "demo-app" {
		t.Errorf("client_id = %q, want it always present", q.Get("client_id"))
	}
	if q.Get("post_logout_redirect_uri") != "https://demo.example.test/" {
		t.Errorf("post_logout_redirect_uri = %q", q.Get("post_logout_redirect_uri"))
	}
	if q.Get("state") != "xyz" {
		t.Errorf("state = %q", q.Get("state"))
	}
}

func TestClientAccountURLDefaultsToThisClient(t *testing.T) {
	client, err := New(Config{
		Issuer:      "https://auth.example.test/realms/saas-stack",
		ClientID:    "demo-app",
		RedirectURI: "https://demo.example.test/auth/callback",
	})
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(client.AccountURL(AccountURLOptions{}))
	if err != nil {
		t.Fatal(err)
	}
	if u.Query().Get("referrer") != "demo-app" {
		t.Fatalf("referrer = %q", u.Query().Get("referrer"))
	}
	// referrer_uri must match a registered redirect URI or Keycloak silently
	// drops the back-link, so defaulting it to the callback is the safe guess.
	if u.Query().Get("referrer_uri") != "https://demo.example.test/auth/callback" {
		t.Fatalf("referrer_uri = %q", u.Query().Get("referrer_uri"))
	}
}
