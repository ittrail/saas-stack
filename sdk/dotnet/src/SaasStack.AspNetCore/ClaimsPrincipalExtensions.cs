using System.Security.Claims;
using System.Text.Json;

namespace SaasStack.AspNetCore;

/// <summary>
/// The claims an app actually reads, off the <see cref="ClaimsPrincipal"/> the
/// OpenIdConnect handler already built.
/// </summary>
/// <remarks>
/// Everything here reads a principal that is already validated. None of it verifies
/// anything — verification is the handler's job, done once, in Microsoft's code.
/// </remarks>
public static class ClaimsPrincipalExtensions
{
    /// <summary>
    /// The identity fields to put in a session or a view model.
    /// </summary>
    /// <exception cref="InvalidOperationException">The principal carries no subject.</exception>
    public static StackUser GetStackUser(this ClaimsPrincipal principal)
    {
        ArgumentNullException.ThrowIfNull(principal);
        var sub = principal.FindFirstValue(ClaimConstants.Subject)
                  ?? principal.FindFirstValue(ClaimTypes.NameIdentifier)
                  ?? throw new InvalidOperationException(
                      "the principal has no `sub` claim; it did not come from a stack sign-in");

        bool? emailVerified = null;
        var rawVerified = principal.FindFirstValue(ClaimConstants.EmailVerified);
        if (bool.TryParse(rawVerified, out var parsed)) emailVerified = parsed;

        return new StackUser(
            Subject: sub,
            Email: principal.FindFirstValue(ClaimConstants.Email) ?? principal.FindFirstValue(ClaimTypes.Email),
            EmailVerified: emailVerified,
            Name: principal.FindFirstValue(ClaimConstants.Name),
            GivenName: principal.FindFirstValue(ClaimConstants.GivenName) ?? principal.FindFirstValue(ClaimTypes.GivenName),
            FamilyName: principal.FindFirstValue(ClaimConstants.FamilyName) ?? principal.FindFirstValue(ClaimTypes.Surname),
            PreferredUsername: principal.FindFirstValue(ClaimConstants.PreferredUsername));
    }

