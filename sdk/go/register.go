package stack

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Self-registration against the IT-Trail SaaS Stack.
//
// The point is that deploying the app is enough: it announces itself to the
// stack on every start, and auth, billing, MCP, licensing and mail are
// configured from what it declares. Nobody opens the stack's admin portal to
// wire up a new instance.
//
// Two rules shape what may be in the declaration, and both are enforced by
// this file's TYPES rather than by a comment.
//
// **An app declares only what it alone knows**: its identity, the OIDC
// redirect URIs it will actually use, its tier catalogue, its MCP resource and
// scopes, its licence entitlements and its own mail wording. Identity
// providers, password policy, MFA and realm registration are realm-wide
// settings shared with every other app on the stack — an app that declared
// them would overwrite an operator's choice on every restart, and every other
// app's with it. The stack's own API accepts those fields; this SDK gives you
// nowhere to put them, which is the point.
//
// **It declares a catalogue with AMOUNTS, never a provider price id.** The
// stack creates the product in whatever processor it uses. A tier with no
// amount creates none, which is how a free tier and a not-yet-priced plan
// declare themselves. A hand-made `price_...` cannot be typed into these
// fields without Validate refusing it, because a deploy must not be able to
// change what a customer is charged by naming someone else's price object.

// Registration is the declaration an app makes about itself.
//
// The fields the stack owns are absent by design, not by omission.
type Registration struct {
	// AppID is lowercase alphanumeric with hyphens, 2–50 characters, not
	// starting or ending with a hyphen. It becomes the realm client
	// "<AppID>-app", the `app_access_<AppID>` marker and the plan page's path.
	// It is a permanent identifier: renaming it makes a different app.
	AppID string `json:"app_id"`
	// DisplayName is what a user sees on the consent screen, the plan page and
	// the account console's "Back to <app>" link.
	DisplayName string `json:"display_name"`
	// Domain is the app's own public domain, if it has one.
	Domain string `json:"domain,omitempty"`

	Auth AuthDeclaration `json:"auth"`

	Billing   *BillingDeclaration   `json:"billing,omitempty"`
	MCP       *MCPDeclaration       `json:"mcp,omitempty"`
	Licensing *LicensingDeclaration `json:"licensing,omitempty"`
	Email     *EmailDeclaration     `json:"email,omitempty"`
	Theme     *ThemeDeclaration     `json:"theme,omitempty"`
	GDPR      *GDPRDeclaration      `json:"gdpr,omitempty"`
	// Stores connects the App Store and Google Play. nil sends nothing, which
	// keeps what is stored.
	Stores *StoresDeclaration `json:"stores,omitempty"`
	// Consents are the app's own documents, in the order they are presented
	// after the platform's. nil keeps what is stored; an EMPTY (non-nil) slice
	// reaches the stack and means the app asks for nothing of its own.
	Consents []ConsentDeclaration `json:"consents,omitempty"`
	// Legal is the app's own legal wording at the checkout (order S24). Each
	// text wins over the operator's file and the stack's built-in wording.
	// nil sends nothing, which keeps what is stored.
	Legal *LegalDeclaration `json:"legal,omitempty"`
}

// LegalLanguages are the languages the stack's legal texts come in.
var LegalLanguages = []string{"en", "de", "fr", "es"}

// LegalText is one legal text: PerLanguage(texts) with any of LegalLanguages
// (a text that is itself an https URL is fetched by the stack), or
// AllLanguages(url) — ONE https URL for every language, "{lang}" standing for
// the language. A fetched page is plain text or Markdown.
type LegalText = TemplatePart

// LegalByKind is a legal text per kind of purchase.
type LegalByKind struct {
	Subscription LegalText `json:"subscription,omitzero"`
	Payment      LegalText `json:"payment,omitzero"`
}

// LegalDeclaration is the `legal` block (order S24).
type LegalDeclaration struct {
	// CheckoutWaiver is shown above the Pay button and on the order page. At
	// most 1200 characters each (Stripe).
	CheckoutWaiver *LegalByKind `json:"checkoutWaiver,omitempty"`
	// TermsLine is shown beside the terms checkbox; "{url}" is the link to the
	// terms. At most 1200 characters.
	TermsLine LegalText `json:"termsLine,omitzero"`
	// WithdrawalInstructions are the contract confirmation's, per kind.
	WithdrawalInstructions *LegalByKind `json:"withdrawalInstructions,omitempty"`
	// ModelForm is the contract confirmation's model withdrawal form.
	ModelForm LegalText `json:"modelForm,omitzero"`
}

var legalURLPattern = regexp.MustCompile(`^https://\S+$`)

func validateLegalText(what string, p LegalText, max int, needsURL bool) error {
	if p.IsZero() {
		return nil
	}
	if p.ByLanguage == nil {
		if !legalURLPattern.MatchString(p.All) {
			return newError(CodeInvalidConfig, "%s is a single https URL ({lang} = the language), or texts per language", what)
		}
		return nil
	}
	if len(p.ByLanguage) == 0 {
		return newError(CodeInvalidConfig, "%s names at least one of [%s]", what, strings.Join(LegalLanguages, ", "))
	}
	for lang, text := range p.ByLanguage {
		if !slices.Contains(LegalLanguages, lang) {
			return newError(CodeInvalidConfig, "%s: %q is not one of [%s]", what, lang, strings.Join(LegalLanguages, ", "))
		}
		if strings.TrimSpace(text) == "" {
			return newError(CodeInvalidConfig, "%s.%s is empty", what, lang)
		}
		if legalURLPattern.MatchString(text) {
			continue
		}
		if n := utf8.RuneCountInString(text); n > max {
			return newError(CodeInvalidConfig, "%s.%s is %d characters; the stack accepts %d", what, lang, n, max)
		}
		if needsURL && !strings.Contains(text, "{url}") {
			return newError(CodeInvalidConfig, "%s.%s must contain {url}, where the link to the terms goes", what, lang)
		}
	}
	return nil
}

