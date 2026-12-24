using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

namespace SaasStack.AspNetCore;

/// <summary>
/// Asks the realm, while a session is used, whether the person may still be signed in.
/// </summary>
/// <remarks>
/// <para>
/// The session is a cookie that holds the whole principal, so on its own it would go on
/// for as long as it is used, whatever happens to the account. The stack has no way to
/// call the app and end it, so the app asks: when the access token has ended (five
/// minutes, by the realm's default) the next request exchanges the refresh token. The
/// realm answers <c>invalid_grant</c> for a session it has ended, which is what a
/// sign-out, a suspension, a deleted account and "sign out everywhere" come to.
/// </para>
/// <para>
/// No answer is not a refusal. A timeout, a rate limit or an error at the realm leaves
/// the session as it is, and the next request after <see cref="RetryAfter"/> asks again.
/// A session that could not be checked for <see cref="Grace"/> ends.
/// </para>
/// </remarks>
internal sealed class StackSessionCheck(SaasStackAuthOptions options)
{
    /// <summary>Where the time of the sign-in is kept: renewing a cookie resets its own.</summary>
    internal const string SignedInAt = ".saas_stack.signed_in_at";

    /// <summary>Renew a little early, so that a token the app sends on has some life left.</summary>
    internal static readonly TimeSpan Early = TimeSpan.FromSeconds(30);

    /// <summary>How long one request may wait for the realm.</summary>
    internal static readonly TimeSpan Timeout = TimeSpan.FromSeconds(10);

    /// <summary>How long to leave the realm alone after it gave no answer.</summary>
    internal static readonly TimeSpan RetryAfter = TimeSpan.FromSeconds(30);

    /// <summary>How long after the end of the access token a session lives on unchecked.</summary>
    internal static readonly TimeSpan Grace = TimeSpan.FromHours(1);

    /// <summary>
    /// The latest answer for each refresh token. A page brings many requests with the
    /// same cookie, and those already under way still carry the old one: they share one
    /// exchange.
    /// </summary>
    private readonly ConcurrentDictionary<string, Lazy<Task<Answer>>> _answers = new(StringComparer.Ordinal);

    /// <param name="KeepUntil">Until when this answer stands for the same refresh token.</param>
    /// <param name="SessionIsOver">The realm refused.</param>
    /// <param name="Tokens">What it gave instead, or null when there was no answer.</param>
    /// <param name="Identity">The new ID token, validated.</param>
    private sealed record Answer(
        DateTimeOffset KeepUntil,
        bool SessionIsOver = false,
        IReadOnlyDictionary<string, string>? Tokens = null,
        ClaimsIdentity? Identity = null);

    /// <summary>Put the check around the app's own cookie events.</summary>
    internal void Install(CookieAuthenticationOptions cookie)
    {
        var signingIn = cookie.Events.OnSigningIn;
        cookie.Events.OnSigningIn = context =>
        {
            context.Properties.Items.TryAdd(SignedInAt, Format(Now(context.Options)));
            return signingIn(context);
        };

        var validatePrincipal = cookie.Events.OnValidatePrincipal;
        cookie.Events.OnValidatePrincipal = async context =>
        {
            await CheckAsync(context).ConfigureAwait(false);
            if (context.Principal is not null) await validatePrincipal(context).ConfigureAwait(false);
        };
    }

    private async Task CheckAsync(CookieValidatePrincipalContext context)
    {
        var properties = context.Properties;
        var now = Now(context.Options);

        if (Parse(properties.Items.TryGetValue(SignedInAt, out var at) ? at : null) is not { } signedInAt)
        {
            // A cookie from before this check existed: the clock starts at its last renewal.
            signedInAt = properties.IssuedUtc ?? now;
            properties.Items[SignedInAt] = Format(signedInAt);
            Renew(context, now);
        }
        if (now - signedInAt >= options.SessionLifetime)
        {
            await EndAsync(context, "it has reached SessionLifetime").ConfigureAwait(false);
            return;
        }

        if (!options.RefreshSession
            || properties.GetTokenValue(OpenIdConnectParameterNames.RefreshToken) is not { Length: > 0 } refreshToken)
        {
            return;
        }
        var expiresAt = Parse(properties.GetTokenValue("expires_at")) ?? properties.IssuedUtc ?? now;
        if (now < expiresAt - Early) return;

        var answer = await AskOnceAsync(context.HttpContext.RequestServices, refreshToken, now).ConfigureAwait(false);
        if (answer.SessionIsOver)
        {
            await EndAsync(context, "the realm has ended it").ConfigureAwait(false);
        }
        else if (answer.Tokens is null)
        {
            if (now - expiresAt >= Grace)
            {
                await EndAsync(context, "the realm could not be asked for too long").ConfigureAwait(false);
            }
        }
        else if (answer.Identity is { } identity && !SamePerson(identity, context.Principal!))
        {
            await EndAsync(context, "the realm answered for somebody else").ConfigureAwait(false);
        }
        else
        {
            if (answer.Identity is not null)
            {
                TakeAway(context.Principal!, properties.GetTokenValue(OpenIdConnectParameterNames.IdToken), answer.Identity);
            }
            var tokens = properties.GetTokens().Where(t => !answer.Tokens.ContainsKey(t.Name)).ToList();
            tokens.AddRange(answer.Tokens.Select(t => new AuthenticationToken { Name = t.Key, Value = t.Value }));
            properties.StoreTokens(tokens);
            Renew(context, now);
        }
    }

