using System.Text;

namespace SaasStack.AspNetCore;

/// <summary>
/// Options for <see cref="StackUrls.AccountUrl(string, AccountUrlOptions?)"/>.
/// </summary>
public sealed class AccountUrlOptions
{
    /// <summary>
    /// The client id of the app sending the user. Keycloak's own convention: the
    /// Account Console renders a "Back to &lt;app&gt;" link from it, and the stack's
    /// <c>saas-stack</c> account theme reads it to brand the page for that app.
    /// </summary>
    public string? Referrer { get; set; }

    /// <summary>
    /// Where "Back to &lt;app&gt;" goes. Keycloak DROPS this unless it matches one of
    /// that client's registered redirect URIs — a silently missing back-link is
    /// almost always a redirect URI that does not cover it.
    /// </summary>
    public string? ReferrerUri { get; set; }

    /// <summary>e.g. <c>de</c>. Left off, the console follows the user's own preference.</summary>
    public string? Locale { get; set; }
}

/// <summary>
/// The stack-hosted surfaces an app links to instead of building.
/// </summary>
/// <remarks>
/// None is authentication, but they are the reason an app can stop at authentication:
/// once a user is signed in, "manage my account", "manage my plan", "cancel my contract"
/// and "delete my account" are links, not screens.
/// </remarks>
public static class StackUrls
{
    /// <summary>
    /// Keycloak's Account Console for a realm — password, sessions and devices,
    /// second factors, linked identity providers, personal data, data export and
    /// account deletion. No app builds any of it.
    /// </summary>
    /// <param name="issuer">The realm issuer, <c>https://auth.&lt;domain&gt;/realms/&lt;realm&gt;</c>.</param>
    /// <param name="options">Referrer and locale.</param>
    public static string AccountUrl(string issuer, AccountUrlOptions? options = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(issuer);
        var query = new QueryBuilder();
        query.Add("referrer", options?.Referrer);
        query.Add("referrer_uri", options?.ReferrerUri);
        // Keycloak's locale parameter is `kc_locale`, not `locale`, on the console.
        query.Add("kc_locale", options?.Locale);
        return $"{issuer.TrimEnd('/')}/account/{query}";
    }

    /// <summary>
    /// The stack's hosted manage-my-plan page for one app: current plan, the plans it
    /// could move to, the change, the cancel, invoices and credit balance.
    /// </summary>
    /// <param name="portalBaseUrl">The stack portal's public origin, <c>https://auth.&lt;domain&gt;</c>.</param>
    /// <param name="appId">The app id the plan belongs to.</param>
    /// <param name="locale">Optional UI locale, e.g. <c>de</c>.</param>
    public static string PlanUrl(string portalBaseUrl, string appId, string? locale = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(portalBaseUrl);
        ArgumentException.ThrowIfNullOrWhiteSpace(appId);
        var query = new QueryBuilder();
        query.Add("locale", locale);
        return $"{portalBaseUrl.TrimEnd('/')}/apps/{Uri.EscapeDataString(appId)}/plan{query}";
    }

    /// <summary>
    /// The stack's public cancellation page for one app (§ 312k BGB): no sign-in, in
    /// English, German, French and Spanish.
    /// </summary>
    /// <remarks>
    /// Put it in the app's footer as "Verträge hier kündigen" / "Cancel contracts here" —
    /// German law asks for exactly that label on a button or link that is always reachable.
    /// </remarks>
    /// <param name="portalBaseUrl">The stack portal's public origin, <c>https://auth.&lt;domain&gt;</c>.</param>
    /// <param name="appId">The app whose contracts the page cancels.</param>
    /// <param name="lang"><c>en</c>, <c>de</c>, <c>fr</c> or <c>es</c>; left off, the page negotiates.</param>
    public static string CancelUrl(string portalBaseUrl, string appId, string? lang = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(portalBaseUrl);
        ArgumentException.ThrowIfNullOrWhiteSpace(appId);
        var query = new QueryBuilder();
        query.Add("lang", lang);
        return $"{portalBaseUrl.TrimEnd('/')}/apps/{Uri.EscapeDataString(appId)}/cancel{query}";
    }

    /// <summary>
    /// Straight to deleting the account (App Store rule 5.1.1(v): an app that lets people
    /// sign up must let them start deleting the account from inside it).
    /// </summary>
    /// <remarks>
    /// It is the stack's own deletion page, not Keycloak's <c>delete_account</c> action:
    /// the stack's deletion is the cross-app erasure — every app the person uses is asked
    /// to delete first, billing records are erased, then the identity — where Keycloak's
    /// would delete the sign-in alone and leave the data behind. A signed-out visitor signs
    /// in first and lands back on it.
    /// </remarks>
    /// <param name="portalBaseUrl">The stack portal's public origin, <c>https://auth.&lt;domain&gt;</c>.</param>
    /// <param name="appId">The app sending the person, which the page names and returns to.</param>
    /// <param name="lang"><c>en</c>, <c>de</c>, <c>fr</c> or <c>es</c>; left off, the page negotiates.</param>
    public static string DeleteAccountUrl(string portalBaseUrl, string? appId = null, string? lang = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(portalBaseUrl);
        var query = new QueryBuilder();
        query.Add("app", appId);
        query.Add("lang", lang);
        return $"{portalBaseUrl.TrimEnd('/')}/account/delete{query}";
    }

    /// <summary>
    /// Builds a query string that is empty — not a bare <c>?</c> — when nothing was added,
    /// so the URLs compare equal to the ones the other SDKs produce.
    /// </summary>
    private sealed class QueryBuilder
    {
        private readonly StringBuilder _sb = new();

        public void Add(string key, string? value)
        {
            if (string.IsNullOrEmpty(value)) return;
            _sb.Append(_sb.Length == 0 ? '?' : '&')
               .Append(Uri.EscapeDataString(key))
               .Append('=')
               .Append(Uri.EscapeDataString(value));
        }

        public override string ToString() => _sb.ToString();
    }
}
