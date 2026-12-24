using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Http;

namespace SaasStack.AspNetCore;

/// <summary>
/// What an app must tell the SDK to sign users in against the stack.
/// </summary>
/// <remarks>
/// Everything the OpenIdConnect handler can work out for itself — endpoints, keys,
/// PKCE, nonce, token validation — is absent here on purpose. What remains is the
/// stack-specific configuration, and the first two properties are the whole reason
/// this type exists.
/// </remarks>
public sealed class SaasStackAuthOptions
{
    /// <summary>
    /// The issuer as the <b>BROWSER</b> sees it — <c>https://auth.&lt;domain&gt;/realms/&lt;realm&gt;</c>.
    /// </summary>
    /// <remarks>
    /// This is the exact string that must appear in every token's <c>iss</c>, and the
    /// origin the user is redirected to. It becomes the handler's <c>Authority</c> and
    /// its <c>ValidIssuer</c>.
    /// </remarks>
    public string Issuer { get; set; } = "";

    /// <summary>
    /// Where to <b>FETCH</b> discovery from: the auth gateway's,
    /// <c>&lt;gateway&gt;/api/v1/&lt;appId&gt;/.well-known/openid-configuration</c>. Unset,
    /// it follows <see cref="AuthGatewayUrl"/>.
    /// </summary>
    /// <remarks>
    /// <para>
    /// The gateway names itself as the authorization endpoint, which is where the stack
    /// asks for consent, offers the account selector and knows the app. Discovery straight
    /// at Keycloak skips all of it without an error.
    /// </para>
    /// <para>
    /// Inside the stack it always is not: a container reaches Keycloak at
    /// <c>http://keycloak:8080</c> while tokens are issued by the public hostname, and on
    /// a laptop the public hostname may resolve to 127.0.0.1 — i.e. to the app's own
    /// container — so fetching the advertised URL would hang or 404.
    /// </para>
    /// <para>
    /// Keycloak answers discovery with <b>front-channel</b> URLs (authorization, logout)
    /// on its configured public hostname and <b>back-channel</b> URLs (token, JWKS) on the
    /// origin it was asked over, and the gateway asks it over the internal one. So with
    /// <c>http://auth-gateway:3000/…</c> every URL comes out right from one document — the
    /// browser is sent to a hostname it can resolve, and the container fetches keys over an
    /// address it can reach.
    /// </para>
    /// <para>
    /// Getting this wrong is most of the pain of integrating with the stack. The symptom
    /// is not a clear error: it is a sign-in that hangs on token exchange, or a JWKS
    /// fetch that times out on a public URL the container cannot resolve.
    /// </para>
    /// <para>
    /// Accepts either a bare realm origin (<c>http://keycloak:8080/realms/saas-stack</c>)
    /// or a full <c>.well-known/openid-configuration</c> URL; the suffix is appended if
    /// missing. With neither this nor <see cref="AuthGatewayUrl"/>, discovery is the
    /// issuer's own, which is the realm without the gateway.
    /// </para>
    /// </remarks>
    public string? InternalIssuer { get; set; }

    /// <summary>The OIDC client id, from onboarding.</summary>
    public string ClientId { get; set; } = "";

    /// <summary>
    /// The client secret. Omit for a public client — PKCE then carries the whole proof.
    /// </summary>
    public string? ClientSecret { get; set; }

    /// <summary>
    /// The stack's id for this app, which is not necessarily the client id.
    /// </summary>
    /// <remarks>
    /// Needed for <see cref="ClaimsPrincipalExtensions.HasAppAccess"/>, for the plan-page
    /// link, and for routing the code exchange through the gateway. Defaults to
    /// <see cref="ClientId"/> when unset.
    /// </remarks>
    public string? AppId { get; set; }