    private async Task<Answer> AskOnceAsync(IServiceProvider services, string refreshToken, DateTimeOffset now)
    {
        foreach (var (old, answer) in _answers)
        {
            if (answer.Value is { IsCompletedSuccessfully: true } done && done.Result.KeepUntil <= now)
            {
                _answers.TryRemove(old, out _);
            }
        }
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(refreshToken)));
        return await _answers
            .GetOrAdd(key, _ => new Lazy<Task<Answer>>(() => AskAsync(services, refreshToken, now)))
            .Value.ConfigureAwait(false);
    }

    /// <summary>Exchange the refresh token. Never throws: no answer is an answer, too.</summary>
    private async Task<Answer> AskAsync(IServiceProvider services, string refreshToken, DateTimeOffset now)
    {
        try
        {
            // Not the request's own token: other requests wait for the same answer.
            using var timeout = new CancellationTokenSource(Timeout);
            var oidc = services.GetRequiredService<IOptionsMonitor<OpenIdConnectOptions>>()
                .Get(SaasStackDefaults.AuthenticationScheme);
            SaasStackExtensions.InstallConfigurationManager(oidc, options);
            var configuration = await oidc.ConfigurationManager!.GetConfigurationAsync(timeout.Token).ConfigureAwait(false);

            var form = new Dictionary<string, string>
            {
                [OpenIdConnectParameterNames.GrantType] = OpenIdConnectGrantTypes.RefreshToken,
                [OpenIdConnectParameterNames.RefreshToken] = refreshToken,
                [OpenIdConnectParameterNames.ClientId] = oidc.ClientId!,
            };
            var secret = await SaasStackExtensions.ResolveClientSecret(services, oidc, timeout.Token).ConfigureAwait(false);
            if (secret is { Length: > 0 }) form[OpenIdConnectParameterNames.ClientSecret] = secret;

            using var content = new FormUrlEncodedContent(form);
            using var response = await oidc.Backchannel
                .PostAsync(configuration.TokenEndpoint, content, timeout.Token).ConfigureAwait(false);
            var body = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false);
            // The one answer that means it. Anything else is about the app or the
            // realm, not about this person.
            if (!response.IsSuccessStatusCode && ErrorIn(body) == "invalid_grant")
            {
                return new Answer(now + Grace, SessionIsOver: true);
            }
            response.EnsureSuccessStatusCode();

            var message = new OpenIdConnectMessage(body);
            var lifetime = int.TryParse(message.ExpiresIn, NumberStyles.None, CultureInfo.InvariantCulture, out var seconds)
                ? TimeSpan.FromSeconds(seconds)
                : TimeSpan.FromMinutes(5);
            var tokens = new Dictionary<string, string>
            {
                [OpenIdConnectParameterNames.AccessToken] = message.AccessToken
                    ?? throw new InvalidOperationException("the token response carries no access token"),
                [OpenIdConnectParameterNames.RefreshToken] = message.RefreshToken ?? refreshToken,
                ["expires_at"] = Format(now + lifetime),
            };
            ClaimsIdentity? identity = null;
            if (message.IdToken is { Length: > 0 } idToken)
            {
                var parameters = oidc.TokenValidationParameters.Clone();
                parameters.IssuerSigningKeys = [.. parameters.IssuerSigningKeys ?? [], .. configuration.SigningKeys];
                var validated = await oidc.TokenHandler.ValidateTokenAsync(idToken, parameters).ConfigureAwait(false);
                if (!validated.IsValid)
                {
                    oidc.ConfigurationManager.RequestRefresh(); // the keys may be new
                    throw validated.Exception;
                }
                identity = validated.ClaimsIdentity;
                tokens[OpenIdConnectParameterNames.IdToken] = idToken;
            }
            return new Answer(now + lifetime - Early, Tokens: tokens, Identity: identity);
        }
        catch (Exception ex)
        {
            Logger(services)?.LogWarning(
                "saas-stack could not check a session with the realm, asking again in {Seconds} s: {Reason}",
                RetryAfter.TotalSeconds, ex.Message);
            return new Answer(now + RetryAfter);
        }
    }

    /// <summary>
    /// Take the realm roles and <c>app_access_*</c> markers off the principal that the
    /// realm no longer gives.
    /// </summary>
    /// <remarks>
    /// Only off. What a sign-in puts on the principal is the app's decision
    /// (<c>OnTokenValidated</c>), so a new role comes with the next sign-in, and a claim
    /// the app added itself stays.
    /// </remarks>
    private static void TakeAway(ClaimsPrincipal principal, string? oldIdToken, ClaimsIdentity now)
    {
        IEnumerable<string> had = principal.RealmRoles();
        var reader = new JsonWebTokenHandler();
        if (reader.CanReadToken(oldIdToken))
        {
            var old = new ClaimsIdentity(reader.ReadJsonWebToken(oldIdToken).Claims);
            had = had.Concat(new ClaimsPrincipal(old).RealmRoles());
        }
        var lost = had.Except(new ClaimsPrincipal(now).RealmRoles(), StringComparer.Ordinal).ToHashSet(StringComparer.Ordinal);

        foreach (var identity in principal.Identities)
        {
            foreach (var claim in identity.Claims.ToList())
            {
                if (claim.Type == SaasStackDefaults.RealmAccessClaim && lost.Count > 0)
                {
                    identity.RemoveClaim(claim);
                    var left = ClaimsPrincipalExtensions.ParseRealmRoles(claim.Value).Where(role => !lost.Contains(role));
                    identity.AddClaim(new Claim(
                        claim.Type, JsonSerializer.Serialize(new { roles = left }), claim.ValueType, claim.Issuer, claim.OriginalIssuer));
                }
                else if ((claim.Type == ClaimTypes.Role || claim.Type == identity.RoleClaimType) && lost.Contains(claim.Value))
                {
                    identity.RemoveClaim(claim);
                }
                else if (claim.Type.StartsWith(SaasStackDefaults.AppAccessClaimPrefix, StringComparison.Ordinal)
                         && !now.HasClaim(c => c.Type == claim.Type))
                {
                    identity.RemoveClaim(claim);
                }
            }
        }
    }

    private static bool SamePerson(ClaimsIdentity now, ClaimsPrincipal principal) =>
        principal.FindFirst(ClaimConstants.Subject)?.Value is not { } subject
        || now.FindFirst(ClaimConstants.Subject)?.Value == subject;

    private static async Task EndAsync(CookieValidatePrincipalContext context, string reason)
    {
        Logger(context.HttpContext.RequestServices)?.LogInformation("saas-stack session ended: {Reason}", reason);
        context.RejectPrincipal();
        await context.HttpContext.SignOutAsync(context.Scheme.Name).ConfigureAwait(false);
    }

    private static void Renew(CookieValidatePrincipalContext context, DateTimeOffset now)
    {
        context.ShouldRenew = true;
        // The handler gives a renewed cookie the whole of its time again. Where the app
        // has set a fixed end, it stays where it is: what is left counts from now.
        if (!context.Options.SlidingExpiration || context.Properties.AllowRefresh == false)
        {
            context.Properties.IssuedUtc = now;
        }
    }

    private static string? ErrorIn(string body)
    {
        try
        {
            return new OpenIdConnectMessage(body).Error;
        }
        catch (Exception ex) when (ex is ArgumentException or JsonException)
        {
            return null; // a proxy's error page
        }
    }

    private static ILogger? Logger(IServiceProvider services) =>
        services.GetService<ILoggerFactory>()?.CreateLogger("SaasStack.AspNetCore.Session");

    private static DateTimeOffset Now(CookieAuthenticationOptions cookie) =>
        (cookie.TimeProvider ?? TimeProvider.System).GetUtcNow();

    private static string Format(DateTimeOffset at) => at.ToString("o", CultureInfo.InvariantCulture);

    private static DateTimeOffset? Parse(string? at) =>
        DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsed) ? parsed : null;
}
