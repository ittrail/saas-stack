package stack

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func minimalRegistration() Registration {
	return Registration{
		AppID:       "demo",
		DisplayName: "Demo",
		Auth:        AuthDeclaration{RedirectURIs: []string{"https://demo.example.test/auth/callback"}},
	}
}

func TestRegistrationValidate(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*Registration)
		wantIn string // "" means it must be accepted
	}{
		{name: "minimal", mutate: func(*Registration) {}},
		{name: "app id too short", mutate: func(r *Registration) { r.AppID = "a" }, wantIn: "AppID"},
		{name: "app id uppercase", mutate: func(r *Registration) { r.AppID = "Demo" }, wantIn: "AppID"},
		{name: "app id leading hyphen", mutate: func(r *Registration) { r.AppID = "-demo" }, wantIn: "AppID"},
		{name: "app id trailing hyphen", mutate: func(r *Registration) { r.AppID = "demo-" }, wantIn: "AppID"},
		{name: "app id with a hyphen inside", mutate: func(r *Registration) { r.AppID = "go-sdk-demo" }},
		{name: "no display name", mutate: func(r *Registration) { r.DisplayName = " " }, wantIn: "DisplayName"},
		{name: "no redirect uri", mutate: func(r *Registration) { r.Auth.RedirectURIs = nil }, wantIn: "RedirectURIs"},
		{name: "relative redirect uri", mutate: func(r *Registration) {
			r.Auth.RedirectURIs = []string{"/auth/callback"}
		}, wantIn: "absolute"},
		{name: "a sign-out landing and a sign-in start", mutate: func(r *Registration) {
			r.Auth.PostLogoutRedirectURIs = []string{"https://demo.example.test/signed-out"}
			r.Auth.InitiateLoginURI = "https://demo.example.test/auth/login"
		}},
		{name: "a relative sign-out landing", mutate: func(r *Registration) {
			r.Auth.PostLogoutRedirectURIs = []string{"/signed-out"}
		}, wantIn: "PostLogoutRedirectURIs"},
		{name: "a relative sign-in start", mutate: func(r *Registration) {
			r.Auth.InitiateLoginURI = "/auth/login"
		}, wantIn: "InitiateLoginURI"},

		// A catalogue, never a hand-made price id: a deploy must not be able
		// to change what a customer is charged.
		{name: "a tier with an amount", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{{Key: "pro", DisplayName: map[string]string{"en": "Pro"}, MonthlyPrice: "6.00", Currency: "EUR"}}}
		}},
		{name: "a free tier declares no amount at all", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{
				TierAfterRegistration: "free",
				Tiers:                 []Tier{{Key: "free", DisplayName: map[string]string{"en": "Free"}}},
			}
		}},
		{name: "a stripe price id is refused", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{{Key: "pro", DisplayName: map[string]string{"en": "Pro"}, MonthlyPrice: "price_1AbcDEF"}}}
		}, wantIn: "AMOUNT"},
		{name: "an annual price id is refused too", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{{Key: "pro", DisplayName: map[string]string{"en": "Pro"}, AnnualPrice: "plan_xyz"}}}
		}, wantIn: "AMOUNT"},
		{name: "a credit pack price id is refused", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{CreditPacks: []CreditPack{{Key: "small", Price: "price_1Abc", Credits: []PackCredit{{ID: "runs", Amount: 100}}}}}
		}, wantIn: "provider price id"},
		{name: "a tier with no key", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{{DisplayName: map[string]string{"en": "?"}}}}
		}, wantIn: "no Key"},
		{name: "a tier with no display name", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{{Key: "pro"}}}
		}, wantIn: "DisplayName"},
		{name: "a duplicate tier key", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{
				{Key: "pro", DisplayName: map[string]string{"en": "Pro"}},
				{Key: "pro", DisplayName: map[string]string{"en": "Pro again"}},
			}}
		}, wantIn: "twice"},
		{name: "a two-letter currency", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{Tiers: []Tier{{Key: "pro", DisplayName: map[string]string{"en": "Pro"}, Currency: "EU"}}}
		}, wantIn: "three-letter"},
		{name: "a default tier that is not in the catalogue", mutate: func(r *Registration) {
			r.Billing = &BillingDeclaration{
				TierAfterRegistration: "starter",
				Tiers:                 []Tier{{Key: "free", DisplayName: map[string]string{"en": "Free"}}},
			}
		}, wantIn: "TierAfterRegistration"},

		{name: "mcp with a scope", mutate: func(r *Registration) {
			r.MCP = &MCPDeclaration{ResourceURL: "https://demo.example.test/mcp", Scopes: []MCPScope{{Name: "demo:read"}}}
		}},
		{name: "mcp with no scopes", mutate: func(r *Registration) {
			r.MCP = &MCPDeclaration{ResourceURL: "https://demo.example.test/mcp"}
		}, wantIn: "Scopes"},
		{name: "mcp with a relative resource url", mutate: func(r *Registration) {
			r.MCP = &MCPDeclaration{ResourceURL: "/mcp", Scopes: []MCPScope{{Name: "demo:read"}}}
		}, wantIn: "ResourceURL"},

		{name: "a short gdpr webhook secret", mutate: func(r *Registration) {
			r.GDPR = &GDPRDeclaration{DeleteUserURL: "https://d/x", ExportUserDataURL: "https://d/y", WebhookSecret: "short"}
		}, wantIn: "32 characters"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			reg := minimalRegistration()
			tc.mutate(&reg)
			err := reg.Validate()
			if tc.wantIn == "" {
				if err != nil {
					t.Fatalf("unexpected refusal: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("expected a refusal")
			}
			if CodeOf(err) != CodeInvalidConfig {
				t.Fatalf("code = %q, want %q", CodeOf(err), CodeInvalidConfig)
			}
			if !strings.Contains(err.Error(), tc.wantIn) {
				t.Fatalf("error %q does not mention %q", err, tc.wantIn)
			}
		})
	}
}

