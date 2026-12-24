using System.Text.Json;
using System.Text.Json.Serialization;

namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// What an app declares about itself to the stack, as the body of
/// <c>POST /api/v1/apps</c>.
/// </summary>
/// <remarks>
/// <para>
/// Two rules shape what is in this type, and both are about what is <b>absent</b>.
/// </para>
/// <para>
/// <b>An app declares only what it alone knows</b>: its identity, the redirect URIs it
/// will actually use, its tier catalogue, its licensing entitlements, its transactional
/// email, its own branding and its MCP resource. Identity providers, password policy,
/// MFA and realm self-registration are realm-wide settings shared with every other app
/// on the stack. The platform API will accept them and apply them — that is precisely
/// the problem: an app that declared them would overwrite an operator's choice on every
/// restart, and every other app's with it. They are missing from this type by design,
/// not by omission.
/// </para>
/// <para>
/// <b><see cref="Theme"/> and <see cref="EmailDeclaration.Smtp"/> are not in that
/// group</b>, though an earlier version of this type said they were. The platform API
/// stores an app's theme against that app's OWN OIDC client in shared-realm mode (and
/// against its own realm otherwise), and an app's SMTP block against that app's own
/// record, which paygate reads when it decides which relay to submit that app's mail
/// through. Both are per-app: declaring them changes nothing another app sees.
/// </para>
/// <para>
/// <b>It declares a catalogue with amounts, never a provider price id.</b> The stack
/// creates the product in whatever payment processor it uses; a tier with no amount
/// creates none, which is how free tiers and not-yet-priced plans declare themselves. A
/// hand-written price id would let a deploy change what a customer is charged.
/// </para>
/// <para>
/// The declaration is <b>convergent</b>: the platform API treats an existing app as a
/// state to converge to, not a conflict, and merges the config block so an omitted
/// section keeps its stored value. Sending it on every boot is the intended usage.
/// </para>
/// </remarks>
public sealed class AppDeclaration
{
    /// <summary>
    /// The stack's id for this app. Lowercase alphanumeric with hyphens, 2–50
    /// characters, not starting or ending with a hyphen.
    /// </summary>
    /// <remarks>
    /// The OIDC client the stack creates is named <c>&lt;app_id&gt;-app</c>, so this is
    /// also what determines the client id an app signs in with.
    /// </remarks>
    [JsonPropertyName("app_id")]
    public string AppId { get; set; } = "";

    /// <summary>The human name, shown on the plan page, the consent screen and invoices.</summary>
    [JsonPropertyName("display_name")]
    public string DisplayName { get; set; } = "";