type legalCheck struct {
	what     string
	part     LegalText
	max      int
	needsURL bool
}

func (l *LegalDeclaration) validate() error {
	checks := []legalCheck{
		{"Legal.TermsLine", l.TermsLine, 1200, true},
		{"Legal.ModelForm", l.ModelForm, 20000, false},
	}
	if w := l.CheckoutWaiver; w != nil {
		checks = append(checks,
			legalCheck{"Legal.CheckoutWaiver.Subscription", w.Subscription, 1200, false},
			legalCheck{"Legal.CheckoutWaiver.Payment", w.Payment, 1200, false})
	}
	if w := l.WithdrawalInstructions; w != nil {
		checks = append(checks,
			legalCheck{"Legal.WithdrawalInstructions.Subscription", w.Subscription, 20000, false},
			legalCheck{"Legal.WithdrawalInstructions.Payment", w.Payment, 20000, false})
	}
	for _, c := range checks {
		if err := validateLegalText(c.what, c.part, c.max, c.needsURL); err != nil {
			return err
		}
	}
	return nil
}

// MarshalJSON keeps the three states of Consents apart on the wire: nil is
// omitted, an empty slice is sent as [] — which encoding/json's omitempty
// alone cannot do.
func (r Registration) MarshalJSON() ([]byte, error) {
	type plain Registration
	out := struct {
		plain
		Consents *[]ConsentDeclaration `json:"consents,omitempty"`
	}{plain: plain(r)}
	if r.Consents != nil {
		c := r.Consents
		out.Consents = &c
	}
	return json.Marshal(out)
}

// ConsentDeclaration is one document this app's users accept on the stack's
// consent gate, in the sign-in path. Key is the document's identity within
// the app ("terms", "dpa", "marketing"); Version is opaque and RAISING IT
// ASKS EVERY USER AGAIN. Required defaults to true at the stack; a false one
// is shown and recorded either way, which is what a marketing consent needs.
type ConsentDeclaration struct {
	Key     string `json:"key"`
	Version string `json:"version"`
	URL     string `json:"url"`
	// Title is per-locale, e.g. {"en": "Terms of Service"}. Falls back to the
	// app's name.
	Title    map[string]string `json:"title,omitempty"`
	Required *bool             `json:"required,omitempty"`
	// DocumentURL is the document itself (https: PDF, text, Markdown or HTML).
	// The stack fetches it once per version and attaches it to the purchase
	// confirmation as a PDF — the terms on a durable medium; anything but a
	// PDF it sets as one itself. Not part of the version's identity.
	DocumentURL string `json:"documentUrl,omitempty"`
}

// AuthDeclaration is the app's half of its OIDC client, and only its half.
//
// There is deliberately no field here for identity providers, password policy,
// MFA or realm registration: those are the realm's, shared with every other
// app, and an app that set them on every boot would fight the operator and
// every sibling app for them.
type AuthDeclaration struct {
	// RedirectURIs are the callbacks this app will actually use. Build them
	// the same way the app builds the URL it redirects to, from the same
	// configuration, so a declared URI and a used URI cannot disagree.
	//
	// Registered redirect URIs are written once at onboarding and a later
	// domain change does not revisit them anywhere but here — moving the app's
	// URL without re-declaring leaves every sign-in dying on Keycloak's
	// "Invalid parameter: redirect_uri".
	RedirectURIs []string `json:"redirectUris"`
	// WebOrigins are the browser origins allowed to call the realm with CORS.
	WebOrigins []string `json:"webOrigins,omitempty"`
	// PostLogoutRedirectURIs are where an RP-initiated logout may send the
	// browser back (post_logout_redirect_uri). Unset, the client accepts any
	// of RedirectURIs there (Keycloak's "+"); every registration converges it.
	PostLogoutRedirectURIs []string `json:"postLogoutRedirectUris,omitempty"`
	// InitiateLoginURI is where this app starts a sign-in of its own accord
	// — OpenID Connect Core § 4's initiate_login_uri, a plain GET into the
	// app's usual sign-in. The stack's consent gate sends the browser here
	// when a login comes back to a flow that expired under the login form,
	// so the sign-in starts again and completes from the session that login
	// created. Unset, that person gets the gate's error page instead.
	InitiateLoginURI string `json:"initiateLoginUri,omitempty"`
}

// BillingDeclaration is the app's plan catalogue.
type BillingDeclaration struct {
	// Provider names the payment processor, when the app has an opinion. Left
	// empty the stack uses whatever it is configured with, which is the normal
	// case.
	Provider string `json:"provider,omitempty"`
	// TierAfterRegistration is the tier a brand-new user lands on.
	TierAfterRegistration string `json:"tierAfterRegistration,omitempty"`
	// RenewalReminder is how many days before a renewal the stack mails the
	// reminder consumer law asks for. nil: 14 for yearly subscriptions, none
	// for monthly ones.
	RenewalReminder *RenewalReminder `json:"renewalReminder,omitempty"`
	// EntitlementWebhookURL is where the stack tells this app that a user's
	// entitlement changed, signed with GDPR.WebhookSecret like the GDPR
	// webhooks.
	EntitlementWebhookURL string `json:"entitlementWebhookUrl,omitempty"`
	// Tiers is the catalogue, in the order the pricing table should show it.
	Tiers []Tier `json:"tiers,omitempty"`
	// CreditTypes are the app's own units of consumption, if it sells any.
	CreditTypes []CreditType `json:"creditTypes,omitempty"`
	// CreditPacks are one-off top-ups of those units.
	CreditPacks []CreditPack `json:"creditPacks,omitempty"`
}

// RenewalReminder is the days before a renewal the reminder goes out, per
// billing cycle. A nil field keeps the stack default; 0 switches it off.
type RenewalReminder struct {
	// YearlyDays is 0–90.
	YearlyDays *int `json:"yearlyDays,omitempty"`
	// MonthlyDays is 0–27.
	MonthlyDays *int `json:"monthlyDays,omitempty"`
}