// The payload shape is a contract with the stack's POST /api/v1/apps. It is
// also a contract about what an app may NOT say: the realm-wide settings have
// no field to put them in, and this pins that they are absent from the wire.
// Where a sign-out lands and where a sign-in starts travel under the auth
// block's own names, and are ABSENT when unset: an omitted post-logout list
// keeps Keycloak's "+", and the stack's schema is strict about keys.
func TestAuthSignOutAndSignInStartOnTheWire(t *testing.T) {
	reg := minimalRegistration()
	bare, err := json.Marshal(reg.Auth)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(bare), "postLogoutRedirectUris") || strings.Contains(string(bare), "initiateLoginUri") {
		t.Errorf("unset fields reach the wire: %s", bare)
	}
	reg.Auth.PostLogoutRedirectURIs = []string{"https://demo.example.test/signed-out"}
	reg.Auth.InitiateLoginURI = "https://demo.example.test/auth/login"
	b, _ := json.Marshal(reg.Auth)
	var wire map[string]any
	if err := json.Unmarshal(b, &wire); err != nil {
		t.Fatal(err)
	}
	if got, _ := wire["initiateLoginUri"].(string); got != "https://demo.example.test/auth/login" {
		t.Errorf("initiateLoginUri = %v", wire["initiateLoginUri"])
	}
	if got, _ := wire["postLogoutRedirectUris"].([]any); len(got) != 1 || got[0] != "https://demo.example.test/signed-out" {
		t.Errorf("postLogoutRedirectUris = %v", wire["postLogoutRedirectUris"])
	}
}

func TestRegistrationPayloadShape(t *testing.T) {
	graceMonths := 2
	reg := Registration{
		AppID:       "go-sdk-demo",
		DisplayName: "Go SDK Demo",
		Domain:      "demo.example.test",
		Auth: AuthDeclaration{
			RedirectURIs: []string{"https://demo.example.test/auth/callback"},
			WebOrigins:   []string{"https://demo.example.test"},
		},
		Billing: &BillingDeclaration{
			TierAfterRegistration: "free",
			Tiers: []Tier{
				{Key: "free", DisplayName: map[string]string{"en": "Free"}, Features: []map[string]string{{"en": "Up to 3 sites"}}},
				{Key: "pro", DisplayName: map[string]string{"en": "Pro"}, MonthlyPrice: "6.00", AnnualPrice: "60.00", Currency: "EUR", Featured: true},
			},
		},
		MCP: &MCPDeclaration{
			ResourceURL: "https://demo.example.test/mcp",
			Scopes:      []MCPScope{{Name: "demo:read", DisplayName: map[string]string{"en": "View your things"}}},
			DCR:         &DCRDeclaration{Enabled: true, MaxClients: 500, ConsentRequired: true},
		},
		Licensing: &LicensingDeclaration{GraceMonths: &graceMonths, Plans: map[string]map[string]int{"pro": {"max_things": 5}}},
		Email:     &EmailDeclaration{BrandName: "Go SDK Demo"},
	}

	raw, err := json.Marshal(reg)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}

	// The stack's schema names these in snake_case at the top level and
	// camelCase inside the blocks. Getting one wrong is a 400 nobody reads.
	for _, key := range []string{"app_id", "display_name", "domain", "auth", "billing", "mcp", "licensing", "email"} {
		if _, ok := got[key]; !ok {
			t.Errorf("payload has no %q", key)
		}
	}
	auth := got["auth"].(map[string]any)
	if _, ok := auth["redirectUris"]; !ok {
		t.Error("auth.redirectUris is missing")
	}

	// The rules, on the wire: an app declares only what it alone knows.
	// Password policy, MFA, identity providers and realm registration belong
	// to the realm and are shared with every other app on it.
	for _, forbidden := range []string{"passwordPolicy", "mfa", "identityProviders", "registrationEnabled"} {
		if _, ok := auth[forbidden]; ok {
			t.Errorf("auth carries %q, which is a realm-wide setting no app may declare", forbidden)
		}
	}

	billing := got["billing"].(map[string]any)
	tiers := billing["tiers"].([]any)
	free := tiers[0].(map[string]any)
	// A tier with no amount creates no product at the processor: that is how a
	// free tier declares itself, and an emitted empty string would not be it.
	if _, ok := free["monthlyPrice"]; ok {
		t.Error("the free tier emitted a monthlyPrice; an absent amount is how it says it is free")
	}
	pro := tiers[1].(map[string]any)
	if pro["monthlyPrice"] != "6.00" || pro["currency"] != "EUR" {
		t.Errorf("the pro tier's amount did not survive: %v", pro)
	}
	if pro["featured"] != true {
		t.Error("featured did not survive")
	}
	// Nothing in the catalogue may be a provider price identifier.
	if strings.Contains(string(raw), "price_") || strings.Contains(string(raw), "prod_") {
		t.Error("the payload carries something that looks like a provider price id")
	}
}