    /// <summary>The app's own domain, if it has one.</summary>
    [JsonPropertyName("domain")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Domain { get; set; }

    /// <summary>Redirect URIs and web origins. The one required block.</summary>
    [JsonPropertyName("auth")]
    public AuthDeclaration Auth { get; set; } = new();

    /// <summary>The tier catalogue and credit types.</summary>
    [JsonPropertyName("billing")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public BillingDeclaration? Billing { get; set; }

    /// <summary>The MCP resource this app serves and the scopes an agent may ask for.</summary>
    [JsonPropertyName("mcp")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public McpDeclaration? Mcp { get; set; }

    /// <summary>Per-tier licence entitlements and the grace period.</summary>
    [JsonPropertyName("licensing")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public LicensingDeclaration? Licensing { get; set; }

    /// <summary>Transactional email branding, mail server and template overrides.</summary>
    [JsonPropertyName("email")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public EmailDeclaration? Email { get; set; }

    /// <summary>How the login and account pages look for this app's users.</summary>
    /// <remarks>
    /// Per-app, not realm-wide: in shared-realm mode the stack stores these as
    /// attributes on this app's OWN OIDC client, so one app's colours are not another
    /// app's. Omit the block to keep whatever is stored — convergence merges.
    /// </remarks>
    [JsonPropertyName("theme")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ThemeDeclaration? Theme { get; set; }

    /// <summary>Where the stack calls this app to delete or export a user's data.</summary>
    /// <remarks>See <c>docs/gdpr.md</c> in the stack repository.</remarks>
    [JsonPropertyName("gdpr")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public GdprDeclaration? Gdpr { get; set; }

    /// <summary>The App Store and Google Play connections.</summary>
    /// <remarks>
    /// Null sends nothing and keeps what is stored. The store secrets travel in here and
    /// are sealed by the stack; this SDK never logs them.
    /// </remarks>
    [JsonPropertyName("stores")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public StoresDeclaration? Stores { get; set; }

    /// <summary>
    /// The app's own documents, presented on the stack's consent gate after the
    /// platform's, in this order.
    /// </summary>
    /// <remarks>
    /// Null keeps what is stored; an EMPTY list reaches the stack and means the app asks
    /// for nothing of its own.
    /// </remarks>
    [JsonPropertyName("consents")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<ConsentDeclaration>? Consents { get; set; }

    /// <summary>The app's own legal wording at the checkout (order S24).</summary>
    /// <remarks>
    /// Each text wins over the operator's file and the stack's built-in wording. Null
    /// sends nothing and keeps what is stored.
    /// </remarks>
    [JsonPropertyName("legal")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public LegalDeclaration? Legal { get; set; }
}

/// <summary>
/// The app's own legal wording at the checkout (order S24). Each text is a
/// <see cref="TemplatePart"/>: <see cref="TemplatePart.PerLanguage"/> with any of
/// <c>en</c>, <c>de</c>, <c>fr</c>, <c>es</c> (a text that is itself an https URL is
/// fetched by the stack), or <see cref="TemplatePart.AllLanguages"/> with ONE https URL
/// for every language, <c>{lang}</c> standing for the language. A fetched page is plain
/// text or Markdown.
/// </summary>
public sealed class LegalDeclaration
{
    /// <summary>Above the Pay button and on the order page, per kind. At most 1200 characters (Stripe).</summary>
    [JsonPropertyName("checkoutWaiver")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public LegalByKindDeclaration? CheckoutWaiver { get; set; }

    /// <summary>Beside the terms checkbox; <c>{url}</c> is the link to the terms. At most 1200 characters.</summary>
    [JsonPropertyName("termsLine")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? TermsLine { get; set; }

    /// <summary>The contract confirmation's withdrawal instructions, per kind.</summary>
    [JsonPropertyName("withdrawalInstructions")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public LegalByKindDeclaration? WithdrawalInstructions { get; set; }

    /// <summary>The contract confirmation's model withdrawal form.</summary>
    [JsonPropertyName("modelForm")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? ModelForm { get; set; }
}

/// <summary>A legal text per kind of purchase.</summary>
public sealed class LegalByKindDeclaration
{
    /// <summary>For a subscription.</summary>
    [JsonPropertyName("subscription")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? Subscription { get; set; }

    /// <summary>For a one-time purchase.</summary>
    [JsonPropertyName("payment")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? Payment { get; set; }
}

/// <summary>The endpoints the stack calls about a user, and the secret it signs those calls with.</summary>
public sealed class GdprDeclaration
{
    /// <summary>Called to delete everything this app holds about a user.</summary>
    [JsonPropertyName("deleteUserUrl")]
    public string DeleteUserUrl { get; set; } = "";

    /// <summary>Called to export everything this app holds about a user.</summary>
    [JsonPropertyName("exportUserDataUrl")]
    public string ExportUserDataUrl { get; set; } = "";

    /// <summary>
    /// Called when the operator has suspended or reinstated a user. Null: this app is not told.
    /// </summary>
    /// <remarks>
    /// Set it if the app keeps sessions, tokens or public content of its own: the stack ends
    /// only the realm's sessions. The block is stored as declared, so an address that is
    /// left out is gone.
    /// </remarks>
    [JsonPropertyName("suspendUserUrl")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SuspendUserUrl { get; set; }

    /// <summary>
    /// Signs every call (HMAC-SHA256 over <c>"{timestamp}.{body}"</c>); at least 32 characters.
    /// </summary>
    /// <remarks>
    /// Leave it null when re-declaring to keep the one already stored: the stack never
    /// returns it, and a converging boot has no business restating a secret.
    /// </remarks>
    [JsonPropertyName("webhookSecret")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? WebhookSecret { get; set; }
}

/// <summary>One document this app's users accept on the stack's consent gate.</summary>
public sealed class ConsentDeclaration
{
    /// <summary>The document's identity within the app: <c>terms</c>, <c>dpa</c>, <c>marketing</c>.</summary>
    [JsonPropertyName("key")]
    public string Key { get; set; } = "";

    /// <summary>Opaque. RAISING IT ASKS EVERY USER AGAIN and leaves the old records as they were.</summary>
    [JsonPropertyName("version")]
    public string Version { get; set; } = "";

    /// <summary>Where the document lives; linked from the gate.</summary>
    [JsonPropertyName("url")]
    public string Url { get; set; } = "";

    /// <summary>Per-locale heading shown on the gate. Falls back to the app's name.</summary>
    [JsonPropertyName("title")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IDictionary<string, string>? Title { get; set; }

    /// <summary>
    /// Defaults to true at the stack. A false one is shown and recorded either way, which
    /// is what a marketing consent needs.
    /// </summary>
    [JsonPropertyName("required")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? Required { get; set; }

    /// <summary>
    /// The document itself (https: PDF, text, Markdown or HTML). The stack fetches it once
    /// per version and attaches it to the purchase confirmation as a PDF — the terms on a
    /// durable medium; anything but a PDF it sets as one itself. Not part of the version's
    /// identity.
    /// </summary>
    [JsonPropertyName("documentUrl")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? DocumentUrl { get; set; }
}

/// <summary>Branding for the login and account pages this app sends its users to.</summary>
public sealed class ThemeDeclaration
{
    /// <summary>The accent colour, as CSS, e.g. <c>#f59e0b</c>.</summary>
    [JsonPropertyName("primaryColor")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? PrimaryColor { get; set; }

    /// <summary>The secondary colour, as CSS.</summary>
    [JsonPropertyName("secondaryColor")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SecondaryColor { get; set; }

    /// <summary>The page background, as CSS.</summary>
    [JsonPropertyName("backgroundColor")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? BackgroundColor { get; set; }

    /// <summary>An absolute URL to the logo shown above the sign-in form.</summary>
    [JsonPropertyName("logoUrl")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? LogoUrl { get; set; }

    /// <summary>An absolute URL to the favicon.</summary>
    [JsonPropertyName("faviconUrl")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? FaviconUrl { get; set; }

    /// <summary>The name shown on those pages, when it should differ from the app's.</summary>
    [JsonPropertyName("displayName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? DisplayName { get; set; }

    /// <summary>The support address those pages point a stuck user at.</summary>
    [JsonPropertyName("supportEmail")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SupportEmail { get; set; }

    /// <summary>Extra CSS, for what the colours above cannot express.</summary>
    [JsonPropertyName("customCss")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? CustomCss { get; set; }
}

/// <summary>
/// The auth block: where this app's sign-in comes back to.
/// </summary>
/// <remarks>
/// Deliberately only these two fields. The platform API's schema also accepts
/// <c>registrationEnabled</c>, <c>passwordPolicy</c>, <c>mfa</c> and
/// <c>identityProviders</c>, and forwards all four to the auth gateway on every call —
/// which applies them to the shared realm. Declaring any of them from an app is how one
/// app's deploy silently changes every other app's login.
/// </remarks>
public sealed class AuthDeclaration
{
    /// <summary>
    /// Every absolute URL the realm may redirect back to. At least one is required.
    /// </summary>
    /// <remarks>
    /// Build these from the same configuration the sign-in handler uses, so a declared
    /// URI and a used URI cannot disagree —
    /// <see cref="AppDeclarationBuilder.FromAuthOptions"/> does exactly that.
    /// </remarks>
    [JsonPropertyName("redirectUris")]
    public IList<string> RedirectUris { get; set; } = [];

    /// <summary>Origins allowed to call the realm from a browser (CORS).</summary>
    [JsonPropertyName("webOrigins")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<string>? WebOrigins { get; set; }

    /// <summary>
    /// Where an RP-initiated logout may send the browser back
    /// (<c>post_logout_redirect_uri</c>). Unset, the client accepts any of
    /// <see cref="RedirectUris"/> there (Keycloak's <c>+</c>).
    /// </summary>
    [JsonPropertyName("postLogoutRedirectUris")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<string>? PostLogoutRedirectUris { get; set; }

    /// <summary>
    /// Where this app starts a sign-in of its own accord — OpenID Connect Core § 4's
    /// <c>initiate_login_uri</c>, a plain GET into the app's usual sign-in.
    /// </summary>
    /// <remarks>
    /// The stack's consent gate sends the browser here when a login comes back to a flow
    /// that expired under the login form, so the sign-in starts again and completes from
    /// the session that login created. Unset, that person gets the gate's error page.
    /// </remarks>
    [JsonPropertyName("initiateLoginUri")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? InitiateLoginUri { get; set; }
}

/// <summary>The billing block: the catalogue, not the prices already charged.</summary>
public sealed class BillingDeclaration
{
    /// <summary>The tier a user lands on immediately after registering.</summary>
    [JsonPropertyName("tierAfterRegistration")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? TierAfterRegistration { get; set; }

    /// <summary>
    /// Days before a renewal the stack mails the reminder consumer law asks for. Null
    /// keeps the stack default: 14 for yearly subscriptions, none for monthly ones.
    /// </summary>
    [JsonPropertyName("renewalReminder")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public RenewalReminderDeclaration? RenewalReminder { get; set; }

    /// <summary>
    /// Where the stack tells this app that a user's entitlement changed, signed with
    /// <see cref="GdprDeclaration.WebhookSecret"/> like the GDPR webhooks.
    /// </summary>
    [JsonPropertyName("entitlementWebhookUrl")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? EntitlementWebhookUrl { get; set; }

    /// <summary>Kinds of credit this app meters, if any.</summary>
    [JsonPropertyName("creditTypes")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<CreditTypeDeclaration>? CreditTypes { get; set; }

    /// <summary>The plans a customer can be on.</summary>
    [JsonPropertyName("tiers")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<TierDeclaration>? Tiers { get; set; }
}

/// <summary>When the renewal reminder goes out, per billing cycle.</summary>
/// <remarks>A null field keeps the stack default; 0 switches it off.</remarks>
public sealed class RenewalReminderDeclaration
{
    /// <summary>Days before a yearly renewal, 0–90.</summary>
    [JsonPropertyName("yearlyDays")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? YearlyDays { get; set; }

    /// <summary>Days before a monthly renewal, 0–27.</summary>
    [JsonPropertyName("monthlyDays")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? MonthlyDays { get; set; }
}

/// <summary>A kind of credit, with localised display names.</summary>
public sealed class CreditTypeDeclaration
{
    /// <summary>The credit id this app meters against.</summary>
    [JsonPropertyName("id")]
    public string Id { get; set; } = "";

    /// <summary>Locale code to label, e.g. <c>{"en": "Render minutes"}</c>.</summary>
    [JsonPropertyName("displayName")]
    public IDictionary<string, string> DisplayName { get; set; } = new Dictionary<string, string>();
}

/// <summary>One plan in the catalogue.</summary>
public sealed class TierDeclaration
{
    /// <summary>The tier key this app uses internally, e.g. <c>pro</c>.</summary>
    [JsonPropertyName("key")]
    public string Key { get; set; } = "";

    /// <summary>Locale code to label, e.g. <c>{"en": "Pro"}</c>.</summary>
    [JsonPropertyName("displayName")]
    public IDictionary<string, string> DisplayName { get; set; } = new Dictionary<string, string>();

    /// <summary>The name the payment provider shows on an invoice, if it should differ.</summary>
    [JsonPropertyName("billingName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? BillingName { get; set; }

    /// <summary>
    /// The monthly AMOUNT as a decimal string, e.g. <c>"9.00"</c> — never a provider
    /// price id.
    /// </summary>
    /// <remarks>
    /// A tier with no amount creates no product in the payment provider, which is how a
    /// free tier declares itself.
    /// </remarks>
    [JsonPropertyName("monthlyPrice")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? MonthlyPrice { get; set; }

    /// <summary>The annual amount as a decimal string.</summary>
    [JsonPropertyName("annualPrice")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? AnnualPrice { get; set; }

    /// <summary>
    /// A price paid ONCE that unlocks the tier for good, as a decimal string — sold
    /// through the app-key checkout with <c>interval: "once"</c> and on the plan page.
    /// </summary>
    [JsonPropertyName("oneTimePrice")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? OneTimePrice { get; set; }

    /// <summary>ISO 4217, exactly three characters. The stack defaults it to <c>EUR</c>.</summary>
    [JsonPropertyName("currency")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Currency { get; set; }

    /// <summary>Credit grants and caps this tier carries.</summary>
    [JsonPropertyName("credits")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<TierCreditDeclaration>? Credits { get; set; }

    /// <summary>
    /// The human lines a pricing page or a consent screen shows, each a locale map.
    /// </summary>
    [JsonPropertyName("features")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<IDictionary<string, string>>? Features { get; set; }

    /// <summary>Highlight this tier on the hosted plan page.</summary>
    [JsonPropertyName("featured")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? Featured { get; set; }

    /// <summary>
    /// False keeps the tier off the public price list and the widgets; it is sold through
    /// the app-key checkout only (a promotion handed out with the app's own codes). Null:
    /// listed.
    /// </summary>
    [JsonPropertyName("listed")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? Listed { get; set; }
}

/// <summary>What a tier grants of one credit type.</summary>
public sealed class TierCreditDeclaration
{
    /// <summary>The credit type id.</summary>
    [JsonPropertyName("id")]
    public string Id { get; set; } = "";

    /// <summary>Credits granted by an add-on subscription.</summary>
    [JsonPropertyName("addOnSubscription")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? AddOnSubscription { get; set; }

    /// <summary>Credits added each month.</summary>
    [JsonPropertyName("monthlyReload")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? MonthlyReload { get; set; }

    /// <summary>Ceiling on the monthly balance.</summary>
    [JsonPropertyName("monthlyCap")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? MonthlyCap { get; set; }

    /// <summary>Credits added each year.</summary>
    [JsonPropertyName("annualReload")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? AnnualReload { get; set; }

    /// <summary>Ceiling on the annual balance.</summary>
    [JsonPropertyName("annualCap")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? AnnualCap { get; set; }
}

/// <summary>The MCP block: the resource this app serves and what an agent may ask for.</summary>
public sealed class McpDeclaration
{
    /// <summary>
    /// The MCP resource URL, which must be the same string the resource server
    /// validates the audience against.
    /// </summary>
    [JsonPropertyName("resourceUrl")]
    public string ResourceUrl { get; set; } = "";

    /// <summary>The scopes an agent may be granted. At least one.</summary>
    [JsonPropertyName("scopes")]
    public IList<McpScopeDeclaration> Scopes { get; set; } = [];

    /// <summary>Dynamic client registration for agents.</summary>
    [JsonPropertyName("dcr")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public McpDcrDeclaration? Dcr { get; set; }
}

/// <summary>One MCP scope.</summary>
public sealed class McpScopeDeclaration
{
    /// <summary>The scope string an agent requests.</summary>
    [JsonPropertyName("name")]
    public string Name { get; set; } = "";

    /// <summary>
    /// Locale code to label. This is what a human reads on the consent screen, so write
    /// it as a permission ("View your sites"), not as a scope name.
    /// </summary>
    [JsonPropertyName("displayName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IDictionary<string, string>? DisplayName { get; set; }
}

/// <summary>Dynamic client registration settings for MCP agents.</summary>
public sealed class McpDcrDeclaration
{
    /// <summary>Whether agents may register themselves.</summary>
    [JsonPropertyName("enabled")]
    public bool Enabled { get; set; }

    /// <summary>A ceiling on self-registered clients, so a loop cannot fill the realm.</summary>
    [JsonPropertyName("maxClients")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? MaxClients { get; set; }

    /// <summary>Whether a human must approve each agent's scopes.</summary>
    [JsonPropertyName("consentRequired")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? ConsentRequired { get; set; }

    /// <summary>
    /// Hostnames your MCP clients' redirect URIs may name, beyond loopback and the MCP
    /// client vendors the stack already trusts.
    /// </summary>
    [JsonPropertyName("trustedHosts")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IList<string>? TrustedHosts { get; set; }
}

/// <summary>The licensing block: what each tier entitles a licence to.</summary>
public sealed class LicensingDeclaration
{
    /// <summary>How long a licence keeps working past its expiry, in months (0–60).</summary>
    [JsonPropertyName("graceMonths")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? GraceMonths { get; set; }

    /// <summary>
    /// Tier key to entitlement caps, e.g. <c>{"pro": {"seats": 25}}</c>.
    /// </summary>
    /// <remarks>
    /// A tier absent from this map carries no caps — which the stack reads as
    /// unlimited, not as zero. Omit the whole block and a converging registration keeps
    /// whatever was stored; that merge exists because a self-registering app was
    /// erasing its own entitlements on each boot.
    /// </remarks>
    [JsonPropertyName("plans")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IDictionary<string, IDictionary<string, int>>? Plans { get; set; }
}

/// <summary>
/// The email block: how this app's transactional mail is signed and worded.
/// </summary>
/// <remarks>
/// Every key is optional, and every one that is absent falls back to the stack
/// defaults, so an app that only wants to reword one mail overrides one key and
/// inherits the rest.
/// </remarks>
public sealed class EmailDeclaration
{
    /// <summary>The display name mail appears to come from.</summary>
    [JsonPropertyName("fromName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? FromName { get; set; }

    /// <summary>Where a reply goes.</summary>
    [JsonPropertyName("replyTo")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ReplyTo { get; set; }

    /// <summary>The product name inside the message body.</summary>
    [JsonPropertyName("brandName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? BrandName { get; set; }

    /// <summary>The support address a recipient is pointed at.</summary>
    [JsonPropertyName("supportEmail")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SupportEmail { get; set; }

    /// <summary>
    /// The app's own language for mail, one of <see cref="StackMail.Locales"/>: used when
    /// neither the customer's checkout nor their account names one.
    /// </summary>
    [JsonPropertyName("defaultLocale")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? DefaultLocale { get; set; }

    /// <summary>
    /// Per-template overrides, keyed by the stack's template names
    /// (<see cref="StackMail.TemplateKeys"/>), e.g. <c>subscription.started</c>,
    /// <c>payment.failed</c>, <c>license.expiring</c>.
    /// </summary>
    /// <remarks>
    /// An unknown key is refused by <see cref="SaasStackRegistrationOptions.Validate"/>
    /// and by the platform API, never a silent no-op.
    /// </remarks>
    [JsonPropertyName("templates")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IDictionary<string, EmailTemplateDeclaration>? Templates { get; set; }

    /// <summary>This app's OWN mail server, if it has one.</summary>
    /// <remarks>
    /// <para>
    /// Not the operator's relay: the stack stores this block on this app's own record,
    /// and paygate reads it to decide which relay to submit this app's mail through.
    /// Without it the app keeps using the stack's transport and from-address. With it,
    /// mail claiming to come from the app's domain can pass SPF and DKIM, which the
    /// platform's own relay is not authorised for.
    /// </para>
    /// <para>
    /// <see cref="SmtpDeclaration.Password"/> is a live credential to a third-party
    /// server. The stack seals it before storing, never returns it and never logs it.
    /// OMIT it when re-declaring to keep the one already stored — which is what an app
    /// should do on a boot that has no secret to hand.
    /// </para>
    /// </remarks>
    [JsonPropertyName("smtp")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public SmtpDeclaration? Smtp { get; set; }
}

/// <summary>The app's own mail server.</summary>
public sealed class SmtpDeclaration
{
    /// <summary>The relay's hostname. Required when the block is present.</summary>
    [JsonPropertyName("host")]
    public string Host { get; set; } = "";

    /// <summary>The port. The stack defaults it to 587.</summary>
    [JsonPropertyName("port")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Port { get; set; }

    /// <summary>Implicit TLS (port 465). Leave unset for STARTTLS.</summary>
    [JsonPropertyName("secure")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? Secure { get; set; }

    /// <summary>The SMTP username.</summary>
    [JsonPropertyName("user")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? User { get; set; }

    /// <summary>
    /// The SMTP password. Sealed by the stack and never returned; omit it to keep the
    /// stored one.
    /// </summary>
    [JsonPropertyName("password")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Password { get; set; }

    /// <summary>
    /// The envelope and header From ADDRESS — not a display name. Required when the
    /// block is present.
    /// </summary>
    [JsonPropertyName("from")]
    public string From { get; set; } = "";

    /// <summary>The display name beside that address.</summary>
    [JsonPropertyName("fromName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? FromName { get; set; }
}

/// <summary>One overridden mail template.</summary>
/// <remarks>
/// Each part is a <see cref="TemplatePart"/>: assign a plain string for every language,
/// or <see cref="TemplatePart.PerLanguage"/> for a text per language.
/// </remarks>
public sealed class EmailTemplateDeclaration
{
    /// <summary>The subject line.</summary>
    [JsonPropertyName("subject")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? Subject { get; set; }

    /// <summary>The HTML body.</summary>
    [JsonPropertyName("html")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? Html { get; set; }

    /// <summary>The plain-text body.</summary>
    [JsonPropertyName("text")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TemplatePart? Text { get; set; }
}

/// <summary>
/// One part of a mail template: one text for every language, or a text per language.
/// </summary>
/// <remarks>
/// On the wire it is a JSON string or a JSON object of language to text, nothing else. A
/// plain <see cref="string"/> converts to it implicitly, so <c>Subject = "Welcome"</c>
/// keeps working. A language the per-language map leaves out gets the stack's own
/// wording in that language, never the app's text in another.
/// </remarks>
[JsonConverter(typeof(TemplatePartJsonConverter))]
public sealed class TemplatePart
{
    private TemplatePart(string? text, IReadOnlyDictionary<string, string>? byLanguage)
    {
        Text = text;
        ByLanguage = byLanguage;
    }

    /// <summary>The text for every language, or null for a per-language part.</summary>
    public string? Text { get; }

    /// <summary>The text per language (<see cref="StackMail.Locales"/>), or null for one text.</summary>
    public IReadOnlyDictionary<string, string>? ByLanguage { get; }

    /// <summary>One text for every language.</summary>
    public static TemplatePart AllLanguages(string text) =>
        new(text ?? throw new ArgumentNullException(nameof(text)), null);

    /// <summary>A text per language, keyed <c>en</c>, <c>de</c>, <c>fr</c> or <c>es</c>.</summary>
    public static TemplatePart PerLanguage(IDictionary<string, string> texts)
    {
        ArgumentNullException.ThrowIfNull(texts);
        return new(null, new Dictionary<string, string>(texts, StringComparer.Ordinal));
    }

    /// <summary>A plain string is one text for every language.</summary>
    public static implicit operator TemplatePart?(string? text) => text is null ? null : AllLanguages(text);

    /// <summary>A dictionary is a text per language.</summary>
    public static implicit operator TemplatePart?(Dictionary<string, string>? texts) =>
        texts is null ? null : PerLanguage(texts);
}

/// <summary>Writes a <see cref="TemplatePart"/> as a JSON string or a JSON object, and reads either back.</summary>
public sealed class TemplatePartJsonConverter : JsonConverter<TemplatePart>
{
    /// <inheritdoc />
    public override TemplatePart? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        return reader.TokenType switch
        {
            JsonTokenType.Null => null,
            JsonTokenType.String => TemplatePart.AllLanguages(reader.GetString()!),
            JsonTokenType.StartObject => TemplatePart.PerLanguage(
                JsonSerializer.Deserialize<Dictionary<string, string>>(ref reader, options)!),
            _ => throw new JsonException("a mail template part is a string or an object of language to text"),
        };
    }

    /// <inheritdoc />
    public override void Write(Utf8JsonWriter writer, TemplatePart value, JsonSerializerOptions options)
    {
        if (value.ByLanguage is { } byLanguage)
        {
            writer.WriteStartObject();
            foreach (var (language, text) in byLanguage)
            {
                writer.WriteString(language, text);
            }
            writer.WriteEndObject();
            return;
        }
        writer.WriteStringValue(value.Text);
    }
}

/// <summary>The stack's mail: the templates it ships and the languages it writes them in.</summary>
public static class StackMail
{
    /// <summary>The languages the stack's mail ships in.</summary>
    public static IReadOnlyList<string> Locales { get; } = ["en", "de", "fr", "es"];

    /// <summary>
    /// The mails the stack ships (<c>packages/shared/src/mail-templates.ts</c>). Overriding
    /// one inherits the defaults for the rest.
    /// </summary>
    public static IReadOnlyList<string> TemplateKeys { get; } =
    [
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
    ];
}

/// <summary>The App Store and Google Play connections. A null store keeps what is stored.</summary>
public sealed class StoresDeclaration
{
    /// <summary>The App Store Server API connection.</summary>
    [JsonPropertyName("apple")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public AppleStoreDeclaration? Apple { get; set; }

    /// <summary>The Google Play Developer API connection.</summary>
    [JsonPropertyName("google")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public GoogleStoreDeclaration? Google { get; set; }
}

/// <summary>A tier's product ids in one store, per way of paying. At least one.</summary>
public sealed class StoreProductsDeclaration
{
    /// <summary>The monthly subscription's product id.</summary>
    [JsonPropertyName("monthly")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Monthly { get; set; }

    /// <summary>The yearly subscription's product id.</summary>
    [JsonPropertyName("yearly")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Yearly { get; set; }

    /// <summary>The one-time purchase's product id.</summary>
    [JsonPropertyName("once")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Once { get; set; }
}

/// <summary>The App Store Server API connection.</summary>
/// <remarks>
/// <see cref="PrivateKey"/> is a live credential. The stack seals it before storing and
/// never returns it, and this SDK never logs it. Leave it null when re-declaring to keep
/// the one already stored.
/// </remarks>
public sealed class AppleStoreDeclaration
{
    /// <summary>The app's bundle id. Required.</summary>
    [JsonPropertyName("bundleId")]
    public string BundleId { get; set; } = "";

    /// <summary>The App Store Connect API issuer id. Required.</summary>
    [JsonPropertyName("issuerId")]
    public string IssuerId { get; set; } = "";

    /// <summary>The id of the in-app purchase key. Required.</summary>
    [JsonPropertyName("keyId")]
    public string KeyId { get; set; } = "";

    /// <summary>The <c>.p8</c> signing key. Null keeps the stored one.</summary>
    [JsonPropertyName("privateKey")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? PrivateKey { get; set; }

    /// <summary>The app's Apple id, a number.</summary>
    [JsonPropertyName("appAppleId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public long? AppAppleId { get; set; }

    /// <summary>
    /// <c>production</c> or <c>sandbox</c>; purchases of the other one are refused. Null accepts
    /// both, and a sandbox purchase (TestFlight, Apple's reviewers) then unlocks its tier for 24 hours.
    /// </summary>
    [JsonPropertyName("environment")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Environment { get; set; }

    /// <summary>Tier key to that tier's App Store product ids.</summary>
    [JsonPropertyName("products")]
    public IDictionary<string, StoreProductsDeclaration> Products { get; set; } =
        new Dictionary<string, StoreProductsDeclaration>();
}

/// <summary>The Google Play Developer API connection.</summary>
/// <remarks>
/// <see cref="ServiceAccountJson"/> and <see cref="PushToken"/> are live credentials. The
/// stack seals them before storing and never returns them, and this SDK never logs them.
/// Leave them null when re-declaring to keep the ones already stored.
/// </remarks>
public sealed class GoogleStoreDeclaration
{
    /// <summary>The app's package name. Required.</summary>
    [JsonPropertyName("packageName")]
    public string PackageName { get; set; } = "";

    /// <summary>The service account's JSON key. Null keeps the stored one.</summary>
    [JsonPropertyName("serviceAccountJson")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ServiceAccountJson { get; set; }

    /// <summary>The audience of the OIDC token a Pub/Sub push carries.</summary>
    [JsonPropertyName("pubsubAudience")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? PubsubAudience { get; set; }

    /// <summary>A token in the push URL, the alternative to the OIDC audience. Null keeps the stored one.</summary>
    [JsonPropertyName("pushToken")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? PushToken { get; set; }

    /// <summary>Tier key to that tier's Google Play product ids.</summary>
    [JsonPropertyName("products")]
    public IDictionary<string, StoreProductsDeclaration> Products { get; set; } =
        new Dictionary<string, StoreProductsDeclaration>();
}