// Tier is one plan in the catalogue.
type Tier struct {
	Key string `json:"key"`
	// DisplayName is per-locale, e.g. {"en": "Pro", "de": "Pro"}.
	DisplayName map[string]string `json:"displayName"`
	// BillingName overrides the product name at the payment processor.
	BillingName string `json:"billingName,omitempty"`
	// Features are the human lines a pricing page or consent screen shows,
	// per locale.
	Features []map[string]string `json:"features,omitempty"`

	// MonthlyPrice and AnnualPrice are the AMOUNT, as a decimal string —
	// "6.00", not "price_1Abc". A tier with no amount creates no product,
	// which is how free and not-yet-priced tiers declare themselves.
	MonthlyPrice string `json:"monthlyPrice,omitempty"`
	AnnualPrice  string `json:"annualPrice,omitempty"`
	// OneTimePrice is a price paid ONCE that unlocks the tier for good, sold
	// through the app-key checkout with interval "once" and on the plan page.
	// The same amount rule as MonthlyPrice.
	OneTimePrice string `json:"oneTimePrice,omitempty"`
	// Currency is a three-letter code. Defaults to EUR at the stack.
	Currency string `json:"currency,omitempty"`

	// Featured is which plan the pricing table leads with. Declared, because
	// only the app knows which of its plans it wants to sell.
	Featured bool `json:"featured,omitempty"`
	// Listed set to false keeps the tier off the public price list and the
	// widgets; it is sold through the app-key checkout only (a promotion handed
	// out with the app's own codes). nil: listed.
	Listed *bool `json:"listed,omitempty"`

	Credits []TierCredit `json:"credits,omitempty"`
}

// TierCredit is how many of a credit type a tier includes.
type TierCredit struct {
	ID                string `json:"id"`
	AddOnSubscription *int   `json:"addOnSubscription,omitempty"`
	MonthlyReload     *int   `json:"monthlyReload,omitempty"`
	MonthlyCap        *int   `json:"monthlyCap,omitempty"`
	AnnualReload      *int   `json:"annualReload,omitempty"`
	AnnualCap         *int   `json:"annualCap,omitempty"`
}

// CreditType is one unit of consumption this app sells.
type CreditType struct {
	ID          string            `json:"id"`
	DisplayName map[string]string `json:"displayName"`
}

// CreditPack is a one-off purchase of credits.
type CreditPack struct {
	Key         string            `json:"key"`
	DisplayName map[string]string `json:"displayName"`
	BillingName string            `json:"billingName,omitempty"`
	Credits     []PackCredit      `json:"credits"`
	// Price is an amount, with the same rule as Tier.MonthlyPrice.
	Price    string `json:"price"`
	Currency string `json:"currency,omitempty"`
}

// PackCredit is how many of a credit type a pack carries.
type PackCredit struct {
	ID     string `json:"id"`
	Amount int    `json:"amount"`
}

// MCPDeclaration makes this app a Model Context Protocol server on the stack.
type MCPDeclaration struct {
	// ResourceURL must be the same string the app's own MCP resource server
	// validates the audience against.
	ResourceURL string          `json:"resourceUrl"`
	Scopes      []MCPScope      `json:"scopes"`
	DCR         *DCRDeclaration `json:"dcr,omitempty"`
}

// MCPScope is one scope an MCP client may ask for.
type MCPScope struct {
	Name        string            `json:"name"`
	DisplayName map[string]string `json:"displayName,omitempty"`
}

// DCRDeclaration configures dynamic client registration for MCP clients.
type DCRDeclaration struct {
	Enabled         bool `json:"enabled"`
	MaxClients      int  `json:"maxClients,omitempty"`
	ConsentRequired bool `json:"consentRequired"`
	// TrustedHosts are hostnames your MCP clients' redirect URIs may name,
	// beyond loopback and the MCP client vendors the stack already trusts.
	TrustedHosts []string `json:"trustedHosts,omitempty"`
}

// LicensingDeclaration is what a licence for this app is worth and how long it
// stays usable after it lapses.
//
// Plans maps a tier key to the entitlements its licence carries. A tier that
// is not listed carries none — which means UNLIMITED, not zero. Never invent a
// number nobody configured.
type LicensingDeclaration struct {
	GraceMonths *int                      `json:"graceMonths,omitempty"`
	Plans       map[string]map[string]int `json:"plans,omitempty"`
}

// EmailDeclaration is what this app's transactional mail says and who it says
// it is from.
//
// Every key is optional and every one that is absent falls back to the stack
// defaults, so an app that only wants to reword one mail overrides one key and
// inherits the rest.
type EmailDeclaration struct {
	FromName     string `json:"fromName,omitempty"`
	ReplyTo      string `json:"replyTo,omitempty"`
	BrandName    string `json:"brandName,omitempty"`
	SupportEmail string `json:"supportEmail,omitempty"`
	// DefaultLocale is the app's own language for mail, one of MailLocales:
	// used when neither the customer's checkout nor their account names one.
	DefaultLocale string           `json:"defaultLocale,omitempty"`
	SMTP          *SMTPDeclaration `json:"smtp,omitempty"`
	// Templates is keyed by one of MailTemplateKeys.
	Templates map[string]MailTemplate `json:"templates,omitempty"`
}

// MailLocales are the languages the stack's mail ships in.
var MailLocales = []string{"en", "de", "fr", "es"}

