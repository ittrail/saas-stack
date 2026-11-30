namespace SaasStack.AspNetCore;

/// <summary>
/// The stack-hosted links, already filled in from this app's options.
/// </summary>
/// <remarks>
/// Registered as a singleton by <c>AddSaasStackAuth</c>. It is
/// <see cref="StackUrls"/> with the issuer, client id, app id and portal origin
/// supplied — the difference between a helper and a helper an app can actually call
/// from a view without threading configuration through it.
/// </remarks>
public sealed class SaasStackLinks
{
    private readonly SaasStackAuthOptions _options;

    /// <summary>Create the helper.</summary>
    public SaasStackLinks(SaasStackAuthOptions options)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
    }

    /// <summary>
    /// The account console — password, sessions and devices, second factors, linked
    /// identity providers, personal data, export and account deletion.
    /// </summary>
    /// <param name="locale">Optional UI locale.</param>
    /// <remarks>
    /// The <c>referrer</c> pair is filled in automatically, which is what draws the
    /// "Back to &lt;app&gt;" link and picks up this app's branding. Keycloak silently
    /// drops <c>referrer_uri</c> unless it matches a registered redirect URI, so a
    /// missing back-link means <see cref="SaasStackAuthOptions.AppUrl"/> is not covered
    /// by what the client was onboarded with.
    /// </remarks>
    public string AccountUrl(string? locale = null) => StackUrls.AccountUrl(_options.Issuer, new AccountUrlOptions
    {
        Referrer = _options.ClientId,
        ReferrerUri = _options.AppUrl,
        Locale = locale,
    });

    /// <summary>
    /// The hosted manage-my-plan page: current plan, the plans it could move to, the
    /// change, the cancel, invoices and credit balance.
    /// </summary>
    /// <param name="locale">Optional UI locale.</param>
    public string PlanUrl(string? locale = null) =>
        StackUrls.PlanUrl(_options.EffectivePortalBaseUrl, _options.EffectiveAppId, locale);

    /// <summary>
    /// The public cancellation page for this app (§ 312k BGB) — the footer's "Verträge
    /// hier kündigen" / "Cancel contracts here". No sign-in.
    /// </summary>
    /// <param name="lang"><c>en</c>, <c>de</c>, <c>fr</c> or <c>es</c>; left off, the page negotiates.</param>
    public string CancelUrl(string? lang = null) =>
        StackUrls.CancelUrl(_options.EffectivePortalBaseUrl, _options.EffectiveAppId, lang);

    /// <summary>
    /// Straight to deleting the account (App Store rule 5.1.1(v)) — the stack's cross-app
    /// erasure, naming this app and returning to it.
    /// </summary>
    /// <param name="lang"><c>en</c>, <c>de</c>, <c>fr</c> or <c>es</c>; left off, the page negotiates.</param>
    public string DeleteAccountUrl(string? lang = null) =>
        StackUrls.DeleteAccountUrl(_options.EffectivePortalBaseUrl, _options.EffectiveAppId, lang);
}
