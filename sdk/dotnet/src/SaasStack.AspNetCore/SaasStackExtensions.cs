using System.Security.Claims;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using SaasStack.AspNetCore.Registration;

namespace SaasStack.AspNetCore;

/// <summary>
/// Adds sign-in against the IT-Trail SaaS Stack.
/// </summary>
/// <remarks>
/// <para>
/// This does <b>not</b> implement OIDC. ASP.NET Core ships
/// <c>Microsoft.AspNetCore.Authentication.OpenIdConnect</c>, which handles discovery,
/// PKCE, the nonce, JWKS caching, key rotation and full ID-token validation —
/// signature, <c>iss</c>, <c>aud</c>/<c>azp</c>, <c>exp</c>/<c>iat</c>/<c>nbf</c> and
/// the nonce it issued. That is exactly the code where subtle bugs are catastrophic
/// and invisible, and there is no version of it this SDK could write that would be
/// better than the one already in the framework.
/// </para>
/// <para>
/// What this adds is the stack-specific part: the issuer split, the gateway token
/// proxy, the discovery-document issuer check, the claim mapping the realm's tokens
/// need, and defaults that are right for this stack instead of right in general.
/// </para>
/// </remarks>
public static class SaasStackExtensions
{
    /// <summary>
    /// Register cookie + OpenID Connect authentication configured for the stack.
    /// </summary>
    /// <param name="services">The service collection.</param>
    /// <param name="configure">Fills in <see cref="SaasStackAuthOptions"/>.</param>
    /// <returns>The <see cref="AuthenticationBuilder"/>, for further schemes.</returns>
    /// <exception cref="SaasStackException">The options are missing or inconsistent.</exception>
    public static AuthenticationBuilder AddSaasStackAuth(
        this IServiceCollection services,
        Action<SaasStackAuthOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);

        var options = new SaasStackAuthOptions();
        configure(options);
        // Fail at startup, where the message is read, rather than on the first sign-in,
        // where it is a 500 in a redirect the user cannot see.
        options.Validate();

        services.AddSingleton(options);
        services.AddSingleton<SaasStackLinks>();

