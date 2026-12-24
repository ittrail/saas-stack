namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// How and what to self-register.
/// </summary>
public sealed class SaasStackRegistrationOptions
{
    /// <summary>
    /// The platform API's base URL, e.g. <c>https://platform.saas-stack.&lt;domain&gt;</c>.
    /// </summary>
    public string PlatformUrl { get; set; } = "";

    /// <summary>
    /// This app's OWN API key — the one its first registration returned, which carries
    /// the <c>register</c> scope. Preferred over <see cref="AdminKey"/> when both are set.
    /// </summary>
    /// <remarks>
    /// It can declare this app and no other, and opens nothing else on the platform API,
    /// which is why it is the credential an app should run on from its second boot: once
    /// it is configured, the master key can leave the app's environment.
    /// </remarks>
    public string AppKey { get; set; } = "";

    /// <summary>
    /// The platform admin key (<c>PLATFORM_ADMIN_KEY</c>), sent as <c>Authorization: Bearer …</c>
    /// when no <see cref="AppKey"/> is set.
    /// </summary>
    /// <remarks>
    /// A stack-wide credential — it is the operator's, not the app's — for the FIRST
    /// registration, which creates the app and hands back its own key. It belongs in the
    /// deployment's secret store, never in the image or the repo.
    /// </remarks>
    public string AdminKey { get; set; } = "";

    /// <summary>The bearer token a registration is made with: the app key when set, else the admin key.</summary>
    public string Credential => (string.IsNullOrWhiteSpace(AppKey) ? AdminKey : AppKey).Trim();

    /// <summary>Whether <see cref="Credential"/> is the app's own key.</summary>
    public bool UsesAppKey => !string.IsNullOrWhiteSpace(AppKey);

    /// <summary>What this app declares about itself.</summary>
    public AppDeclaration Declaration { get; set; } = new();

    /// <summary>How long one attempt may take. Default 30 seconds.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// Whether the hosted service registers at all. Default true.
    /// </summary>
    /// <remarks>
    /// The switch an app flips in an environment that has no stack, so it does not need
    /// two code paths.
    /// </remarks>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// A callback with the outcome, run on the background task.
    /// </summary>
    /// <remarks>
    /// The one place an app can pick up the client secret on a first registration. Any
    /// exception it throws is caught and logged — nothing here may fail startup.
    /// </remarks>
    public Func<RegistrationOutcome, CancellationToken, Task>? OnRegistered { get; set; }

