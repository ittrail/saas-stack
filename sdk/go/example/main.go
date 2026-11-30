// A tiny web app on the IT-Trail SaaS Stack: it registers itself, signs a user
// in, shows who they are, and links to the two pages it does not build.
//
// Run it against the local dev stack:
//
//	cd sdk/go/example
//	STACK_APP_URL=http://localhost:8099 \
//	STACK_ISSUER=http://auth.saas.localtest.me:8080/realms/saas-stack \
//	PLATFORM_URL=http://platform.saas-stack.saas.localtest.me:8080 \
//	PLATFORM_ADMIN_KEY=$(grep '^PLATFORM_ADMIN_KEY=' ../../../docker_compose_pkg_dev/.env | cut -d= -f2) \
//	AUTH_GATEWAY_URL=http://auth-gw.saas-stack.saas.localtest.me:8080 \
//	go run .
//
// Then open http://localhost:8099.
//
// The whole app is one file and the SDK does the three things that are hard:
// the self-registration, the sign-in, and the issuer split.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"html/template"
	"log"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	stack "github.com/ittrail/saas-stack/sdk/go"
)

// ── Configuration ──────────────────────────────────────────────────────────

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

var (
	appID     = env("STACK_APP_ID", "go-sdk-example")
	appName   = env("STACK_APP_NAME", "Go SDK Example")
	appURL    = strings.TrimRight(env("STACK_APP_URL", "http://localhost:8099"), "/")
	issuer    = env("STACK_ISSUER", "http://auth.saas.localtest.me:8080/realms/saas-stack")
	portalURL = env("STACK_PORTAL_URL", "http://auth.saas.localtest.me:8080")
	listen    = env("LISTEN", ":8099")

	// Where discovery is fetched. Unset, it is the gateway's discovery when
	// AUTH_GATEWAY_URL is set (below). See Config.DiscoveryURL — this is the
	// setting that costs people an afternoon.
	discoveryURL = os.Getenv("STACK_DISCOVERY_URL")

	// The auth gateway. Discovery through it sends every sign-in through the
	// consent gate, and the code exchange through it stamps
	// app_access_<appId> and enforces per-app registration control.
	gatewayURL = strings.TrimRight(os.Getenv("AUTH_GATEWAY_URL"), "/")

	// Optional: self-register on boot. Without these the app expects
	// STACK_CLIENT_ID / STACK_CLIENT_SECRET to be set already. The first boot
	// uses the operator's PLATFORM_ADMIN_KEY; the result carries the app's own
	// APIKey (register scope), which every later boot uses instead -- set
	// SAAS_STACK_APP_KEY and drop the master key.
	platformURL   = os.Getenv("PLATFORM_URL")
	platformAdmin = os.Getenv("PLATFORM_ADMIN_KEY")
	platformApp   = os.Getenv("SAAS_STACK_APP_KEY")
)

func main() {
	callback := appURL + "/auth/callback"

	// ── 1. Self-registration ────────────────────────────────────────────
	//
	// Convergent and safe to call on every boot, and it must never block or
	// fail startup: a stack that is briefly unreachable must not stop this app
	// from serving. The declaration says only what this app alone knows.
	var registration *stack.BackgroundRegistration
	if platformURL != "" && (platformAdmin != "" || platformApp != "") {
		registrar, err := stack.NewRegistrar(stack.RegistrarConfig{
			BaseURL:  platformURL,
			AppKey:   platformApp,
			AdminKey: platformAdmin,
			Logger:   slog.Default(),
		})
		if err != nil {
			log.Fatalf("registrar: %v", err)
		}
		registration = registrar.RegisterInBackground(context.Background(), stack.Registration{
			AppID:       appID,
			DisplayName: appName,
			Auth: stack.AuthDeclaration{
				// Built from the same appURL the login handler redirects with,
				// so a declared URI and a used URI cannot disagree.
				RedirectURIs: []string{callback},
				WebOrigins:   []string{appURL},
			},
			Billing: &stack.BillingDeclaration{
				TierAfterRegistration: "free",
				Tiers: []stack.Tier{
					{
						Key:         "free",
						DisplayName: map[string]string{"en": "Free"},
						Features:    []map[string]string{{"en": "One workspace"}},
						// No amount: this tier creates no product at the
						// payment processor, which is how a free plan says so.
					},
					{
						Key:         "pro",
						DisplayName: map[string]string{"en": "Pro"},
						Features:    []map[string]string{{"en": "Ten workspaces"}, {"en": "Priority support"}},
						// The AMOUNT, never a provider price id.
						MonthlyPrice: "9.00",
						AnnualPrice:  "90.00",
						Currency:     "EUR",
						Featured:     true,
					},
				},
			},
			Email: &stack.EmailDeclaration{BrandName: appName},
		})
	}

	// ── 2. The client ───────────────────────────────────────────────────
	cfg := stack.Config{
		// What the BROWSER sees, and therefore the `iss` on every token.
		Issuer: issuer,
		// The gateway's discovery, over an address THIS PROCESS can reach. It
		// names the gateway as the authorization endpoint; token and JWKS URLs
		// come back on the address the gateway asked Keycloak over.
		DiscoveryURL: discoveryURL,
		ClientID:     env("STACK_CLIENT_ID", appID+"-app"),
		ClientSecret: os.Getenv("STACK_CLIENT_SECRET"),
		RedirectURI:  callback,
	}
	if registration != nil {
		// The secret is learned from the registration AFTER this struct is
		// built, so it is read through a getter rather than captured.
		cfg.ClientSecretFunc = registration.ClientSecret
	}
	if gatewayURL != "" {
		if cfg.DiscoveryURL == "" {
			cfg.DiscoveryURL = fmt.Sprintf("%s/api/v1/%s/.well-known/openid-configuration", gatewayURL, appID)
		}
		cfg.TokenEndpoint = fmt.Sprintf("%s/api/v1/%s/protocol/openid-connect/token", gatewayURL, appID)
	}

	client, err := stack.New(cfg)
	if err != nil {
		log.Fatalf("stack client: %v", err)
	}

	app := &webapp{client: client, sessions: newSessions()}

	mux := http.NewServeMux()
	mux.HandleFunc("/", app.home)
	mux.HandleFunc("/auth/login", app.login)
	mux.HandleFunc("/auth/callback", app.callback)
	mux.HandleFunc("/auth/logout", app.logout)

	log.Printf("%s listening on %s (public %s)", appName, listen, appURL)
	log.Printf("  issuer     %s", issuer)
	if discoveryURL != "" {
		log.Printf("  discovery  %s  (the issuer split is in use)", discoveryURL)
	}
	if cfg.TokenEndpoint != "" {
		log.Printf("  token      %s  (through the gateway)", cfg.TokenEndpoint)
	}
	log.Fatal(http.ListenAndServe(listen, mux))
}