        return services
            .AddAuthentication(auth =>
            {
                auth.DefaultScheme = SaasStackDefaults.CookieScheme;
                auth.DefaultSignInScheme = SaasStackDefaults.CookieScheme;
                auth.DefaultChallengeScheme = SaasStackDefaults.AuthenticationScheme;
                auth.DefaultSignOutScheme = SaasStackDefaults.AuthenticationScheme;
            })
            .AddCookie(SaasStackDefaults.CookieScheme, cookie => ConfigureCookie(cookie, options))
            .AddOpenIdConnect(SaasStackDefaults.AuthenticationScheme, SaasStackDefaults.DisplayName,
                oidc => ConfigureOpenIdConnect(oidc, options));
    }

    private static void ConfigureCookie(CookieAuthenticationOptions cookie, SaasStackAuthOptions options)
    {
        cookie.Cookie.Name = "saas_stack_session";
        cookie.Cookie.HttpOnly = true;
        cookie.Cookie.SameSite = SameSiteMode.Lax;
        cookie.Cookie.SecurePolicy = options.UsePlainHttp()
            ? CookieSecurePolicy.SameAsRequest
            : CookieSecurePolicy.Always;
        cookie.Cookie.IsEssential = true;
        cookie.SlidingExpiration = true;
        cookie.ExpireTimeSpan = TimeSpan.FromHours(8);
        // A signed-out user hitting an [Authorize] page should be sent to the realm, not
        // to a /Account/Login page this app does not have.
        cookie.LoginPath = "/auth/login";
        cookie.LogoutPath = "/auth/logout";
        cookie.AccessDeniedPath = "/auth/denied";
        options.ConfigureCookie?.Invoke(cookie);
        // Around what the app has set, so neither replaces the other.
        new StackSessionCheck(options).Install(cookie);
    }

    private static void ConfigureOpenIdConnect(OpenIdConnectOptions oidc, SaasStackAuthOptions options)
    {
        // ── The issuer split ──────────────────────────────────────────────────
        //
        // Authority is what the BROWSER sees and what every token's `iss` must equal.
        // MetadataAddress is where THIS PROCESS fetches discovery from. On this stack
        // those are two different hosts, and conflating them is most of the pain of
        // integrating: Keycloak answers with front-channel URLs (authorization, logout)
        // on its public hostname and back-channel URLs (token, JWKS) on the origin it
        // was asked over, so pointing MetadataAddress at the internal address makes
        // both halves come out right from one document.
        oidc.Authority = options.Issuer.TrimEnd('/');
        if (options.MetadataAddress is { } metadata) oidc.MetadataAddress = metadata;
        oidc.RequireHttpsMetadata = options.ResolveRequireHttpsMetadata();

        oidc.ClientId = options.ClientId;
        // Blank is a public client, not a client whose secret is the empty string —
        // which is what a configuration binder produces for an unfilled key, and what
        // the realm would reject as `invalid_client`.
        oidc.ClientSecret = SaasStackAuthOptions.IsSet(options.ClientSecret) ? options.ClientSecret : null;

        // ── The flow ──────────────────────────────────────────────────────────
        oidc.ResponseType = OpenIdConnectResponseType.Code;
        oidc.ResponseMode = OpenIdConnectResponseMode.Query;
        // On by default in this framework; set explicitly because they are the two
        // checks the stack's own hand-rolled implementations both skipped. PKCE binds
        // the CODE to this process; the nonce binds the ID TOKEN to this login.
        oidc.UsePkce = true;
        oidc.ProtocolValidator.RequireNonce = true;
        // `state` is deliberately NOT turned on here. The handler does not delegate the
        // state check to the protocol validator — it round-trips the protected
        // AuthenticationProperties in `state` and binds them to a one-shot correlation
        // cookie, which it verifies itself. Setting ProtocolValidator.RequireStateValidation
        // makes the validator demand a `State` the handler never populates, and every
        // callback dies on IDX21329 with the sign-in looking broken rather than
        // misconfigured. The check is on; this is just not the switch for it.

        oidc.Scope.Clear();
        foreach (var scope in options.Scopes) oidc.Scope.Add(scope);

        oidc.CallbackPath = options.CallbackPath;
        oidc.SignedOutCallbackPath = options.SignedOutCallbackPath;
        oidc.SignedOutRedirectUri = options.SignedOutRedirectUri;
        oidc.SignInScheme = SaasStackDefaults.CookieScheme;
        oidc.SaveTokens = options.SaveTokens;

        // The realm's ID token already carries everything an app reads. Asking userinfo
        // for it is a second round trip per sign-in for no additional claim.
        oidc.GetClaimsFromUserInfoEndpoint = false;

        // ── Claims ────────────────────────────────────────────────────────────
        //
        // Off, so claims keep their protocol names — `sub`, `email`, `app_access_<app>`
        // — instead of being rewritten to SOAP-era URIs. It is what makes the claim
        // helpers here read the same names the other three SDKs do.
        oidc.MapInboundClaims = false;
        oidc.TokenValidationParameters.NameClaimType = ClaimConstants.PreferredUsername;
        oidc.TokenValidationParameters.RoleClaimType = ClaimTypes.Role;
        oidc.TokenValidationParameters.ClockSkew = TimeSpan.FromSeconds(options.ClockSkewSeconds);
        // `iss` is checked against the issuer this app advertises, not merely against
        // whatever the fetched document happened to say.
        oidc.TokenValidationParameters.ValidateIssuer = true;
        oidc.TokenValidationParameters.ValidIssuer = options.Issuer.TrimEnd('/');
        oidc.TokenValidationParameters.ValidateAudience = true;
        oidc.TokenValidationParameters.ValidAudience = options.ClientId;
        oidc.TokenValidationParameters.ValidateLifetime = true;
        // An allow-list, because `none` and `HS*` are both token-forgery shaped: with
        // HS256 accepted, the client secret becomes a signing key. Keycloak signs RS256.
        oidc.TokenValidationParameters.ValidAlgorithms =
            ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"];

        // ── Cookies for the round trip ────────────────────────────────────────
        //
        // The correlation and nonce cookies default to SameSite=None, which a browser
        // discards unless the cookie is also Secure — so on a plain-http dev origin
        // every sign-in dies with "Correlation failed" and no clue why. The whole round
        // trip is a top-level GET navigation, for which Lax is sufficient.
        if (options.UsePlainHttp())
        {
            oidc.CorrelationCookie.SameSite = SameSiteMode.Lax;
            oidc.CorrelationCookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
            oidc.NonceCookie.SameSite = SameSiteMode.Lax;
            oidc.NonceCookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
        }

        // ── Discovery, wrapped ────────────────────────────────────────────────
        oidc.Events.OnMessageReceived = context =>
        {
            InstallConfigurationManager(context.Options, options);
            return Task.CompletedTask;
        };
        oidc.Events.OnRedirectToIdentityProvider = async context =>
        {
            InstallConfigurationManager(context.Options, options);
            // Before the challenge leaves — which is before the pushed authorization
            // request, since the handler builds that from the options AFTER this event
            // returns. A cold-started app has no secret here until registration lands.
            await ApplyDiscoveredClientSecret(context.HttpContext, context.Options).ConfigureAwait(false);
        };

        // ── The secret a cold start does not have yet ─────────────────────────
        //
        // The token request is built fresh per sign-in, so this is the one place a
        // secret discovered after startup can still reach it. Belt and braces with the
        // redirect event above: that one covers PAR, this one covers the exchange even
        // if the process was challenged before the registration landed.
        oidc.Events.OnAuthorizationCodeReceived = async context =>
        {
            var secret = await ResolveClientSecret(
                context.HttpContext.RequestServices, context.Options, context.HttpContext.RequestAborted).ConfigureAwait(false);
            if (secret is { Length: > 0 } && context.TokenEndpointRequest is { } request)
            {
                request.ClientSecret = secret;
            }
        };

        // ── A forged or stale `state` ─────────────────────────────────────────
        //
        // ASP.NET Core's default for a remote failure is to rethrow, which the
        // developer-exception page or the host turns into a 500. But a sign-in link that
        // was tampered with, replayed, or simply left open until its correlation cookie
        // expired is the REQUEST's problem, not the server's — Node, Go and Python all
        // answer 400. The state is rejected either way and no session is created; this
        // is only about the shape of the answer.
        oidc.Events.OnRemoteFailure = context =>
            (options.OnRemoteFailure ?? DefaultRemoteFailure)(context);

        // ── Logout ────────────────────────────────────────────────────────────
        //
        // The handler already sends `id_token_hint` when SaveTokens is on, which is the
        // specified way to name the session and what lets the realm skip its "are you
        // sure" page. Keycloak additionally wants `client_id` when there is no hint, and
        // tolerates both — with neither, it ignores post_logout_redirect_uri and the
        // user is stranded on the realm's own page.
        oidc.Events.OnRedirectToIdentityProviderForSignOut = context =>
        {
            context.ProtocolMessage.ClientId = options.ClientId;
            return Task.CompletedTask;
        };

        if (options.MapRealmRolesToRoleClaims)
        {
            oidc.Events.OnTokenValidated = context =>
            {
                if (context.Principal?.Identity is ClaimsIdentity identity)
                {
                    foreach (var role in context.Principal.RealmRoles())
                    {
                        identity.AddClaim(new Claim(ClaimTypes.Role, role));
                    }
                }
                return Task.CompletedTask;
            };
        }

        // After everything above, so an app can override it.
        options.ConfigureOpenIdConnect?.Invoke(oidc);

        // ── Where the user goes afterwards ────────────────────────────────────
        //
        // The handler redirects to AuthenticationProperties.RedirectUri as it stands,
        // and an app fills that from a link anybody can write. Around the app's own
        // OnTicketReceived, not instead of it: an app that wants to send its users to
        // another site sets context.ReturnUri there, from a list of its own.
        var ticketReceived = oidc.Events.OnTicketReceived;
        oidc.Events.OnTicketReceived = context =>
        {
            if (context.ReturnUri is not null)
            {
                context.ReturnUri = StackUrls.SafeReturnTo(
                    context.ReturnUri,
                    options.AppOrigin(),
                    $"{context.Request.Scheme}://{context.Request.Host}");
            }
            return ticketReceived(context);
        };
    }

    /// <summary>
    /// The client secret to use for this request: the configured one, or the one
    /// self-registration discovered after startup.
    /// </summary>
    /// <remarks>
    /// Returns null when there is neither, which is a public client — PKCE then carries
    /// the whole proof, and the realm's refusal is the clear error rather than an empty
    /// string presented as a credential.
    /// </remarks>
    internal static async Task<string?> ResolveClientSecret(
        IServiceProvider services, OpenIdConnectOptions oidc, CancellationToken cancel)
    {
        if (oidc.ClientSecret is { Length: > 0 }) return oidc.ClientSecret;

        var provider = services.GetService<StackClientSecretProvider>();
        if (provider is null) return null;

        // Waits only while a registration is actually in flight, and only up to one
        // registration attempt. A cold-started app's first sign-in is a little slow; it
        // is not broken, and it does not need a restart.
        return await provider.GetAsync(cancel).ConfigureAwait(false);
    }

    /// <summary>
    /// Fill a discovered secret into the resolved options, so everything the handler
    /// builds from them for the rest of this sign-in carries it.
    /// </summary>
    /// <remarks>
    /// The options instance is the one <c>IOptionsMonitor</c> cached for this scheme, so
    /// this is a write to shared state — deliberately a write-once of an idempotent
    /// value: the secret does not change under a running process, every request would
    /// write the same string, and the alternative (leaving it blank) is a sign-in that
    /// cannot work. It is not a substitute for configuring
    /// <c>SaasStack__ClientSecret</c> once it is known; it is what makes the boot that
    /// FIRST learns it able to sign a user in.
    /// </remarks>
    private static async Task ApplyDiscoveredClientSecret(HttpContext http, OpenIdConnectOptions oidc)
    {
        if (oidc.ClientSecret is { Length: > 0 }) return;
        var secret = await ResolveClientSecret(http.RequestServices, oidc, http.RequestAborted).ConfigureAwait(false);
        if (secret is { Length: > 0 }) oidc.ClientSecret = secret;
    }

    /// <summary>
    /// The SDK's default answer to a failed remote sign-in: 400, with a message a user
    /// can act on.
    /// </summary>
    /// <remarks>
    /// A refusal by the identity provider itself — <c>access_denied</c>, or the auth
    /// gateway declining a user for an app that is closed to new ones — is 403 instead,
    /// because retrying will not help. Both are what the other three SDKs answer.
    /// </remarks>
    internal static async Task DefaultRemoteFailure(RemoteFailureContext context)
    {
        // Take over the response: without this the handler rethrows and the host turns
        // a tampered `state` into a 500.
        context.HandleResponse();

        var refusedByTheIdp = context.Failure is OpenIdConnectProtocolException;
        var (status, message) = refusedByTheIdp
            ? (StatusCodes.Status403Forbidden, "The identity provider refused this sign-in.")
            : (StatusCodes.Status400BadRequest,
               "This sign-in link is stale or was not started here. Start again from the app.");

        context.HttpContext.RequestServices
            .GetService<ILoggerFactory>()?
            .CreateLogger("SaasStack.AspNetCore.SignIn")
            .LogWarning(context.Failure, "saas-stack sign-in did not complete; answering {Status}", status);

        context.Response.StatusCode = status;
        context.Response.ContentType = "text/plain; charset=utf-8";
        await context.Response.WriteAsync(message).ConfigureAwait(false);
    }

    /// <summary>
    /// Wrap whatever configuration manager the handler settled on, once.
    /// </summary>
    /// <remarks>
    /// The handler builds its own manager lazily in <c>InitializeAsync</c> from
    /// <c>MetadataAddress</c> and <c>Backchannel</c>, so wrapping it in the options
    /// callback would either replace a manager that does not exist yet or duplicate the
    /// handler's own construction of it. Wrapping at the first event instead means the
    /// SDK adds its two behaviours to whatever the handler (or the app's own override)
    /// actually built.
    /// </remarks>
    internal static void InstallConfigurationManager(OpenIdConnectOptions oidc, SaasStackAuthOptions options)
    {
        if (oidc.ConfigurationManager is null or StackConfigurationManager) return;
        oidc.ConfigurationManager = new StackConfigurationManager(
            oidc.ConfigurationManager,
            options.Issuer,
            options.GatewayTokenEndpoint);
    }
}