    /// <summary>
    /// Fail fast on the mistakes that would otherwise be a 400 in a background log.
    /// </summary>
    /// <exception cref="SaasStackException">An option is missing or inconsistent.</exception>
    public void Validate()
    {
        void Fail(string message) => throw new SaasStackException(SaasStackErrorCode.InvalidOptions, message);

        // UriKind.Absolute is not enough: on Linux and macOS `/callback` parses as
        // the absolute file URI `file:///callback`, so a relative path would pass
        // here and be refused by the stack. A URL the realm can redirect to, or
        // the stack can be reached at, has an http(s) scheme and a host.
        static bool IsHttpUrl(string value) =>
            Uri.TryCreate(value, UriKind.Absolute, out var parsed)
            && (parsed.Scheme == Uri.UriSchemeHttp || parsed.Scheme == Uri.UriSchemeHttps)
            && !string.IsNullOrEmpty(parsed.Host);

        if (string.IsNullOrWhiteSpace(PlatformUrl)) Fail("SaasStackRegistrationOptions.PlatformUrl is required");
        else if (!IsHttpUrl(PlatformUrl))
            Fail($"SaasStackRegistrationOptions.PlatformUrl must be an absolute http(s) URL, got `{PlatformUrl}`");

        if (string.IsNullOrWhiteSpace(AppKey) && string.IsNullOrWhiteSpace(AdminKey))
            Fail("SaasStackRegistrationOptions needs AppKey (the app's own key from its first registration) or AdminKey (PLATFORM_ADMIN_KEY, for the first registration)");
        else if (string.IsNullOrWhiteSpace(AppKey) && AdminKey.Length < 32)
            Fail("SaasStackRegistrationOptions.AdminKey must be at least 32 characters; the stack refuses shorter keys");
        else if (!string.IsNullOrWhiteSpace(AppKey) && !AppKey.StartsWith("ssk_", StringComparison.Ordinal))
            Fail("SaasStackRegistrationOptions.AppKey must be the app's own ssk_ key; PLATFORM_ADMIN_KEY goes in AdminKey");

        var declaration = Declaration;
        if (string.IsNullOrWhiteSpace(declaration.AppId)) Fail("AppDeclaration.AppId is required");
        else if (!IsValidAppId(declaration.AppId))
            Fail($"AppDeclaration.AppId `{declaration.AppId}` must be 2–50 lowercase alphanumerics or hyphens, "
                 + "and may not start or end with a hyphen");

        if (string.IsNullOrWhiteSpace(declaration.DisplayName)) Fail("AppDeclaration.DisplayName is required");

        if (declaration.Auth.RedirectUris.Count == 0)
            Fail("AppDeclaration.Auth.RedirectUris needs at least one URI, or no sign-in can come back");

        foreach (var uri in declaration.Auth.RedirectUris)
        {
            if (!IsHttpUrl(uri))
                Fail($"AppDeclaration.Auth.RedirectUris contains `{uri}`, which is not an absolute http(s) URL");
        }

        foreach (var origin in declaration.Auth.WebOrigins ?? [])
        {
            if (!IsHttpUrl(origin))
                Fail($"AppDeclaration.Auth.WebOrigins contains `{origin}`, which is not an absolute http(s) URL");
        }

        foreach (var landing in declaration.Auth.PostLogoutRedirectUris ?? [])
        {
            if (!IsHttpUrl(landing))
                Fail($"AppDeclaration.Auth.PostLogoutRedirectUris contains `{landing}`, which is not an absolute http(s) URL");
        }

        if (declaration.Auth.InitiateLoginUri is { } start && !IsHttpUrl(start))
            Fail($"AppDeclaration.Auth.InitiateLoginUri `{start}` is not an absolute http(s) URL");

        foreach (var tier in declaration.Billing?.Tiers ?? [])
        {
            if (string.IsNullOrWhiteSpace(tier.Key)) Fail("a tier has no `Key`");
            if (tier.DisplayName.Count == 0)
                Fail($"tier `{tier.Key}` has no DisplayName; at least one locale is required");
            if (tier.Currency is { } currency && currency.Length != 3)
                Fail($"tier `{tier.Key}` has currency `{currency}`; it must be a 3-letter ISO 4217 code");
            // The stack creates the product from the amount. A provider price id here
            // would mean a deploy could change what a customer is charged.
            foreach (var (name, amount) in new[]
                     {
                         ("MonthlyPrice", tier.MonthlyPrice), ("AnnualPrice", tier.AnnualPrice),
                         ("OneTimePrice", tier.OneTimePrice),
                     })
            {
                if (amount is not null && !decimal.TryParse(amount, System.Globalization.NumberStyles.Number,
                        System.Globalization.CultureInfo.InvariantCulture, out _))
                {
                    Fail($"tier `{tier.Key}` has {name} `{amount}`, which is not a decimal amount. "
                         + "Declare an AMOUNT, never a provider price id.");
                }
            }
        }

        if (declaration.Billing?.EntitlementWebhookUrl is { } webhook && !IsHttpUrl(webhook))
            Fail($"AppDeclaration.Billing.EntitlementWebhookUrl `{webhook}` is not an absolute http(s) URL");

        if (declaration.Billing?.RenewalReminder is { } reminder)
        {
            if (reminder.YearlyDays is { } yearly && yearly is < 0 or > 90)
                Fail($"AppDeclaration.Billing.RenewalReminder.YearlyDays is {yearly}; the stack accepts 0–90");
            if (reminder.MonthlyDays is { } monthly && monthly is < 0 or > 27)
                Fail($"AppDeclaration.Billing.RenewalReminder.MonthlyDays is {monthly}; the stack accepts 0–27");
        }

        if (declaration.Mcp is { } mcp)
        {
            if (!Uri.TryCreate(mcp.ResourceUrl, UriKind.Absolute, out _))
                Fail($"AppDeclaration.Mcp.ResourceUrl `{mcp.ResourceUrl}` must be an absolute URL");
            if (mcp.Scopes.Count == 0)
                Fail("AppDeclaration.Mcp declares no scopes; the stack requires at least one");
        }

        if (declaration.Email?.Smtp is { } smtp)
        {
            if (string.IsNullOrWhiteSpace(smtp.Host)) Fail("AppDeclaration.Email.Smtp.Host is required");
            // `from` is the envelope and header From ADDRESS. A display name here is
            // accepted by nothing downstream and shows up as mail that never arrives.
            if (!smtp.From.Contains('@', StringComparison.Ordinal))
                Fail($"AppDeclaration.Email.Smtp.From is `{smtp.From}`; it must be an email ADDRESS, not a display name");
            if (smtp.Port is { } port && port is < 1 or > 65535)
                Fail($"AppDeclaration.Email.Smtp.Port is {port}; a port is 1-65535");
        }

        if (declaration.Email is { } email)
        {
            var locales = string.Join(", ", StackMail.Locales);
            if (email.DefaultLocale is { } locale && !StackMail.Locales.Contains(locale))
                Fail($"AppDeclaration.Email.DefaultLocale is `{locale}`; it must be one of [{locales}]");

            foreach (var (key, template) in email.Templates ?? new Dictionary<string, EmailTemplateDeclaration>())
            {
                if (!StackMail.TemplateKeys.Contains(key))
                    Fail($"AppDeclaration.Email.Templates: `{key}` is not a stack mail template; "
                         + $"known keys are [{string.Join(", ", StackMail.TemplateKeys)}]");
                if (template is null || (template.Subject is null && template.Html is null && template.Text is null))
                    Fail($"AppDeclaration.Email.Templates[{key}]: declare at least one of Subject, Html, Text");
                foreach (var (part, value) in new[] { ("Subject", template!.Subject), ("Html", template.Html), ("Text", template.Text) })
                {
                    if (value?.ByLanguage is { } byLanguage
                        && (byLanguage.Count == 0 || byLanguage.Keys.Any(lang => !StackMail.Locales.Contains(lang))))
                    {
                        Fail($"AppDeclaration.Email.Templates[{key}].{part}: a per-language part names languages from [{locales}]");
                    }
                }
            }
        }

        if (declaration.Stores is { } stores)
        {
            // The product maps are checked against the catalogue only when the
            // declaration carries one; otherwise the stored tiers are not known here.
            var tiers = (declaration.Billing?.Tiers ?? []).Select(t => t.Key).ToHashSet(StringComparer.Ordinal);

            void CheckProducts(string store, IDictionary<string, StoreProductsDeclaration>? products)
            {
                foreach (var (tier, product) in products ?? new Dictionary<string, StoreProductsDeclaration>())
                {
                    if (product is null || (product.Monthly is null && product.Yearly is null && product.Once is null))
                        Fail($"AppDeclaration.Stores.{store}.Products[{tier}]: declare at least one of Monthly, Yearly, Once");
                    if (tiers.Count > 0 && !tiers.Contains(tier))
                        Fail($"AppDeclaration.Stores.{store}.Products names tier `{tier}`, which is not one of the declared tiers "
                             + $"[{string.Join(", ", tiers)}]");
                }
            }

            if (stores.Apple is { } apple)
            {
                if (string.IsNullOrWhiteSpace(apple.BundleId)) Fail("AppDeclaration.Stores.Apple.BundleId is required");
                if (string.IsNullOrWhiteSpace(apple.IssuerId)) Fail("AppDeclaration.Stores.Apple.IssuerId is required");
                if (string.IsNullOrWhiteSpace(apple.KeyId)) Fail("AppDeclaration.Stores.Apple.KeyId is required");
                if (apple.Environment is { } environment && environment is not ("production" or "sandbox"))
                    Fail($"AppDeclaration.Stores.Apple.Environment is `{environment}`; it must be production or sandbox");
                CheckProducts("Apple", apple.Products);
            }

            if (stores.Google is { } google)
            {
                if (string.IsNullOrWhiteSpace(google.PackageName)) Fail("AppDeclaration.Stores.Google.PackageName is required");
                CheckProducts("Google", google.Products);
            }
        }

        if (declaration.Licensing?.GraceMonths is { } grace && grace is < 0 or > 60)
            Fail($"AppDeclaration.Licensing.GraceMonths is {grace}; the stack accepts 0–60");

        if (declaration.Gdpr is { } gdpr)
        {
            if (!Uri.TryCreate(gdpr.DeleteUserUrl, UriKind.Absolute, out _))
                Fail($"AppDeclaration.Gdpr.DeleteUserUrl `{gdpr.DeleteUserUrl}` must be an absolute URL");
            if (!Uri.TryCreate(gdpr.ExportUserDataUrl, UriKind.Absolute, out _))
                Fail($"AppDeclaration.Gdpr.ExportUserDataUrl `{gdpr.ExportUserDataUrl}` must be an absolute URL");
            if (gdpr.SuspendUserUrl is { } suspend && !Uri.TryCreate(suspend, UriKind.Absolute, out _))
                Fail($"AppDeclaration.Gdpr.SuspendUserUrl `{suspend}` must be an absolute URL");
            if (gdpr.WebhookSecret is { } secret && secret.Length < 32)
                Fail("AppDeclaration.Gdpr.WebhookSecret must be at least 32 characters, or null to keep the stored one");
        }

        var consentKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var consent in declaration.Consents ?? [])
        {
            if (!IsValidConsentKey(consent.Key))
                Fail($"AppDeclaration.Consents key `{consent.Key}` must be lowercase letters, digits, '-' or '_'");
            if (!consentKeys.Add(consent.Key)) Fail($"AppDeclaration.Consents declares `{consent.Key}` twice");
            if (string.IsNullOrWhiteSpace(consent.Version)) Fail($"AppDeclaration.Consents `{consent.Key}` has no Version");
            if (!Uri.TryCreate(consent.Url, UriKind.Absolute, out _))
                Fail($"AppDeclaration.Consents `{consent.Key}` Url `{consent.Url}` must be an absolute URL");
            if (consent.DocumentUrl is { } document
                && !(Uri.TryCreate(document, UriKind.Absolute, out var parsed)
                     && parsed.Scheme == Uri.UriSchemeHttps && !string.IsNullOrEmpty(parsed.Host)))
            {
                Fail($"AppDeclaration.Consents `{consent.Key}` DocumentUrl `{document}` must be https");
            }
        }