// MailTemplateKeys are the mails the stack ships
// (packages/shared/src/mail-templates.ts). Overriding one inherits the
// defaults for the rest.
var MailTemplateKeys = []string{
	"subscription.started",
	"subscription.renewed",
	"subscription.upgraded",
	"subscription.downgraded",
	"subscription.cancel_scheduled",
	"subscription.ended",
	"payment.failed",
	"trial.ending",
	"credits.purchased",
	"license.issued",
	"license.renewed",
	"license.expiring",
	"license.grace_ending",
	"license.bound_elsewhere",
	"license.released",
	"subscription.renewal_upcoming",
	"subscription.cancellation_received",
	"purchase.lifetime",
	"subscription.changed",
}

// SMTPDeclaration is the app's OWN mail server.
//
// Without it the app keeps using the stack's transport and from-address. With
// it, the app sends its own transactional mail through its own relay — the
// only way mail claiming to be from the app's domain passes SPF and DKIM,
// since the platform's relay is not authorised for it. From is therefore the
// envelope and header From ADDRESS, not a display name.
//
// Password is a live credential to a third-party server. The stack seals it
// before storing, never returns it and never logs it. Omit it when
// re-declaring to keep the one already stored — which is what an app should do
// on a boot that has no secret to hand.
type SMTPDeclaration struct {
	Host     string `json:"host"`
	Port     int    `json:"port,omitempty"`
	Secure   bool   `json:"secure,omitempty"`
	User     string `json:"user,omitempty"`
	Password string `json:"password,omitempty"`
	From     string `json:"from"`
	FromName string `json:"fromName,omitempty"`
}

// MailTemplate overrides one transactional mail. A template may supply only
// the subject, only one part, or all three; the parts it does not supply come
// from the defaults, because a mail with an HTML part and no text alternative
// is worse than one with neither customised.
type MailTemplate struct {
	Subject TemplatePart `json:"subject,omitzero"`
	HTML    TemplatePart `json:"html,omitzero"`
	Text    TemplatePart `json:"text,omitzero"`
}

// TemplatePart is one part of a mail template: one text for every language,
// or one per language. On the wire it is a JSON string or a JSON object of
// language to text, nothing else. Build it with AllLanguages or PerLanguage.
type TemplatePart struct {
	// All is the text for every language.
	All string
	// ByLanguage is the text per language, keyed by MailLocales. A language
	// left out gets the stack's own wording in that language, never the app's
	// text in another. When non-nil it wins over All.
	ByLanguage map[string]string
}

// AllLanguages is a template part with one text for every language.
func AllLanguages(text string) TemplatePart { return TemplatePart{All: text} }

// PerLanguage is a template part with a text per language ("en", "de", "fr",
// "es").
func PerLanguage(texts map[string]string) TemplatePart { return TemplatePart{ByLanguage: texts} }

// IsZero reports an unset part, which `omitzero` leaves off the wire.
func (p TemplatePart) IsZero() bool { return p.All == "" && p.ByLanguage == nil }

// MarshalJSON writes the part as a string, or as a language map when one is set.
func (p TemplatePart) MarshalJSON() ([]byte, error) {
	if p.ByLanguage != nil {
		return json.Marshal(p.ByLanguage)
	}
	return json.Marshal(p.All)
}

// UnmarshalJSON reads either wire shape back.
func (p *TemplatePart) UnmarshalJSON(b []byte) error {
	var text string
	if err := json.Unmarshal(b, &text); err == nil {
		*p = TemplatePart{All: text}
		return nil
	}
	var byLanguage map[string]string
	if err := json.Unmarshal(b, &byLanguage); err != nil {
		return err
	}
	*p = TemplatePart{ByLanguage: byLanguage}
	return nil
}

// ThemeDeclaration brands the login and account pages for this app.
type ThemeDeclaration struct {
	PrimaryColor    string `json:"primaryColor,omitempty"`
	SecondaryColor  string `json:"secondaryColor,omitempty"`
	BackgroundColor string `json:"backgroundColor,omitempty"`
	LogoURL         string `json:"logoUrl,omitempty"`
	FaviconURL      string `json:"faviconUrl,omitempty"`
	DisplayName     string `json:"displayName,omitempty"`
	SupportEmail    string `json:"supportEmail,omitempty"`
	CustomCSS       string `json:"customCss,omitempty"`
}

// GDPRDeclaration is where the stack calls this app to delete or export a
// user's data (docs/gdpr.md).
type GDPRDeclaration struct {
	DeleteUserURL     string `json:"deleteUserUrl"`
	ExportUserDataURL string `json:"exportUserDataUrl"`
	// SuspendUserURL is where the stack tells the app that the operator has
	// suspended or reinstated a user. Set it if the app keeps sessions, tokens
	// or public content of its own: the stack ends only the realm's sessions.
	// The block is stored as declared, so an address that is left out is gone.
	SuspendUserURL string `json:"suspendUserUrl,omitempty"`
	// WebhookSecret signs every call and is at least 32 characters when set.
	// Leave it EMPTY when re-declaring to keep the one already stored: the
	// stack never returns it, and a converging boot has no business restating
	// a secret.
	WebhookSecret string `json:"webhookSecret,omitempty"`
}

// StoresDeclaration connects the app to the App Store and Google Play. Each
// store is optional; a nil one keeps whatever is stored.
type StoresDeclaration struct {
	Apple  *AppleStoreDeclaration  `json:"apple,omitempty"`
	Google *GoogleStoreDeclaration `json:"google,omitempty"`
}

// StoreProducts are a tier's product ids in one store, per way of paying.
// At least one is required.
type StoreProducts struct {
	Monthly string `json:"monthly,omitempty"`
	Yearly  string `json:"yearly,omitempty"`
	Once    string `json:"once,omitempty"`
}