    /// <summary>
    /// The apps this user has ever signed into.
    /// </summary>
    /// <remarks>
    /// <para>
    /// <c>app_access_&lt;appId&gt;</c> is the stack's own marker, stamped on the Keycloak
    /// user by the auth-gateway the first time an authorization-code exchange for that
    /// app succeeds. In shared-realm mode every app's users live in one realm, so this
    /// attribute — not realm membership — is what separates "a user of this app" from
    /// "a user of the stack who has never heard of this app". PayGate, the hosted plan
    /// page and the gateway's own membership middleware all authorise on it.
    /// </para>
    /// <para>
    /// Two cautions, both of which have bitten inside the stack repo:
    /// </para>
    /// <para>
    /// It is <b>presence, not value</b>. The gateway writes the string <c>"1"</c>;
    /// nothing reads it. Do not test the value for truthiness.
    /// </para>
    /// <para>
    /// It IS in the ID token for any app registered through the stack: onboarding puts
    /// a mapper for that app's own <c>app_access_&lt;appId&gt;</c> on the app's own OIDC
    /// client, into the ID token and userinfo, so what an app sees is its OWN access and
    /// nothing about other apps. Two cases still have none — a client created before the
    /// mapper existed (it gains it on the app's next registration), and a user's very
    /// FIRST sign-in to an app, because the gateway stamps the attribute after it has
    /// proxied that token response. In those this returns empty even for a user who
    /// has the attribute — ask the gateway
    /// (<c>GET /api/v1/&lt;appId&gt;/users/&lt;userId&gt;/attributes</c>) instead.
    /// </para>
    /// </remarks>
    public static IReadOnlyList<string> AppAccess(this ClaimsPrincipal principal)
    {
        ArgumentNullException.ThrowIfNull(principal);
        var apps = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var claim in principal.Claims)
        {
            if (claim.Type.StartsWith(SaasStackDefaults.AppAccessClaimPrefix, StringComparison.Ordinal))
            {
                apps.Add(claim.Type[SaasStackDefaults.AppAccessClaimPrefix.Length..]);
            }
        }
        return [.. apps];
    }

    /// <summary>
    /// Whether this user has ever signed into <paramref name="appId"/>. Presence, not value.
    /// </summary>
    public static bool HasAppAccess(this ClaimsPrincipal principal, string appId)
    {
        ArgumentNullException.ThrowIfNull(principal);
        ArgumentException.ThrowIfNullOrWhiteSpace(appId);
        return principal.HasClaim(c =>
            c.Type.Equals(SaasStackDefaults.AppAccessClaimPrefix + appId, StringComparison.Ordinal));
    }

    /// <summary>
    /// The realm roles on the principal, read out of Keycloak's nested
    /// <c>realm_access.roles</c> claim.
    /// </summary>
    /// <remarks>
    /// Keycloak puts realm roles inside a JSON object, which is not a shape ASP.NET
    /// Core's role machinery understands. <see cref="SaasStackAuthOptions.MapRealmRolesToRoleClaims"/>
    /// (on by default) additionally flattens them into ordinary role claims, so
    /// <c>[Authorize(Roles = "…")]</c> and <c>User.IsInRole</c> work; this method reads
    /// them either way.
    /// </remarks>
    public static IReadOnlyList<string> RealmRoles(this ClaimsPrincipal principal)
    {
        ArgumentNullException.ThrowIfNull(principal);
        var raw = principal.FindFirstValue(SaasStackDefaults.RealmAccessClaim);
        return raw is null ? [] : ParseRealmRoles(raw);
    }

    /// <summary>Whether the principal has a given realm role.</summary>
    public static bool HasRealmRole(this ClaimsPrincipal principal, string role)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(role);
        return principal.RealmRoles().Contains(role, StringComparer.Ordinal);
    }

    /// <summary>
    /// Pull the role names out of a serialized <c>realm_access</c> claim value.
    /// </summary>
    /// <remarks>
    /// A claim value is always a string; the handler serializes the nested object back
    /// to JSON to fit it into one. A malformed value is not an error worth throwing over
    /// — a principal with no roles is the safe reading.
    /// </remarks>
    internal static IReadOnlyList<string> ParseRealmRoles(string realmAccessJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(realmAccessJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return [];
            if (!doc.RootElement.TryGetProperty("roles", out var roles)) return [];
            if (roles.ValueKind != JsonValueKind.Array) return [];
            var list = new List<string>(roles.GetArrayLength());
            foreach (var role in roles.EnumerateArray())
            {
                if (role.ValueKind == JsonValueKind.String && role.GetString() is { Length: > 0 } s) list.Add(s);
            }
            return list;
        }
        catch (JsonException)
        {
            return [];
        }
    }
}

/// <summary>
/// The raw OIDC claim names, unmapped.
/// </summary>
/// <remarks>
/// <see cref="SaasStackExtensions"/> turns off .NET's inbound claim-type map, so
/// claims arrive under their protocol names rather than the SOAP-era URIs. These are
/// those names.
/// </remarks>
public static class ClaimConstants
{
    /// <summary><c>sub</c> — the stable user id.</summary>
    public const string Subject = "sub";
    /// <summary><c>email</c>.</summary>
    public const string Email = "email";
    /// <summary><c>email_verified</c>.</summary>
    public const string EmailVerified = "email_verified";
    /// <summary><c>name</c>.</summary>
    public const string Name = "name";
    /// <summary><c>given_name</c>.</summary>
    public const string GivenName = "given_name";
    /// <summary><c>family_name</c>.</summary>
    public const string FamilyName = "family_name";
    /// <summary><c>preferred_username</c>.</summary>
    public const string PreferredUsername = "preferred_username";
    /// <summary><c>locale</c>.</summary>
    public const string Locale = "locale";
}