    /// <summary>
    /// The auth gateway's base URL, e.g. <c>https://auth-gw.saas-stack.&lt;domain&gt;</c>.
    /// </summary>
    /// <remarks>
    /// Set it and the authorization-code exchange is sent to the gateway's proxy
    /// (<c>/api/v1/&lt;appId&gt;/protocol/openid-connect/token</c>) instead of straight to
    /// the realm. That is what makes per-app registration control work: the gateway
    /// refuses a user this app has never seen when <c>acceptNewUsers</c> is false, and
    /// otherwise stamps <c>app_access_&lt;appId&gt;</c>. It proxies the realm's own
    /// response, so the ID token still validates against the realm's keys and nothing
    /// else about the flow changes. Unless <see cref="InternalIssuer"/> says otherwise,
    /// discovery is fetched from the gateway as well, which sends the browser through it.
    /// </remarks>
    public string? AuthGatewayUrl { get; set; }

    /// <summary>
    /// The stack portal's public origin, <c>https://auth.&lt;domain&gt;</c>, for
    /// <c>StackUrls.PlanUrl</c>.
    /// </summary>
    /// <remarks>Defaults to the origin of <see cref="Issuer"/>.</remarks>
    public string? PortalBaseUrl { get; set; }

    /// <summary>
    /// This app's own public base URL, e.g. <c>https://myapp.example.com</c>.
    /// </summary>
    /// <remarks>
    /// Used to build the account console's <c>referrer_uri</c> back-link. Optional; when
    /// unset the helper falls back to the current request's origin.
    /// </remarks>
    public string? AppUrl { get; set; }

    /// <summary>
    /// The callback path. Must be covered by a redirect URI registered for the client.
    /// </summary>
    /// <remarks>
    /// Registered redirect URIs are written once, at onboarding, and a later domain
    /// change does not revisit them — moving the app's URL without updating the client
    /// leaves every sign-in dying on Keycloak's <c>Invalid parameter: redirect_uri</c>
    /// before the app sees anything.
    /// </remarks>
    public PathString CallbackPath { get; set; } = SaasStackDefaults.CallbackPath;

    /// <summary>Where the realm sends the browser back after an RP-initiated logout.</summary>
    public PathString SignedOutCallbackPath { get; set; } = SaasStackDefaults.SignedOutCallbackPath;

    /// <summary>Where the user lands in this app after sign-out completes. Default <c>/</c>.</summary>
    public string SignedOutRedirectUri { get; set; } = "/";

    /// <summary>
    /// Scopes to request. Defaults to <c>openid profile email</c>, which is what the
    /// stack expects; add to it rather than replacing it.
    /// </summary>
    public IList<string> Scopes { get; } = [.. SaasStackDefaults.Scopes];

    /// <summary>
    /// Flatten Keycloak's <c>realm_access.roles</c> into ordinary role claims, so
    /// <c>[Authorize(Roles = "…")]</c> and <c>User.IsInRole</c> work. Default true.
    /// </summary>
    public bool MapRealmRolesToRoleClaims { get; set; } = true;

    /// <summary>
    /// Keep the access, refresh and ID tokens in the auth properties. Default true.
    /// </summary>
    /// <remarks>
    /// The access token is what PayGate calls want, and the ID token is the logout hint
    /// that lets the realm skip its "are you sure" page. Turn it off only if the session
    /// cookie's size is a problem.
    /// </remarks>
    public bool SaveTokens { get; set; } = true;

    /// <summary>
    /// Ask the realm again while a session is used, and end it when the realm has. Default
    /// true.
    /// </summary>
    /// <remarks>
    /// <para>
    /// When the access token has ended, five minutes by the realm's default, the next
    /// request exchanges the refresh token. A person who was suspended or deleted, or who
    /// signed out elsewhere, is signed out here with it; realm roles and
    /// <c>app_access_*</c> markers that were taken away leave the principal; and
    /// <c>GetTokenAsync("access_token")</c> gives a token that can be used.
    /// </para>
    /// <para>
    /// It costs one request to the token endpoint per active session and five minutes,
    /// shared by all requests that arrive meanwhile. A session that is not used costs
    /// nothing, and ends with the realm's own idle time (30 minutes by default): the next
    /// request then leads to a new sign-in. A timeout, a rate limit or an error is no
    /// refusal: the session goes on and is checked again after 30 seconds, for at most an
    /// hour.
    /// </para>
    /// <para>
    /// It needs <see cref="SaveTokens"/>. Without the tokens only
    /// <see cref="SessionLifetime"/> applies.
    /// </para>
    /// </remarks>
    public bool RefreshSession { get; set; } = true;