// AppleStoreDeclaration is the App Store Server API connection.
//
// PrivateKey is the .p8 signing key, a live credential. The stack seals it
// before storing and never returns it; this SDK never logs it (String
// redacts it). Leave it EMPTY when re-declaring to keep the one already
// stored.
type AppleStoreDeclaration struct {
	BundleID   string `json:"bundleId"`
	IssuerID   string `json:"issuerId"`
	KeyID      string `json:"keyId"`
	PrivateKey string `json:"privateKey,omitempty"`
	AppAppleID *int64 `json:"appAppleId,omitempty"`
	// Environment is "production" or "sandbox", and purchases of the other
	// one are refused. Empty accepts both; a sandbox purchase (TestFlight,
	// Apple's reviewers) then unlocks its tier for 24 hours.
	Environment string `json:"environment,omitempty"`
	// Products maps a tier key to that tier's App Store product ids.
	Products map[string]StoreProducts `json:"products"`
}

// MarshalJSON sends nil Products as {}, never null.
func (a AppleStoreDeclaration) MarshalJSON() ([]byte, error) {
	type plain AppleStoreDeclaration
	p := plain(a)
	if p.Products == nil {
		p.Products = map[string]StoreProducts{}
	}
	return json.Marshal(p)
}

// String redacts the private key, so the declaration can be printed or
// logged.
func (a AppleStoreDeclaration) String() string {
	return fmt.Sprintf("{BundleID:%s IssuerID:%s KeyID:%s PrivateKey:%s Environment:%s Products:%d}",
		a.BundleID, a.IssuerID, a.KeyID, redacted(a.PrivateKey), a.Environment, len(a.Products))
}

// GoogleStoreDeclaration is the Google Play Developer API connection.
//
// ServiceAccountJSON and PushToken are live credentials. The stack seals
// them before storing and never returns them; this SDK never logs them
// (String redacts them). Leave them EMPTY when re-declaring to keep the ones
// already stored.
type GoogleStoreDeclaration struct {
	PackageName        string `json:"packageName"`
	ServiceAccountJSON string `json:"serviceAccountJson,omitempty"`
	// PubSubAudience is the audience of the OIDC token a Pub/Sub push carries.
	PubSubAudience string `json:"pubsubAudience,omitempty"`
	PushToken      string `json:"pushToken,omitempty"`
	// Products maps a tier key to that tier's Google Play product ids.
	Products map[string]StoreProducts `json:"products"`
}

// MarshalJSON sends nil Products as {}, never null.
func (g GoogleStoreDeclaration) MarshalJSON() ([]byte, error) {
	type plain GoogleStoreDeclaration
	p := plain(g)
	if p.Products == nil {
		p.Products = map[string]StoreProducts{}
	}
	return json.Marshal(p)
}

// String redacts the service account and the push token, so the declaration
// can be printed or logged.
func (g GoogleStoreDeclaration) String() string {
	return fmt.Sprintf("{PackageName:%s ServiceAccountJSON:%s PubSubAudience:%s PushToken:%s Products:%d}",
		g.PackageName, redacted(g.ServiceAccountJSON), g.PubSubAudience, redacted(g.PushToken), len(g.Products))
}

func redacted(secret string) string {
	if secret == "" {
		return "(unset)"
	}
	return "(redacted)"
}

