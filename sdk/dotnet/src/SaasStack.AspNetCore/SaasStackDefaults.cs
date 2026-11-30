namespace SaasStack.AspNetCore;

/// <summary>
/// The constants the stack agrees on, in one place so an app never types them.
/// </summary>
public static class SaasStackDefaults
{
    /// <summary>The authentication scheme <c>AddSaasStackAuth</c> registers for the OIDC handler.</summary>
    public const string AuthenticationScheme = "SaasStack";

    /// <summary>The cookie scheme that holds the signed-in session.</summary>
    public const string CookieScheme = "SaasStack.Cookies";

    /// <summary>Human-readable name for the scheme, shown by <c>GetAllSchemes</c> and login pickers.</summary>
    public const string DisplayName = "SaaS Stack";

    /// <summary>
    /// The scopes the stack expects. <c>openid</c> is what makes it OIDC at all;
    /// <c>profile</c> and <c>email</c> are what fill the claims an app puts in its session.
    /// </summary>
    public static readonly string[] Scopes = ["openid", "profile", "email"];

    /// <summary>
    /// The prefix of the stack's own per-app marker attribute, <c>app_access_&lt;appId&gt;</c>.
    /// </summary>
    public const string AppAccessClaimPrefix = "app_access_";

    /// <summary>The Keycloak claim holding realm roles: <c>{"realm_access":{"roles":[…]}}</c>.</summary>
    public const string RealmAccessClaim = "realm_access";

    /// <summary>The default callback path. Must match a redirect URI registered for the client.</summary>
    public const string CallbackPath = "/auth/callback";

    /// <summary>The default path the user lands on after an RP-initiated logout completes.</summary>
    public const string SignedOutCallbackPath = "/auth/signed-out";
}