// trustedHosts widens the realm's Trusted Hosts policy for this app's MCP
// clients. It rides under its camelCase name when declared, and is absent —
// never null, which the stack's schema refuses — when it is not.
func TestDCRTrustedHostsOnTheWire(t *testing.T) {
	dcrOf := func(t *testing.T, dcr *DCRDeclaration) map[string]any {
		t.Helper()
		reg := minimalRegistration()
		reg.MCP = &MCPDeclaration{
			ResourceURL: "https://demo.example.test/mcp",
			Scopes:      []MCPScope{{Name: "demo:read"}},
			DCR:         dcr,
		}
		raw, err := json.Marshal(reg)
		if err != nil {
			t.Fatal(err)
		}
		var got map[string]any
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		return got["mcp"].(map[string]any)["dcr"].(map[string]any)
	}

	t.Run("declared", func(t *testing.T) {
		dcr := dcrOf(t, &DCRDeclaration{Enabled: true, TrustedHosts: []string{"agent.example.test", "tools.example.test"}})
		hosts, ok := dcr["trustedHosts"].([]any)
		if !ok {
			t.Fatalf("dcr.trustedHosts is missing or not a list: %v", dcr)
		}
		if len(hosts) != 2 || hosts[0] != "agent.example.test" || hosts[1] != "tools.example.test" {
			t.Errorf("dcr.trustedHosts = %v", hosts)
		}
	})

	t.Run("not declared", func(t *testing.T) {
		dcr := dcrOf(t, &DCRDeclaration{Enabled: true})
		if v, ok := dcr["trustedHosts"]; ok {
			t.Errorf("dcr carries trustedHosts = %v although none were declared", v)
		}
	})
}

func TestRegistrarPostsAndReadsBack(t *testing.T) {
	var gotPath, gotAuth, gotType string
	var gotBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotType = r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type")
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{
			"appId":"demo","displayName":"Demo","status":"active","apiKey":"sk_test",
			"auth":{"tenantId":"demo","enabled":true,
			  "client":{"clientId":"demo-app","secret":"the-secret","enabled":true,
			            "redirectUris":["https://demo.example.test/auth/callback"]}},
			"createdAt":"2026-08-31T00:00:00.000Z"}`))
	}))
	defer srv.Close()

	reg, err := NewRegistrar(RegistrarConfig{BaseURL: srv.URL + "/", AdminKey: "admin-key"})
	if err != nil {
		t.Fatal(err)
	}
	res, err := reg.Register(context.Background(), minimalRegistration())
	if err != nil {
		t.Fatal(err)
	}

	if gotPath != "/api/v1/apps" {
		t.Errorf("path = %q", gotPath)
	}
	if gotAuth != "Bearer admin-key" {
		t.Errorf("Authorization = %q", gotAuth)
	}
	if gotType != "application/json" {
		t.Errorf("Content-Type = %q", gotType)
	}
	if gotBody["app_id"] != "demo" {
		t.Errorf("app_id = %v", gotBody["app_id"])
	}
	if res.ClientID() != "demo-app" || res.ClientSecret() != "the-secret" {
		t.Errorf("client = %q / %q", res.ClientID(), res.ClientSecret())
	}
	if res.APIKey != "sk_test" {
		t.Errorf("apiKey = %q", res.APIKey)
	}
}

func TestRegistrarSurfacesTheStacksRefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"VALIDATION_ERROR","message":"Invalid app configuration"}`))
	}))
	defer srv.Close()

	reg, _ := NewRegistrar(RegistrarConfig{BaseURL: srv.URL, AdminKey: "k"})
	_, err := reg.Register(context.Background(), minimalRegistration())
	if err == nil {
		t.Fatal("expected the stack's refusal to surface")
	}
	e, ok := AsError(err)
	if !ok || e.Code != CodeRegistrationFailed {
		t.Fatalf("code = %q", CodeOf(err))
	}
	if e.Status != http.StatusBadRequest {
		t.Errorf("status = %d", e.Status)
	}
	// The stack's own words are what an operator needs in the log.
	if !strings.Contains(e.Details, "Invalid app configuration") {
		t.Errorf("details = %q", e.Details)
	}
}

// A stack that is briefly unreachable must not stop the app from serving.
func TestRegisterInBackgroundNeverFailsTheBoot(t *testing.T) {
	reg, err := NewRegistrar(RegistrarConfig{
		// Nothing listens here.
		BaseURL:  "http://127.0.0.1:1/",
		AdminKey: "k",
	})
	if err != nil {
		t.Fatal(err)
	}
	bg := reg.RegisterInBackground(context.Background(), minimalRegistration())

	// The secret getter is safe to call before the answer arrives — that is
	// what makes it usable as Config.ClientSecretFunc from the first line of
	// main.
	if s := bg.ClientSecret(); s != "" {
		t.Fatalf("ClientSecret() = %q before the stack answered", s)
	}

	<-bg.Done()
	result, err := bg.Result()
	if result != nil {
		t.Fatal("no result was possible")
	}
	if CodeOf(err) != CodeRegistrationFailed {
		t.Fatalf("code = %q, want %q (%v)", CodeOf(err), CodeRegistrationFailed, err)
	}
	if bg.ClientSecret() != "" || bg.APIKey() != "" {
		t.Fatal("a failed registration must yield no credentials")
	}
}