// ── The app ────────────────────────────────────────────────────────────────

type webapp struct {
	client   *stack.Client
	sessions *sessions
}

func (a *webapp) home(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	sess := a.sessions.get(r)
	data := pageData{AppName: appName, AppID: appID}
	if sess != nil && sess.User.Subject != "" {
		data.SignedIn = true
		data.User = sess.User
		data.AppAccess = sess.AppAccess
		data.RealmRoles = sess.RealmRoles
		// The two links this app does not build. Neither is authentication;
		// both are the reason it can stop at authentication.
		data.AccountURL = a.client.AccountURL(stack.AccountURLOptions{ReferrerURI: appURL + "/auth/callback"})
		data.PlanURL = stack.PlanURL(portalURL, appID, stack.PlanURLOptions{})
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = homeTemplate.Execute(w, data)
}

func (a *webapp) login(w http.ResponseWriter, r *http.Request) {
	sess := a.sessions.ensure(w, r)
	req, err := a.client.CreateAuthorizationRequest(r.Context(), sess.store(), &stack.AuthOptions{
		ReturnTo: "/",
	})
	if err != nil {
		a.fail(w, "could not start the sign-in", err)
		return
	}
	http.Redirect(w, r, req.URL, http.StatusFound)
}

func (a *webapp) callback(w http.ResponseWriter, r *http.Request) {
	sess := a.sessions.ensure(w, r)

	result, err := a.client.HandleCallback(r.Context(), sess.store(), r.URL.Query())
	if err != nil {
		// The code is what an app decides on — never the message.
		switch stack.CodeOf(err) {
		case stack.CodeInvalidState:
			http.Error(w, "This sign-in link is stale. Start again.", http.StatusBadRequest)
		case stack.CodeAuthorizationError:
			e, _ := stack.AsError(err)
			msg := e.OAuthErrorDescription
			if msg == "" {
				msg = e.OAuthError
			}
			http.Error(w, "The identity provider refused: "+msg, http.StatusForbidden)
		case stack.CodeTokenRequestFailed:
			e, _ := stack.AsError(err)
			// access_denied + 403 from the gateway means registration is
			// closed for this app, not a bad password.
			http.Error(w, "Sign-in was refused: "+e.OAuthErrorDescription, http.StatusForbidden)
		default:
			a.fail(w, "sign-in failed", err)
		}
		return
	}

	sess.mu.Lock()
	sess.User = result.User
	sess.AccessToken = result.Tokens.AccessToken
	sess.RefreshToken = result.Tokens.RefreshToken
	sess.IDToken = result.Tokens.IDToken // the logout hint
	sess.AppAccess = result.Claims.AppAccess()
	sess.RealmRoles = result.Claims.RealmRoles()
	sess.mu.Unlock()

	// The SDK never redirects to ReturnTo; validate it first. Anything that is
	// not a same-site path is an open redirect waiting to happen.
	to := result.Transaction.ReturnTo
	if !strings.HasPrefix(to, "/") || strings.HasPrefix(to, "//") {
		to = "/"
	}
	http.Redirect(w, r, to, http.StatusFound)
}

func (a *webapp) logout(w http.ResponseWriter, r *http.Request) {
	sess := a.sessions.get(r)
	hint := ""
	if sess != nil {
		sess.mu.RLock()
		hint = sess.IDToken
		sess.mu.RUnlock()
	}

	url, err := a.client.LogoutURL(r.Context(), stack.LogoutOptions{
		PostLogoutRedirectURI: appURL + "/",
		IDTokenHint:           hint,
	})
	if err != nil {
		a.fail(w, "could not build the logout URL", err)
		return
	}
	// Destroy our own session FIRST: an IdP logout that fails must not leave
	// the user signed into this app.
	a.sessions.destroy(w, r)
	http.Redirect(w, r, url, http.StatusFound)
}

func (a *webapp) fail(w http.ResponseWriter, what string, err error) {
	log.Printf("%s: %v", what, err)
	http.Error(w, what+" ("+string(stack.CodeOf(err))+")", http.StatusInternalServerError)
}

// ── Sessions ───────────────────────────────────────────────────────────────
//
// A cookie and a map. A real app has a session library; the SDK cares about
// neither, which is the point of stack.FuncStore.

const sessionCookie = "gosdk_session"

type session struct {
	mu           sync.RWMutex
	User         stack.User
	AccessToken  string
	RefreshToken string
	IDToken      string
	AppAccess    []string
	RealmRoles   []string

	// The one login-transaction slot, exactly like a session field would be.
	tx    *stack.Transaction
	hasTx bool
}

// store hands the SDK this session's single transaction slot.
func (s *session) store() stack.TransactionStore {
	return stack.FuncStore(
		func(context.Context) (stack.Transaction, bool, error) {
			s.mu.RLock()
			defer s.mu.RUnlock()
			if !s.hasTx {
				return stack.Transaction{}, false, nil
			}
			return *s.tx, true, nil
		},
		func(_ context.Context, tx *stack.Transaction) error {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.tx, s.hasTx = tx, tx != nil
			return nil
		},
	)
}

type sessions struct {
	mu sync.Mutex
	m  map[string]*session
}

func newSessions() *sessions { return &sessions{m: map[string]*session{}} }

func (s *sessions) get(r *http.Request) *session {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.m[c.Value]
}

func (s *sessions) ensure(w http.ResponseWriter, r *http.Request) *session {
	if sess := s.get(r); sess != nil {
		return sess
	}
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	id := base64.RawURLEncoding.EncodeToString(b)
	sess := &session{}
	s.mu.Lock()
	s.m[id] = sess
	s.mu.Unlock()
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: id, Path: "/",
		HttpOnly: true, SameSite: http.SameSiteLaxMode,
		Secure:  strings.HasPrefix(appURL, "https://"),
		Expires: time.Now().Add(8 * time.Hour),
	})
	return sess
}