        if (declaration.Legal is { } legal)
        {
            CheckLegalText("Legal.CheckoutWaiver.Subscription", legal.CheckoutWaiver?.Subscription, 1200, false);
            CheckLegalText("Legal.CheckoutWaiver.Payment", legal.CheckoutWaiver?.Payment, 1200, false);
            CheckLegalText("Legal.TermsLine", legal.TermsLine, 1200, true);
            CheckLegalText("Legal.WithdrawalInstructions.Subscription", legal.WithdrawalInstructions?.Subscription, 20_000, false);
            CheckLegalText("Legal.WithdrawalInstructions.Payment", legal.WithdrawalInstructions?.Payment, 20_000, false);
            CheckLegalText("Legal.ModelForm", legal.ModelForm, 20_000, false);
        }

        if (Timeout <= TimeSpan.Zero) Fail("SaasStackRegistrationOptions.Timeout must be positive");
    }

    private static readonly string[] LegalLanguages = ["en", "de", "fr", "es"];

    private static bool IsLegalUrl(string value) =>
        value.StartsWith("https://", StringComparison.Ordinal) && !value.Any(char.IsWhiteSpace)
        && Uri.TryCreate(value, UriKind.Absolute, out _);

    /// <summary>One legal text (order S24): one https URL, or texts per language.</summary>
    private static void LegalFail(string message) => throw new SaasStackException(SaasStackErrorCode.InvalidOptions, message);

    private static void CheckLegalText(string what, TemplatePart? part, int max, bool needsUrl)
    {
        if (part is null) return;
        if (part.ByLanguage is null)
        {
            if (!IsLegalUrl(part.Text ?? ""))
                LegalFail($"AppDeclaration.{what} is a single https URL ({{lang}} = the language), or texts per language");
            return;
        }
        if (part.ByLanguage.Count == 0) LegalFail($"AppDeclaration.{what} names at least one of en, de, fr, es");
        foreach (var (lang, text) in part.ByLanguage)
        {
            if (!LegalLanguages.Contains(lang)) LegalFail($"AppDeclaration.{what}: `{lang}` is not one of en, de, fr, es");
            if (string.IsNullOrWhiteSpace(text)) LegalFail($"AppDeclaration.{what}.{lang} is empty");
            if (IsLegalUrl(text)) continue;
            if (text.Length > max) LegalFail($"AppDeclaration.{what}.{lang} is {text.Length} characters; the stack accepts {max}");
            if (needsUrl && !text.Contains("{url}", StringComparison.Ordinal))
                LegalFail($"AppDeclaration.{what}.{lang} must contain {{url}}, where the link to the terms goes");
        }
    }

    /// <summary>
    /// The platform API's <c>app_id</c> rule: 2–50 chars, lowercase alphanumeric and
    /// hyphens, no leading or trailing hyphen.
    /// </summary>
    /// <summary>A consent key: 1–64 chars, lowercase alphanumeric, hyphen or underscore, not starting with either.</summary>
    internal static bool IsValidConsentKey(string key)
    {
        if (key.Length is < 1 or > 64) return false;
        if (key[0] == '-' || key[0] == '_') return false;
        foreach (var c in key)
        {
            var ok = c is >= 'a' and <= 'z' || c is >= '0' and <= '9' || c == '-' || c == '_';
            if (!ok) return false;
        }
        return true;
    }

    internal static bool IsValidAppId(string appId)
    {
        if (appId.Length is < 2 or > 50) return false;
        if (appId[0] == '-' || appId[^1] == '-') return false;
        foreach (var c in appId)
        {
            var ok = c is >= 'a' and <= 'z' || c is >= '0' and <= '9' || c == '-';
            if (!ok) return false;
        }
        return true;
    }
}