func TestRegisterInBackgroundHandsBackTheSecret(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"appId":"demo","auth":{"client":{"clientId":"demo-app","secret":"learned-at-boot"}},"apiKey":"sk"}`))
	}))
	defer srv.Close()

	reg, _ := NewRegistrar(RegistrarConfig{BaseURL: srv.URL, AdminKey: "k"})
	bg := reg.RegisterInBackground(context.Background(), minimalRegistration())
	if _, err := bg.Wait(context.Background()); err != nil {
		t.Fatal(err)
	}
	if bg.ClientSecret() != "learned-at-boot" {
		t.Fatalf("ClientSecret() = %q", bg.ClientSecret())
	}

	// And it drops straight into a Config, which is the whole point.
	cfg := Config{ClientSecretFunc: bg.ClientSecret}
	if cfg.secret() != "learned-at-boot" {
		t.Fatalf("Config.secret() = %q", cfg.secret())
	}
}

func TestNewRegistrarValidates(t *testing.T) {
	tests := []struct {
		name string
		cfg  RegistrarConfig
	}{
		{name: "no base url", cfg: RegistrarConfig{AdminKey: "k"}},
		{name: "neither key", cfg: RegistrarConfig{BaseURL: "https://platform.example.test"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewRegistrar(tc.cfg); CodeOf(err) != CodeInvalidConfig {
				t.Fatalf("code = %q, want %q", CodeOf(err), CodeInvalidConfig)
			}
		})
	}
	if _, err := NewRegistrar(RegistrarConfig{BaseURL: "https://platform.example.test", AppKey: "ssk_test_own"}); err != nil {
		t.Fatalf("an app key alone is enough: %v", err)
	}
}

// The app's own key is what an app runs on after its first registration; the
// master key is for that first registration only and can then leave the
// app's environment.
func TestRegistrarPrefersTheAppKey(t *testing.T) {
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"appId":"demo","status":"active"}`))
	}))
	defer srv.Close()

	both, _ := NewRegistrar(RegistrarConfig{BaseURL: srv.URL, AdminKey: "admin-key", AppKey: "ssk_test_own"})
	if _, err := both.Register(context.Background(), minimalRegistration()); err != nil {
		t.Fatal(err)
	}
	alone, _ := NewRegistrar(RegistrarConfig{BaseURL: srv.URL, AppKey: "ssk_test_own"})
	if _, err := alone.Register(context.Background(), minimalRegistration()); err != nil {
		t.Fatal(err)
	}
	for i, got := range seen {
		if got != "Bearer ssk_test_own" {
			t.Fatalf("call %d used %q, want the app key", i, got)
		}
	}
}