func (s *sessions) destroy(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		s.mu.Lock()
		delete(s.m, c.Value)
		s.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1})
}

// ── The page ───────────────────────────────────────────────────────────────

type pageData struct {
	AppName    string
	AppID      string
	SignedIn   bool
	User       stack.User
	AppAccess  []string
	RealmRoles []string
	AccountURL string
	PlanURL    string
}

var homeTemplate = template.Must(template.New("home").Parse(`<!doctype html>
<meta charset="utf-8">
<title>{{.AppName}}</title>
<style>
 body{font:16px/1.6 system-ui,sans-serif;max-width:44rem;margin:4rem auto;padding:0 1.5rem;
      background:#14110d;color:#e8e2d8}
 a{color:#f0b429} h1{font-size:1.4rem} dt{color:#8a8072;font-size:.85rem;margin-top:.6rem}
 dd{margin:0;font-family:ui-monospace,monospace} .links a{display:inline-block;margin-right:1.5rem}
 code{background:#221d16;padding:.1rem .35rem;border-radius:.2rem}
</style>
<h1>{{.AppName}}</h1>
{{if .SignedIn}}
  <p>Signed in.</p>
  <dl>
    <dt>sub — the stable id; key your records on this, never on the email</dt><dd>{{.User.Subject}}</dd>
    <dt>email</dt><dd>{{.User.Email}} {{if .User.EmailVerified}}(verified){{end}}</dd>
    <dt>name</dt><dd>{{.User.Name}}</dd>
    <dt>preferred_username</dt><dd>{{.User.PreferredUsername}}</dd>
    <dt>app_access_* — the apps this user has ever signed into</dt>
    <dd>{{if .AppAccess}}{{range .AppAccess}}<code>{{.}}</code> {{end}}{{else}}<em>none in this ID token &mdash; a first sign-in, or a client that predates the mapper; ask the gateway</em>{{end}}</dd>
    <dt>realm roles</dt><dd>{{range .RealmRoles}}<code>{{.}}</code> {{end}}</dd>
  </dl>
  <p class="links">
    <a href="{{.AccountURL}}">Manage my account</a>
    <a href="{{.PlanURL}}">Manage my plan</a>
    <a href="/auth/logout">Sign out</a>
  </p>
  <p><small>Neither of the first two is a page this app builds. That is the point.</small></p>
{{else}}
  <p><a href="/auth/login">Sign in</a></p>
{{end}}
`))