    /// <summary>
    /// How long after the sign-in a session ends, however much it is used. Default 10
    /// hours, which is how long the realm keeps its own.
    /// </summary>
    public TimeSpan SessionLifetime { get; set; } = TimeSpan.FromHours(10);

    /// <summary>
    /// Require HTTPS for the metadata address.
    /// </summary>
    /// <remarks>
    /// Null means "decide from the address": an <c>http://</c> internal address inside a
    /// container network or on <c>localhost</c> is normal and turns this off, anything
    /// else leaves it on. Set it explicitly to <c>false</c> only for a development stack.
    /// </remarks>
    public bool? RequireHttpsMetadata { get; set; }

    /// <summary>Seconds of tolerance on <c>exp</c>/<c>iat</c>/<c>nbf</c>. Default 60.</summary>
    public int ClockSkewSeconds { get; set; } = 60;

    /// <summary>
    /// Relax the session, correlation and nonce cookies so they survive a plain-http
    /// origin.
    /// </summary>
    /// <remarks>
    /// <para>
    /// The correlation and nonce cookies default to <c>SameSite=None</c>, which a
    /// browser discards unless the cookie is also <c>Secure</c>. On an <c>http://</c>
    /// dev origin that means every sign-in fails on the callback with "Correlation
    /// failed" and nothing in the log explaining why. The sign-in round trip is a
    /// top-level GET navigation, for which <c>SameSite=Lax</c> is sufficient.
    /// </para>
    /// <para>
    /// Null means "decide from <see cref="AppUrl"/>": an <c>http://</c> app URL turns it
    /// on. It is a development accommodation — never set it true for an app served over
    /// HTTPS.
    /// </para>
    /// </remarks>
    public bool? AllowHttpCookies { get; set; }

    /// <summary>
    /// A hook to reach the underlying <see cref="OpenIdConnectOptions"/> after the SDK
    /// has configured it.
    /// </summary>
    /// <remarks>
    /// The escape hatch, and the reason wrapping Microsoft's handler costs an app
    /// nothing: anything this SDK does not model is still one lambda away. It runs after
    /// every default set here, so it wins over them. One thing stays whatever the hook
    /// does: before <c>OnTicketReceived</c> runs, the address to go to after the sign-in is
    /// reduced to a path of this app (<see cref="StackUrls.SafeReturnTo"/>). Set
    /// <c>context.ReturnUri</c> in that event to send a user somewhere else.
    /// </remarks>
    public Action<OpenIdConnectOptions>? ConfigureOpenIdConnect { get; set; }

    /// <summary>
    /// What to answer when a sign-in comes back broken — a forged, replayed or expired
    /// <c>state</c>, a missing correlation cookie, or a refusal by the identity provider.
    /// </summary>
    /// <remarks>
    /// <para>
    /// Unset, the SDK answers <b>400</b> with a short message ("this sign-in link is
    /// stale"), and <b>403</b> when the identity provider itself refused. ASP.NET Core's
    /// own default is to rethrow, which the host renders as a 500 — a wrong shape for
    /// what is a bad request. The state is rejected and no session is created either
    /// way; only the answer differs.
    /// </para>
    /// <para>
    /// Set it to render your own page, or to redirect. Call
    /// <c>context.HandleResponse()</c> if you write the response yourself, or
    /// <c>context.SkipHandler()</c> to let the pipeline continue; doing neither restores
    /// the rethrow.
    /// </para>
    /// </remarks>
    public Func<RemoteFailureContext, Task>? OnRemoteFailure { get; set; }