var (
	appIDPattern      = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*[a-z0-9]$`)
	consentKeyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	// An amount is a decimal number. Anything else — most of all a provider's
	// own `price_...` / `plan_...` / `prod_...` identifier — is refused.
	amountPattern = regexp.MustCompile(`^[0-9]+(\.[0-9]{1,4})?$`)
)

// Validate checks a declaration before it is sent, so a boot-time typo is a
// message in this app's log rather than a 400 nobody reads.
func (r Registration) Validate() error {
	if len(r.AppID) < 2 || len(r.AppID) > 50 || !appIDPattern.MatchString(r.AppID) {
		return newError(CodeInvalidConfig,
			"AppID %q must be 2–50 characters of lowercase letters, digits and hyphens, not starting or ending with a hyphen", r.AppID)
	}
	if strings.TrimSpace(r.DisplayName) == "" {
		return newError(CodeInvalidConfig, "DisplayName is required")
	}
	if len(r.Auth.RedirectURIs) == 0 {
		return newError(CodeInvalidConfig, "Auth.RedirectURIs must name at least one callback")
	}
	for _, u := range r.Auth.RedirectURIs {
		if !isHTTPURL(u) {
			return newError(CodeInvalidConfig, "Auth.RedirectURIs contains %q, which is not an absolute http(s) URL", u)
		}
	}
	for _, u := range r.Auth.PostLogoutRedirectURIs {
		if !isHTTPURL(u) {
			return newError(CodeInvalidConfig, "Auth.PostLogoutRedirectURIs contains %q, which is not an absolute http(s) URL", u)
		}
	}
	if u := r.Auth.InitiateLoginURI; u != "" && !isHTTPURL(u) {
		return newError(CodeInvalidConfig, "Auth.InitiateLoginURI %q is not an absolute http(s) URL", u)
	}
	if r.Billing != nil {
		seen := map[string]bool{}
		for _, t := range r.Billing.Tiers {
			if strings.TrimSpace(t.Key) == "" {
				return newError(CodeInvalidConfig, "a tier has no Key")
			}
			if seen[t.Key] {
				return newError(CodeInvalidConfig, "tier %q is declared twice", t.Key)
			}
			seen[t.Key] = true
			if len(t.DisplayName) == 0 {
				return newError(CodeInvalidConfig, "tier %q has no DisplayName", t.Key)
			}
			for field, v := range map[string]string{"MonthlyPrice": t.MonthlyPrice, "AnnualPrice": t.AnnualPrice, "OneTimePrice": t.OneTimePrice} {
				if v == "" {
					continue
				}
				if !amountPattern.MatchString(v) {
					return newError(CodeInvalidConfig,
						"tier %q %s is %q; declare an AMOUNT like \"6.00\". A catalogue is declared, never a hand-made provider price id — a deploy must not be able to change what a customer is charged",
						t.Key, field, v)
				}
			}
			if t.Currency != "" && len(t.Currency) != 3 {
				return newError(CodeInvalidConfig, "tier %q Currency %q is not a three-letter code", t.Key, t.Currency)
			}
		}
		if r.Billing.TierAfterRegistration != "" && len(r.Billing.Tiers) > 0 && !seen[r.Billing.TierAfterRegistration] {
			return newError(CodeInvalidConfig,
				"TierAfterRegistration is %q, which is not one of the declared tiers", r.Billing.TierAfterRegistration)
		}
		for _, p := range r.Billing.CreditPacks {
			if !amountPattern.MatchString(p.Price) {
				return newError(CodeInvalidConfig,
					"credit pack %q Price is %q; declare an amount, not a provider price id", p.Key, p.Price)
			}
		}
		if u := r.Billing.EntitlementWebhookURL; u != "" && !isHTTPURL(u) {
			return newError(CodeInvalidConfig, "Billing.EntitlementWebhookURL %q is not an absolute http(s) URL", u)
		}
		if rr := r.Billing.RenewalReminder; rr != nil {
			if d := rr.YearlyDays; d != nil && (*d < 0 || *d > 90) {
				return newError(CodeInvalidConfig, "Billing.RenewalReminder.YearlyDays is %d; the stack accepts 0–90", *d)
			}
			if d := rr.MonthlyDays; d != nil && (*d < 0 || *d > 27) {
				return newError(CodeInvalidConfig, "Billing.RenewalReminder.MonthlyDays is %d; the stack accepts 0–27", *d)
			}
		}
	}
	if r.Email != nil {
		if err := r.Email.validate(); err != nil {
			return err
		}
	}
	if r.Stores != nil {
		if err := r.Stores.validate(r.Billing); err != nil {
			return err
		}
	}
	if r.Legal != nil {
		if err := r.Legal.validate(); err != nil {
			return err
		}
	}
	if r.MCP != nil {
		if !strings.HasPrefix(r.MCP.ResourceURL, "http://") && !strings.HasPrefix(r.MCP.ResourceURL, "https://") {
			return newError(CodeInvalidConfig, "MCP.ResourceURL %q is not an absolute http(s) URL", r.MCP.ResourceURL)
		}
		if len(r.MCP.Scopes) == 0 {
			return newError(CodeInvalidConfig, "MCP.Scopes must name at least one scope")
		}
		for _, s := range r.MCP.Scopes {
			if strings.TrimSpace(s.Name) == "" {
				return newError(CodeInvalidConfig, "an MCP scope has no Name")
			}
		}
	}
	if r.GDPR != nil {
		urls := map[string]string{"DeleteUserURL": r.GDPR.DeleteUserURL, "ExportUserDataURL": r.GDPR.ExportUserDataURL}
		if r.GDPR.SuspendUserURL != "" {
			urls["SuspendUserURL"] = r.GDPR.SuspendUserURL
		}
		for field, u := range urls {
			if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
				return newError(CodeInvalidConfig, "GDPR.%s %q is not an absolute http(s) URL", field, u)
			}
		}
		if r.GDPR.WebhookSecret != "" && len(r.GDPR.WebhookSecret) < 32 {
			return newError(CodeInvalidConfig, "GDPR.WebhookSecret must be at least 32 characters, or empty to keep the stored one")
		}
	}
	if r.Theme != nil {
		for field, u := range map[string]string{"LogoURL": r.Theme.LogoURL, "FaviconURL": r.Theme.FaviconURL} {
			if u != "" && !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
				return newError(CodeInvalidConfig, "Theme.%s %q is not an absolute http(s) URL", field, u)
			}
		}
	}
	seenConsents := map[string]bool{}
	for _, c := range r.Consents {
		if !consentKeyPattern.MatchString(c.Key) {
			return newError(CodeInvalidConfig, "consent key %q must be lowercase letters, digits, '-' or '_'", c.Key)
		}
		if seenConsents[c.Key] {
			return newError(CodeInvalidConfig, "consent %q is declared twice", c.Key)
		}
		seenConsents[c.Key] = true
		if strings.TrimSpace(c.Version) == "" {
			return newError(CodeInvalidConfig, "consent %q has no Version", c.Key)
		}
		if !strings.HasPrefix(c.URL, "http://") && !strings.HasPrefix(c.URL, "https://") {
			return newError(CodeInvalidConfig, "consent %q URL %q is not an absolute http(s) URL", c.Key, c.URL)
		}
		if c.DocumentURL != "" && !strings.HasPrefix(c.DocumentURL, "https://") {
			return newError(CodeInvalidConfig, "consent %q DocumentURL %q must be https", c.Key, c.DocumentURL)
		}
	}
	return nil
}

func (e *EmailDeclaration) validate() error {
	if e.DefaultLocale != "" && !slices.Contains(MailLocales, e.DefaultLocale) {
		return newError(CodeInvalidConfig, "Email.DefaultLocale is %q; it must be one of [%s]",
			e.DefaultLocale, strings.Join(MailLocales, ", "))
	}
	keys := make([]string, 0, len(e.Templates))
	for key := range e.Templates {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if !slices.Contains(MailTemplateKeys, key) {
			return newError(CodeInvalidConfig, "Email.Templates: %q is not a stack mail template; known keys are [%s]",
				key, strings.Join(MailTemplateKeys, ", "))
		}
		t := e.Templates[key]
		if t.Subject.IsZero() && t.HTML.IsZero() && t.Text.IsZero() {
			return newError(CodeInvalidConfig, "Email.Templates[%q]: declare at least one of Subject, HTML, Text", key)
		}
		for _, part := range []struct {
			name string
			part TemplatePart
		}{{"Subject", t.Subject}, {"HTML", t.HTML}, {"Text", t.Text}} {
			if part.part.ByLanguage == nil {
				continue
			}
			ok := len(part.part.ByLanguage) > 0
			for lang := range part.part.ByLanguage {
				ok = ok && slices.Contains(MailLocales, lang)
			}
			if !ok {
				return newError(CodeInvalidConfig, "Email.Templates[%q].%s: a per-language part names languages from [%s]",
					key, part.name, strings.Join(MailLocales, ", "))
			}
		}
	}
	return nil
}

func (s *StoresDeclaration) validate(billing *BillingDeclaration) error {
	var tiers []string
	if billing != nil {
		for _, t := range billing.Tiers {
			tiers = append(tiers, t.Key)
		}
	}
	if a := s.Apple; a != nil {
		for _, f := range []struct{ name, value string }{{"BundleID", a.BundleID}, {"IssuerID", a.IssuerID}, {"KeyID", a.KeyID}} {
			if strings.TrimSpace(f.value) == "" {
				return newError(CodeInvalidConfig, "Stores.Apple.%s is required", f.name)
			}
		}
		if a.Environment != "" && a.Environment != "production" && a.Environment != "sandbox" {
			return newError(CodeInvalidConfig, "Stores.Apple.Environment is %q; it must be production or sandbox", a.Environment)
		}
		if err := validateStoreProducts("Stores.Apple", a.Products, tiers); err != nil {
			return err
		}
	}
	if g := s.Google; g != nil {
		if strings.TrimSpace(g.PackageName) == "" {
			return newError(CodeInvalidConfig, "Stores.Google.PackageName is required")
		}
		if err := validateStoreProducts("Stores.Google", g.Products, tiers); err != nil {
			return err
		}
	}
	return nil
}

// validateStoreProducts checks one store's tier-to-product map. tiers is the
// declared catalogue; when the declaration carries none, the stored tiers are
// not known here and the keys are left to the stack.
func validateStoreProducts(store string, products map[string]StoreProducts, tiers []string) error {
	keys := make([]string, 0, len(products))
	for key := range products {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		p := products[key]
		if p.Monthly == "" && p.Yearly == "" && p.Once == "" {
			return newError(CodeInvalidConfig, "%s.Products[%q]: declare at least one of Monthly, Yearly, Once", store, key)
		}
		if len(tiers) > 0 && !slices.Contains(tiers, key) {
			return newError(CodeInvalidConfig, "%s.Products names tier %q, which is not one of the declared tiers [%s]",
				store, key, strings.Join(tiers, ", "))
		}
	}
	return nil
}

// RegistrationResult is what the platform API gives back.
type RegistrationResult struct {
	AppID       string `json:"appId"`
	DisplayName string `json:"displayName"`
	Domain      string `json:"domain,omitempty"`
	Status      string `json:"status"`
	// APIKey is this app's key for the stack's own APIs, issued on the FIRST
	// registration only.
	//
	// The stack issues a key when the app has no key rows at all; a converging
	// registration answers with no `apiKey` field, because rotating an app's
	// credential because a container restarted would be a poor surprise. So
	// this is "" on every boot after the first, and that is success, not a
	// failure — store the key when you get one, and treat its absence as
	// "already registered".
	APIKey string `json:"apiKey"`
	Auth   struct {
		TenantID    string `json:"tenantId"`
		DisplayName string `json:"displayName"`
		Enabled     bool   `json:"enabled"`
		Client      struct {
			ClientID string `json:"clientId"`
			Name     string `json:"name"`
			// Secret is the OIDC client secret. This is the value to feed to
			// Config.ClientSecretFunc.
			Secret       string   `json:"secret"`
			RedirectURIs []string `json:"redirectUris"`
			Enabled      bool     `json:"enabled"`
		} `json:"client"`
	} `json:"auth"`
	Billing   map[string]any `json:"billing,omitempty"`
	Licensing *struct {
		PublicKey     string `json:"publicKey"`
		CertExpiresAt string `json:"certExpiresAt"`
		RootPublicKey string `json:"rootPublicKey"`
	} `json:"licensing,omitempty"`
	CreatedAt string `json:"createdAt"`
}

// ClientID is the realm client this app signs users in with.
func (r *RegistrationResult) ClientID() string { return r.Auth.Client.ClientID }

// ClientSecret is the OIDC client secret to give Config.
func (r *RegistrationResult) ClientSecret() string { return r.Auth.Client.Secret }

// RegistrarConfig configures a Registrar.
//
// Two credentials open POST /api/v1/apps. AppKey is the app's OWN ssk_ key —
// the one its first registration returned, which carries the `register`
// scope; it can declare this app and no other, opens nothing else on the
// platform API, and is what an app should run on from its second boot.
// AdminKey is PLATFORM_ADMIN_KEY, the operator's master credential, for the
// FIRST registration. When both are set the app key is used, so the master
// key can leave the app's environment.
type RegistrarConfig struct {
	// BaseURL is the platform API's origin,
	// https://platform.saas-stack.<domain>.
	BaseURL string
	// AppKey is this app's own API key from its first registration.
	AppKey string
	// AdminKey is PLATFORM_ADMIN_KEY. It is an operator secret: it belongs in
	// the app's environment for the first registration only, never in its
	// image or its repository.
	AdminKey string
	// Timeout for one attempt. Default 30s.
	Timeout time.Duration
	// HTTPClient defaults to http.DefaultClient.
	HTTPClient *http.Client
	// Logger receives the outcome of a background registration. Default
	// slog.Default().
	Logger *slog.Logger
}

// credential is the bearer token a registration is made with.
func (c RegistrarConfig) credential() string {
	if strings.TrimSpace(c.AppKey) != "" {
		return strings.TrimSpace(c.AppKey)
	}
	return strings.TrimSpace(c.AdminKey)
}

// Registrar posts a Registration to the stack's convergent
// POST /api/v1/apps.
//
// The call is CONVERGENT: it is safe — and intended — to make on every boot.
// The stack creates what is missing and brings what exists in line with the
// declaration, so a redeploy with a new callback URL updates the realm client
// rather than doing nothing.
type Registrar struct {
	cfg RegistrarConfig
}

// NewRegistrar validates the configuration and returns a Registrar. It makes
// no network call.
func NewRegistrar(cfg RegistrarConfig) (*Registrar, error) {
	if strings.TrimSpace(cfg.BaseURL) == "" {
		return nil, newError(CodeInvalidConfig, "RegistrarConfig.BaseURL is required")
	}
	if cfg.credential() == "" {
		return nil, newError(CodeInvalidConfig, "RegistrarConfig needs AppKey (the app's own key from its first registration) or AdminKey (PLATFORM_ADMIN_KEY, for the first registration)")
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 30 * time.Second
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = http.DefaultClient
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	cfg.BaseURL = strings.TrimRight(cfg.BaseURL, "/")
	return &Registrar{cfg: cfg}, nil
}

// Register makes the declaration, blocking until the stack answers.
//
// Prefer RegisterInBackground on a boot path: a stack that is briefly
// unreachable must not stop the app from serving, and the registration is
// convergent, so the next restart makes the same declaration true again.
func (r *Registrar) Register(ctx context.Context, reg Registration) (*RegistrationResult, error) {
	if err := reg.Validate(); err != nil {
		return nil, err
	}
	payload, err := json.Marshal(reg)
	if err != nil {
		return nil, wrapError(CodeRegistrationFailed, err, "the declaration could not be encoded")
	}

	ctx, cancel := context.WithTimeout(ctx, r.cfg.Timeout)
	defer cancel()

	url := r.cfg.BaseURL + "/api/v1/apps"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return nil, wrapError(CodeRegistrationFailed, err, "could not build the request to %s", url)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+r.cfg.credential())

	res, err := r.cfg.HTTPClient.Do(req)
	if err != nil {
		return nil, wrapError(CodeRegistrationFailed, err, "could not reach the stack at %s", url)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))

	if res.StatusCode == http.StatusForbidden && strings.TrimSpace(r.cfg.AppKey) != "" {
		return nil, &Error{
			Code: CodeRegistrationFailed,
			Message: "the stack refused this app's own key (403): the key lacks the register scope or belongs to a " +
				"different app. A key from a first registration carries the scope; otherwise register once with " +
				"PLATFORM_ADMIN_KEY, or mint a key with the register scope",
			Status:  res.StatusCode,
			Details: strings.TrimSpace(string(body)),
		}
	}

	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, &Error{
			Code:    CodeRegistrationFailed,
			Message: fmt.Sprintf("the stack returned %d for %s", res.StatusCode, url),
			Status:  res.StatusCode,
			Details: strings.TrimSpace(string(body)),
		}
	}

	var out RegistrationResult
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, &Error{
			Code:    CodeRegistrationFailed,
			Message: "the stack's answer is not a registration result",
			Err:     err,
			Status:  res.StatusCode,
			Details: strings.TrimSpace(string(body)),
		}
	}
	return &out, nil
}

// BackgroundRegistration is a registration in flight.
//
// It is the shape a boot path wants: start it, keep serving, and read the
// client secret out of it whenever the first sign-in needs one — which is what
// Config.ClientSecretFunc is for.
type BackgroundRegistration struct {
	done   chan struct{}
	mu     sync.RWMutex
	result *RegistrationResult
	err    error
}

// RegisterInBackground announces this app to the stack without blocking, and
// without ever failing the boot.
//
//	bg := registrar.RegisterInBackground(context.Background(), decl)
//	client, _ := stack.New(stack.Config{
//	    ...,
//	    ClientSecretFunc: bg.ClientSecret,  // "" until the stack has answered
//	})
//
// A failure is logged and the app serves anyway. The declaration is
// convergent, so the next restart makes it true again.
func (r *Registrar) RegisterInBackground(ctx context.Context, reg Registration) *BackgroundRegistration {
	bg := &BackgroundRegistration{done: make(chan struct{})}
	go func() {
		defer close(bg.done)
		result, err := r.Register(ctx, reg)
		bg.mu.Lock()
		bg.result, bg.err = result, err
		bg.mu.Unlock()
		if err != nil {
			r.cfg.Logger.Error("stack self-registration failed; the app is serving anyway",
				"url", r.cfg.BaseURL, "app", reg.AppID, "err", err)
			return
		}
		tiers := 0
		if reg.Billing != nil {
			tiers = len(reg.Billing.Tiers)
		}
		r.cfg.Logger.Info("registered with the saas stack",
			"app", result.AppID, "url", r.cfg.BaseURL, "client", result.ClientID(),
			"tiers", tiers, "mcp", reg.MCP != nil)
	}()
	return bg
}

// Done is closed when the registration has finished, successfully or not.
func (b *BackgroundRegistration) Done() <-chan struct{} { return b.done }

// Wait blocks until the registration finishes or ctx is cancelled.
func (b *BackgroundRegistration) Wait(ctx context.Context) (*RegistrationResult, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-b.done:
		return b.Result()
	}
}

// Result is the outcome so far: (nil, nil) while it is still in flight.
func (b *BackgroundRegistration) Result() (*RegistrationResult, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.result, b.err
}

// ClientSecret is the registered client's secret, or "" until the stack has
// answered. It is written to be handed straight to Config.ClientSecretFunc.
func (b *BackgroundRegistration) ClientSecret() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.result == nil {
		return ""
	}
	return b.result.ClientSecret()
}

// APIKey is the app's stack API key, or "" until the stack has answered.
//
// It is also "" on every boot after the first: the key is issued once, on the
// registration that creates the app, and a converging registration returns none
// (see RegistrationResult.APIKey). An app that needs the key past its first
// boot must store what it was given; it cannot re-read it here.
func (b *BackgroundRegistration) APIKey() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.result == nil {
		return ""
	}
	return b.result.APIKey
}

// isHTTPURL reports whether u is an absolute http(s) URL, the only kind the
// stack's schema takes for a redirect, a logout landing or a sign-in start.
func isHTTPURL(u string) bool {
	return strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://")
}