func TestA403OnTheAppKeyNamesTheRegisterScope(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"REGISTER_SCOPE_REQUIRED"}`))
	}))
	defer srv.Close()
	reg, _ := NewRegistrar(RegistrarConfig{BaseURL: srv.URL, AppKey: "ssk_test_old"})
	_, err := reg.Register(context.Background(), minimalRegistration())
	if err == nil || !strings.Contains(err.Error(), "register scope") {
		t.Fatalf("err = %v, want the register scope named", err)
	}
}

// Theme, GDPR and consents are per app, and declared here.
func TestDeclarationCarriesThemeGDPRAndConsents(t *testing.T) {
	required := true
	reg := minimalRegistration()
	reg.Theme = &ThemeDeclaration{PrimaryColor: "#123456", LogoURL: "https://demo.example.test/logo.png"}
	reg.GDPR = &GDPRDeclaration{
		DeleteUserURL:     "https://demo.example.test/gdpr/delete",
		ExportUserDataURL: "https://demo.example.test/gdpr/export",
		SuspendUserURL:    "https://demo.example.test/gdpr/suspend",
		WebhookSecret:     strings.Repeat("s", 40),
	}
	reg.Consents = []ConsentDeclaration{
		{Key: "terms", Version: "2026-09-08", URL: "https://demo.example.test/terms"},
		{Key: "dpa", Version: "1", URL: "https://demo.example.test/dpa", Title: map[string]string{"en": "DPA"}, Required: &required},
	}
	if err := reg.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(reg)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got["theme"].(map[string]any)["primaryColor"] != "#123456" {
		t.Fatalf("theme = %v", got["theme"])
	}
	if got["gdpr"].(map[string]any)["suspendUserUrl"] != "https://demo.example.test/gdpr/suspend" ||
		got["gdpr"].(map[string]any)["webhookSecret"] != strings.Repeat("s", 40) {
		t.Fatalf("gdpr = %v", got["gdpr"])
	}
	consents := got["consents"].([]any)
	if len(consents) != 2 || consents[1].(map[string]any)["required"] != true {
		t.Fatalf("consents = %v", got["consents"])
	}
}

// nil keeps what is stored; an empty slice tells the stack "nothing of our own".
func TestConsentsThreeStatesOnTheWire(t *testing.T) {
	omitted, _ := json.Marshal(minimalRegistration())
	if strings.Contains(string(omitted), `"consents"`) {
		t.Fatalf("nil consents must be omitted: %s", omitted)
	}
	reg := minimalRegistration()
	reg.Consents = []ConsentDeclaration{}
	empty, _ := json.Marshal(reg)
	if !strings.Contains(string(empty), `"consents":[]`) {
		t.Fatalf("an empty slice must reach the stack as []: %s", empty)
	}
}

func TestValidateGDPRAndConsents(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*Registration)
		wantIn string
	}{
		{name: "gdpr secret omitted keeps the stored one", mutate: func(r *Registration) {
			r.GDPR = &GDPRDeclaration{DeleteUserURL: "https://d.example.test/d", ExportUserDataURL: "https://d.example.test/e"}
		}},
		{name: "gdpr secret too short", mutate: func(r *Registration) {
			r.GDPR = &GDPRDeclaration{DeleteUserURL: "https://d.example.test/d", ExportUserDataURL: "https://d.example.test/e", WebhookSecret: "short"}
		}, wantIn: "32"},
		{name: "gdpr relative url", mutate: func(r *Registration) {
			r.GDPR = &GDPRDeclaration{DeleteUserURL: "/gdpr/delete", ExportUserDataURL: "https://d.example.test/e"}
		}, wantIn: "absolute"},
		{name: "gdpr relative suspend url", mutate: func(r *Registration) {
			r.GDPR = &GDPRDeclaration{DeleteUserURL: "https://d.example.test/d", ExportUserDataURL: "https://d.example.test/e", SuspendUserURL: "/s"}
		}, wantIn: "absolute"},
		{name: "uppercase consent key", mutate: func(r *Registration) {
			r.Consents = []ConsentDeclaration{{Key: "Terms", Version: "1", URL: "https://d.example.test/t"}}
		}, wantIn: "lowercase"},
		{name: "duplicate consent key", mutate: func(r *Registration) {
			r.Consents = []ConsentDeclaration{
				{Key: "terms", Version: "1", URL: "https://d.example.test/t"},
				{Key: "terms", Version: "2", URL: "https://d.example.test/t2"},
			}
		}, wantIn: "twice"},
		{name: "theme logo not a url", mutate: func(r *Registration) {
			r.Theme = &ThemeDeclaration{LogoURL: "logo.png"}
		}, wantIn: "absolute"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			reg := minimalRegistration()
			tc.mutate(&reg)
			err := reg.Validate()
			if tc.wantIn == "" {
				if err != nil {
					t.Fatalf("unexpected: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantIn) {
				t.Fatalf("err = %v, want it to mention %q", err, tc.wantIn)
			}
		})
	}
}

// ── Consumer commerce (docs/paygate-api.md) ──
//
// The fields the platform API learnt on 2026-10-23. A registrar that dropped
// them would make an unlisted promotion tier PUBLIC, without a word; one that
// sent them under the wrong name is a 400, because the schema is strict.

func wireOf(t *testing.T, reg Registration) map[string]any {
	t.Helper()
	if err := reg.Validate(); err != nil {
		t.Fatalf("unexpected refusal: %v", err)
	}
	raw, err := json.Marshal(reg)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "null") {
		t.Fatalf("the payload carries a null: %s", raw)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	return got
}

func commerceRegistration() Registration {
	yearly, monthly := 14, 0
	listed := false
	appleID := int64(1234567890)
	reg := minimalRegistration()
	reg.Billing = &BillingDeclaration{
		TierAfterRegistration: "free",
		RenewalReminder:       &RenewalReminder{YearlyDays: &yearly, MonthlyDays: &monthly},
		EntitlementWebhookURL: "https://demo.example.test/hooks/entitlement",
		Tiers: []Tier{
			{Key: "free", DisplayName: map[string]string{"en": "Free"}},
			{Key: "alles", DisplayName: map[string]string{"en": "All"}, MonthlyPrice: "5.99", AnnualPrice: "49.99", OneTimePrice: "149.99"},
			{Key: "alles-code", DisplayName: map[string]string{"en": "All (code)"}, AnnualPrice: "24.99", Listed: &listed},
		},
	}
	reg.Email = &EmailDeclaration{
		DefaultLocale: "de",
		Templates: map[string]MailTemplate{
			"subscription.started": {
				Subject: PerLanguage(map[string]string{"de": "Willkommen", "en": "Welcome"}),
				Text:    AllLanguages("All languages"),
			},
			"purchase.lifetime": {Subject: AllLanguages("Yours for good")},
		},
	}
	reg.Consents = []ConsentDeclaration{
		{Key: "terms", Version: "3", URL: "https://demo.example.test/agb", DocumentURL: "https://demo.example.test/agb-v3.pdf"},
	}
	reg.Stores = &StoresDeclaration{
		Apple: &AppleStoreDeclaration{
			BundleID: "test.demo.app", IssuerID: "issuer-uuid", KeyID: "KEY123", PrivateKey: "-----BEGIN PRIVATE KEY-----apple",
			AppAppleID: &appleID, Environment: "sandbox",
			Products: map[string]StoreProducts{"alles": {Monthly: "alles.monthly", Yearly: "alles.yearly", Once: "alles.once"}},
		},
		Google: &GoogleStoreDeclaration{
			PackageName: "test.demo.app", ServiceAccountJSON: `{"type":"service_account"}`,
			PubSubAudience: "https://demo.example.test/push", PushToken: "push-secret",
			Products: map[string]StoreProducts{"alles-code": {Yearly: "alles_code_yearly"}},
		},
	}
	return reg
}

func TestConsumerCommerceFieldsOnTheWire(t *testing.T) {
	got := wireOf(t, commerceRegistration())

	billing := got["billing"].(map[string]any)
	reminder := billing["renewalReminder"].(map[string]any)
	// 0 is "off", not "unset": it must reach the stack.
	if reminder["yearlyDays"] != float64(14) || reminder["monthlyDays"] != float64(0) {
		t.Errorf("renewalReminder = %v", reminder)
	}
	if billing["entitlementWebhookUrl"] != "https://demo.example.test/hooks/entitlement" {
		t.Errorf("entitlementWebhookUrl = %v", billing["entitlementWebhookUrl"])
	}
	tiers := billing["tiers"].([]any)
	if tiers[1].(map[string]any)["oneTimePrice"] != "149.99" {
		t.Errorf("oneTimePrice = %v", tiers[1])
	}
	if v, ok := tiers[2].(map[string]any)["listed"]; !ok || v != false {
		t.Errorf("an unlisted tier must say listed:false, got %v", tiers[2])
	}
	if _, ok := tiers[1].(map[string]any)["listed"]; ok {
		t.Error("an unset listed flag is left to the stack default")
	}

	email := got["email"].(map[string]any)
	if email["defaultLocale"] != "de" {
		t.Errorf("defaultLocale = %v", email["defaultLocale"])
	}
	started := email["templates"].(map[string]any)["subscription.started"].(map[string]any)
	subject, ok := started["subject"].(map[string]any)
	if !ok || subject["de"] != "Willkommen" || subject["en"] != "Welcome" || len(subject) != 2 {
		t.Errorf("a per-language part must be a JSON object, got %#v", started["subject"])
	}
	if started["text"] != "All languages" {
		t.Errorf("a one-text part must be a JSON string, got %#v", started["text"])
	}
	if _, ok := started["html"]; ok {
		t.Error("an unset part reached the wire")
	}

	consent := got["consents"].([]any)[0].(map[string]any)
	if consent["documentUrl"] != "https://demo.example.test/agb-v3.pdf" {
		t.Errorf("documentUrl = %v", consent["documentUrl"])
	}

	stores := got["stores"].(map[string]any)
	apple := stores["apple"].(map[string]any)
	for key, want := range map[string]any{
		"bundleId": "test.demo.app", "issuerId": "issuer-uuid", "keyId": "KEY123",
		"privateKey": "-----BEGIN PRIVATE KEY-----apple", "appAppleId": float64(1234567890), "environment": "sandbox",
	} {
		if apple[key] != want {
			t.Errorf("stores.apple.%s = %v, want %v", key, apple[key], want)
		}
	}
	product := apple["products"].(map[string]any)["alles"].(map[string]any)
	if product["monthly"] != "alles.monthly" || product["yearly"] != "alles.yearly" || product["once"] != "alles.once" {
		t.Errorf("stores.apple.products.alles = %v", product)
	}
	google := stores["google"].(map[string]any)
	for key, want := range map[string]any{
		"packageName": "test.demo.app", "serviceAccountJson": `{"type":"service_account"}`,
		"pubsubAudience": "https://demo.example.test/push", "pushToken": "push-secret",
	} {
		if google[key] != want {
			t.Errorf("stores.google.%s = %v, want %v", key, google[key], want)
		}
	}
	gp := google["products"].(map[string]any)["alles-code"].(map[string]any)
	if gp["yearly"] != "alles_code_yearly" || len(gp) != 1 {
		t.Errorf("stores.google.products.alles-code = %v", gp)
	}
}

func TestConsumerCommerceUnsetFieldsAreAbsent(t *testing.T) {
	reg := minimalRegistration()
	reg.Billing = &BillingDeclaration{Tiers: []Tier{{Key: "pro", DisplayName: map[string]string{"en": "Pro"}, MonthlyPrice: "6.00"}}}
	reg.Email = &EmailDeclaration{BrandName: "Demo"}
	reg.Consents = []ConsentDeclaration{{Key: "terms", Version: "1", URL: "https://demo.example.test/t"}}
	// A store whose secrets are omitted keeps the stored ones.
	reg.Stores = &StoresDeclaration{Apple: &AppleStoreDeclaration{BundleID: "b", IssuerID: "i", KeyID: "k"}}
	got := wireOf(t, reg)

	billing := got["billing"].(map[string]any)
	for _, key := range []string{"renewalReminder", "entitlementWebhookUrl"} {
		if _, ok := billing[key]; ok {
			t.Errorf("billing carries unset %q", key)
		}
	}
	tier := billing["tiers"].([]any)[0].(map[string]any)
	for _, key := range []string{"oneTimePrice", "listed"} {
		if _, ok := tier[key]; ok {
			t.Errorf("the tier carries unset %q", key)
		}
	}
	if _, ok := got["email"].(map[string]any)["defaultLocale"]; ok {
		t.Error("email carries an unset defaultLocale")
	}
	if _, ok := got["consents"].([]any)[0].(map[string]any)["documentUrl"]; ok {
		t.Error("the consent carries an unset documentUrl")
	}
	apple := got["stores"].(map[string]any)["apple"].(map[string]any)
	for _, key := range []string{"privateKey", "appAppleId", "environment"} {
		if _, ok := apple[key]; ok {
			t.Errorf("stores.apple carries unset %q", key)
		}
	}
	if products, ok := apple["products"].(map[string]any); !ok || len(products) != 0 {
		t.Errorf("nil products must go out as {}, got %#v", apple["products"])
	}
	if _, ok := got["stores"].(map[string]any)["google"]; ok {
		t.Error("an undeclared store reached the wire")
	}

	// And a declaration without a stores block sends none at all.
	if _, ok := wireOf(t, minimalRegistration())["stores"]; ok {
		t.Error("stores is sent although the app declares none")
	}
}

func TestConsumerCommerceValidate(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*Registration)
		wantIn string // "" means it must be accepted
	}{
		{name: "the full commerce declaration", mutate: func(*Registration) {}},
		{name: "a one-time price id is refused", mutate: func(r *Registration) {
			r.Billing.Tiers[1].OneTimePrice = "price_1Abc"
		}, wantIn: "OneTimePrice"},
		{name: "a yearly reminder past 90 days", mutate: func(r *Registration) {
			d := 120
			r.Billing.RenewalReminder.YearlyDays = &d
		}, wantIn: "RenewalReminder.YearlyDays"},
		{name: "a monthly reminder past 27 days", mutate: func(r *Registration) {
			d := 28
			r.Billing.RenewalReminder.MonthlyDays = &d
		}, wantIn: "RenewalReminder.MonthlyDays"},
		{name: "a negative reminder", mutate: func(r *Registration) {
			d := -1
			r.Billing.RenewalReminder.YearlyDays = &d
		}, wantIn: "0–90"},
		{name: "a relative entitlement webhook", mutate: func(r *Registration) {
			r.Billing.EntitlementWebhookURL = "/hooks/entitlement"
		}, wantIn: "EntitlementWebhookURL"},
		{name: "a mail language the stack does not ship", mutate: func(r *Registration) {
			r.Email.DefaultLocale = "it"
		}, wantIn: "DefaultLocale"},
		{name: "a per-language part in a language the stack does not ship", mutate: func(r *Registration) {
			r.Email.Templates["subscription.started"] = MailTemplate{Subject: PerLanguage(map[string]string{"it": "x"})}
		}, wantIn: "per-language"},
		{name: "an empty per-language part", mutate: func(r *Registration) {
			r.Email.Templates["subscription.started"] = MailTemplate{HTML: PerLanguage(map[string]string{})}
		}, wantIn: "per-language"},
		{name: "an unknown mail template", mutate: func(r *Registration) {
			r.Email.Templates["welcome"] = MailTemplate{Subject: AllLanguages("Hi")}
		}, wantIn: "not a stack mail template"},
		{name: "an empty mail template", mutate: func(r *Registration) {
			r.Email.Templates["payment.failed"] = MailTemplate{}
		}, wantIn: "at least one of"},
		{name: "a consent document over plain http", mutate: func(r *Registration) {
			r.Consents[0].DocumentURL = "http://demo.example.test/agb.pdf"
		}, wantIn: "https"},
		{name: "an apple store with no bundle id", mutate: func(r *Registration) {
			r.Stores.Apple.BundleID = " "
		}, wantIn: "Stores.Apple.BundleID"},
		{name: "an apple store with no issuer id", mutate: func(r *Registration) {
			r.Stores.Apple.IssuerID = ""
		}, wantIn: "Stores.Apple.IssuerID"},
		{name: "an apple store with no key id", mutate: func(r *Registration) {
			r.Stores.Apple.KeyID = ""
		}, wantIn: "Stores.Apple.KeyID"},
		{name: "an apple environment that is neither", mutate: func(r *Registration) {
			r.Stores.Apple.Environment = "staging"
		}, wantIn: "production or sandbox"},
		{name: "a google store with no package name", mutate: func(r *Registration) {
			r.Stores.Google.PackageName = ""
		}, wantIn: "Stores.Google.PackageName"},
		{name: "a store product with no product id", mutate: func(r *Registration) {
			r.Stores.Google.Products["alles"] = StoreProducts{}
		}, wantIn: "at least one of Monthly, Yearly, Once"},
		{name: "a store product for a tier that is not declared", mutate: func(r *Registration) {
			r.Stores.Apple.Products["gold"] = StoreProducts{Yearly: "gold.yearly"}
		}, wantIn: "not one of the declared tiers"},
		{name: "store products are not checked against tiers the declaration does not carry", mutate: func(r *Registration) {
			r.Billing = nil
			r.Stores.Apple.Products["gold"] = StoreProducts{Yearly: "gold.yearly"}
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			reg := commerceRegistration()
			tc.mutate(&reg)
			err := reg.Validate()
			if tc.wantIn == "" {
				if err != nil {
					t.Fatalf("unexpected refusal: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("expected a refusal")
			}
			if CodeOf(err) != CodeInvalidConfig {
				t.Fatalf("code = %q, want %q", CodeOf(err), CodeInvalidConfig)
			}
			if !strings.Contains(err.Error(), tc.wantIn) {
				t.Fatalf("error %q does not mention %q", err, tc.wantIn)
			}
		})
	}
}

// Order S24: the app's own checkout wording reaches the stack in its wire
// shape, and what the stack would refuse is refused here first.
func TestLegalDeclaration(t *testing.T) {
	legal := &LegalDeclaration{
		CheckoutWaiver: &LegalByKind{
			Subscription: PerLanguage(map[string]string{"de": "Ihr Widerrufsrecht bleibt bestehen."}),
			Payment:      AllLanguages("https://demo.example.test/legal/waiver-{lang}.txt"),
		},
		TermsLine: PerLanguage(map[string]string{"de": "Ich habe die [AGB]({url}) gelesen."}),
		ModelForm: PerLanguage(map[string]string{"en": "To {legalName}"}),
	}
	r := Registration{AppID: "demo", DisplayName: "Demo", Auth: AuthDeclaration{RedirectURIs: []string{"https://demo.example.test/cb"}}, Legal: legal}
	if err := r.Validate(); err != nil {
		t.Fatalf("Validate: %v", err)
	}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Legal map[string]any `json:"legal"`
	}
	if err := json.Unmarshal(b, &wire); err != nil {
		t.Fatal(err)
	}
	waiver := wire.Legal["checkoutWaiver"].(map[string]any)
	if waiver["payment"] != "https://demo.example.test/legal/waiver-{lang}.txt" {
		t.Errorf("payment waiver = %v", waiver["payment"])
	}
	if waiver["subscription"].(map[string]any)["de"] != "Ihr Widerrufsrecht bleibt bestehen." {
		t.Errorf("subscription waiver = %v", waiver["subscription"])
	}
	if _, ok := wire.Legal["withdrawalInstructions"]; ok {
		t.Error("an unset block reached the wire")
	}

	for name, bad := range map[string]*LegalDeclaration{
		"a terms line without its link": {TermsLine: PerLanguage(map[string]string{"de": "Ohne Link."})},
		"a waiver Stripe would refuse":  {CheckoutWaiver: &LegalByKind{Subscription: PerLanguage(map[string]string{"de": strings.Repeat("x", 1201)})}},
		"a plain-http page":             {CheckoutWaiver: &LegalByKind{Payment: AllLanguages("http://demo.example.test/w.txt")}},
		"a language the stack lacks":    {ModelForm: PerLanguage(map[string]string{"it": "Modulo"})},
		"no language at all":            {ModelForm: PerLanguage(map[string]string{})},
	} {
		r.Legal = bad
		if err := r.Validate(); err == nil || !strings.Contains(err.Error(), "Legal.") {
			t.Errorf("%s: err = %v, want a refusal naming the Legal field", name, err)
		}
	}
}

func TestStoreSecretsNeverReachAMessage(t *testing.T) {
	reg := commerceRegistration()
	for _, printed := range []string{
		fmt.Sprint(*reg.Stores.Apple), fmt.Sprintf("%+v", *reg.Stores.Google), fmt.Sprintf("%v", reg),
	} {
		for _, secret := range []string{"BEGIN PRIVATE KEY", "service_account", "push-secret"} {
			if strings.Contains(printed, secret) {
				t.Errorf("%q leaks a secret: %s", secret, printed)
			}
		}
	}
	// A refusal names the field, never the credential beside it.
	reg.Stores.Apple.KeyID = ""
	if err := reg.Validate(); err == nil || strings.Contains(err.Error(), "BEGIN PRIVATE KEY") {
		t.Fatalf("err = %v", err)
	}
}

func TestTemplatePartReadsBackBothShapes(t *testing.T) {
	var tpl MailTemplate
	if err := json.Unmarshal([]byte(`{"subject":{"de":"Hallo"},"text":"Hi"}`), &tpl); err != nil {
		t.Fatal(err)
	}
	if tpl.Subject.ByLanguage["de"] != "Hallo" || tpl.Text.All != "Hi" || !tpl.HTML.IsZero() {
		t.Fatalf("read back %+v", tpl)
	}
}

// stackMailTemplateKeys reads the stack's own list from the repository. A key
// the SDK lacks is an override the platform API would take and the SDK refuses
// before sending it.
func stackMailTemplateKeys(t *testing.T) []string {
	t.Helper()
	source, err := os.ReadFile(filepath.Join("..", "..", "packages", "shared", "src", "mail-templates.ts"))
	if err != nil {
		t.Fatalf("read the stack's mail templates: %v", err)
	}
	list := regexp.MustCompile(`MAIL_TEMPLATE_KEYS = \[([\s\S]*?)\] as const`).FindSubmatch(source)
	if list == nil {
		t.Fatal("MAIL_TEMPLATE_KEYS not found in packages/shared/src/mail-templates.ts")
	}
	comment := regexp.MustCompile(`//.*`)
	var keys []string
	for _, line := range strings.Split(string(list[1]), "\n") {
		for _, m := range regexp.MustCompile(`'([^']+)'`).FindAllStringSubmatch(comment.ReplaceAllString(line, ""), -1) {
			keys = append(keys, m[1])
		}
	}
	return keys
}

func TestTheMailTemplateKeysAreTheOnesTheStackShips(t *testing.T) {
	if want := stackMailTemplateKeys(t); !slices.Equal(MailTemplateKeys, want) {
		t.Errorf("MailTemplateKeys = %v\nthe stack ships %v", MailTemplateKeys, want)
	}
	if !slices.Equal(MailLocales, []string{"en", "de", "fr", "es"}) {
		t.Errorf("MailLocales = %v", MailLocales)
	}
}