    /// <summary>
    /// A hook to reach the cookie options that hold the session.
    /// </summary>
    /// <remarks>
    /// The check of <see cref="RefreshSession"/> and <see cref="SessionLifetime"/> goes
    /// around the <c>OnValidatePrincipal</c> and <c>OnSigningIn</c> set here. Set those,
    /// not <c>EventsType</c>, which replaces every event including the check.
    /// </remarks>
    public Action<Microsoft.AspNetCore.Authentication.Cookies.CookieAuthenticationOptions>? ConfigureCookie { get; set; }

    /// <summary>The app id to use, falling back to the client id.</summary>
    public string EffectiveAppId => string.IsNullOrWhiteSpace(AppId) ? ClientId : AppId;

    /// <summary>
    /// The full discovery URL to fetch, or null to let the handler derive it from
    /// <see cref="Issuer"/>.
    /// </summary>
    public string? MetadataAddress =>
        NormalizeMetadataAddress(IsSet(InternalIssuer) ? InternalIssuer : GatewayBase());

    /// <summary>
    /// The gateway's token-proxy endpoint for this app, or null when the exchange goes
    /// straight to the realm. An app that names the gateway only as its
    /// <see cref="InternalIssuer"/> sends the code there too.
    /// </summary>
    public string? GatewayTokenEndpoint =>
        GatewayBase() is { } gateway ? gateway + "/protocol/openid-connect/token" : null;

    /// <summary>This app's base address at the gateway, however the gateway was named.</summary>
    private string? GatewayBase()
    {
        if (IsSet(AuthGatewayUrl))
            return $"{AuthGatewayUrl!.TrimEnd('/')}/api/v1/{Uri.EscapeDataString(EffectiveAppId)}";
        var discovery = NormalizeMetadataAddress(InternalIssuer);
        if (discovery is null) return null;
        var address = discovery[..^WellKnownPath.Length];
        return Regex.IsMatch(address, "/api/v1/[^/]+$") ? address : null;
    }

    /// <summary>The portal origin to link plan pages at.</summary>
    public string EffectivePortalBaseUrl =>
        string.IsNullOrWhiteSpace(PortalBaseUrl) ? IssuerOrigin() : PortalBaseUrl.TrimEnd('/');

    /// <summary>
    /// Accept either a realm URL or an already-complete discovery URL, and return the
    /// discovery URL. Saves every caller from remembering the suffix.
    /// </summary>
    internal static string? NormalizeMetadataAddress(string? internalIssuer)
    {
        if (string.IsNullOrWhiteSpace(internalIssuer)) return null;
        var trimmed = internalIssuer.Trim().TrimEnd('/');
        return trimmed.EndsWith(WellKnownPath, StringComparison.OrdinalIgnoreCase) ? trimmed : trimmed + WellKnownPath;
    }

    private const string WellKnownPath = "/.well-known/openid-configuration";

    /// <summary>The scheme and authority of <see cref="AppUrl"/>, or null when it is unset.</summary>
    internal string? AppOrigin() =>
        Uri.TryCreate(AppUrl, UriKind.Absolute, out var uri) ? uri.GetLeftPart(UriPartial.Authority) : null;

    /// <summary>The scheme and authority of <see cref="Issuer"/>, without the realm path.</summary>
    internal string IssuerOrigin()
    {
        return Uri.TryCreate(Issuer, UriKind.Absolute, out var uri)
            ? uri.GetLeftPart(UriPartial.Authority)
            : Issuer.TrimEnd('/');
    }

    /// <summary>
    /// Fail fast on the configuration mistakes that otherwise surface as a broken
    /// sign-in rather than a broken startup.
    /// </summary>
    /// <exception cref="SaasStackException">An option is missing or inconsistent.</exception>
    public void Validate()
    {
        void Fail(string message) => throw new SaasStackException(SaasStackErrorCode.InvalidOptions, message);

        if (string.IsNullOrWhiteSpace(Issuer)) Fail("SaasStackAuthOptions.Issuer is required");
        if (string.IsNullOrWhiteSpace(ClientId)) Fail("SaasStackAuthOptions.ClientId is required");

        if (!Uri.TryCreate(Issuer, UriKind.Absolute, out var issuerUri))
            Fail($"SaasStackAuthOptions.Issuer must be an absolute URL, got `{Issuer}`");
        else if (issuerUri.Scheme is not ("http" or "https"))
            Fail($"SaasStackAuthOptions.Issuer must be http or https, got `{issuerUri.Scheme}`");

        // The realm path is part of the issuer. Pointing this at the Keycloak root is a
        // common first mistake and produces a discovery 404 with no explanation.
        if (Issuer.TrimEnd('/').EndsWith("/realms", StringComparison.OrdinalIgnoreCase)
            || (issuerUri is not null && issuerUri.AbsolutePath.Trim('/').Length == 0))
        {
            Fail($"SaasStackAuthOptions.Issuer must include the realm, e.g. `{Issuer.TrimEnd('/')}/realms/<realm>`");
        }

        // Empty is unset, not invalid. Configuration binders hand back "" for a key that
        // is present but blank — which is how an appsettings.json documenting an
        // optional setting looks — and refusing to start on that would make the
        // optional settings mandatory.
        if (IsSet(InternalIssuer) && !Uri.TryCreate(MetadataAddress, UriKind.Absolute, out _))
            Fail($"SaasStackAuthOptions.InternalIssuer must be an absolute URL, got `{InternalIssuer}`");

        if (IsSet(AuthGatewayUrl) && !Uri.TryCreate(AuthGatewayUrl, UriKind.Absolute, out _))
            Fail($"SaasStackAuthOptions.AuthGatewayUrl must be an absolute URL, got `{AuthGatewayUrl}`");

        if (IsSet(PortalBaseUrl) && !Uri.TryCreate(PortalBaseUrl, UriKind.Absolute, out _))
            Fail($"SaasStackAuthOptions.PortalBaseUrl must be an absolute URL, got `{PortalBaseUrl}`");

        if (IsSet(AppUrl) && !Uri.TryCreate(AppUrl, UriKind.Absolute, out _))
            Fail($"SaasStackAuthOptions.AppUrl must be an absolute URL, got `{AppUrl}`");

        if (!CallbackPath.HasValue || !CallbackPath.Value!.StartsWith('/'))
            Fail("SaasStackAuthOptions.CallbackPath must be a rooted path, e.g. `/auth/callback`");

        if (!Scopes.Contains("openid", StringComparer.Ordinal))
            Fail("SaasStackAuthOptions.Scopes must contain `openid`, or the realm issues no ID token");

        if (SessionLifetime <= TimeSpan.Zero) Fail("SaasStackAuthOptions.SessionLifetime must be longer than zero");

        if (ClockSkewSeconds < 0) Fail("SaasStackAuthOptions.ClockSkewSeconds cannot be negative");
    }

    /// <summary>
    /// Whether HTTPS should be required for the metadata address, applying the
    /// "decide from the address" default.
    /// </summary>
    /// <summary>
    /// Whether an optional setting was actually supplied. Empty and whitespace count as
    /// unset, because a configuration binder produces them for a blank key.
    /// </summary>
    internal static bool IsSet(string? value) => !string.IsNullOrWhiteSpace(value);

    /// <summary>
    /// Whether the cookies must tolerate a plain-http origin, applying the
    /// "decide from <see cref="AppUrl"/>" default.
    /// </summary>
    internal bool UsePlainHttp()
    {
        if (AllowHttpCookies is bool explicitly) return explicitly;
        return AppUrl?.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ?? false;
    }

    internal bool ResolveRequireHttpsMetadata()
    {
        if (RequireHttpsMetadata is bool explicitly) return explicitly;
        var address = MetadataAddress ?? Issuer;
        return !address.StartsWith("http://", StringComparison.OrdinalIgnoreCase);
    }
}
