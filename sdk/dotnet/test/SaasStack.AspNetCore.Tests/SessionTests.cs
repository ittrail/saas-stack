using System.Globalization;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using SaasStack.AspNetCore;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// A session in the app lasts only as long as the realm's: the SDK asks the realm again
/// while the session is used, and it has an end.
/// </summary>
public class SessionTests
{
    private const string Issuer = "https://auth.example.com/realms/saas-stack";
    private static readonly RsaSecurityKey Key = new(RSA.Create(2048)) { KeyId = "realm-key-1" };

    [Fact]
    public async Task ASessionTheRealmHasEndedEndsHereToo()
    {
        var app = new App
        {
            Realm = _ => (HttpStatusCode.BadRequest, """{"error":"invalid_grant","error_description":"Session not active"}"""),
        };
        var context = await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6));

        Assert.Null(context.Principal);
        Assert.Contains(context.Response.Headers.SetCookie, c => c!.StartsWith("saas_stack_session=;", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ASessionEndsAtLastHoweverMuchItIsUsed()
    {
        var app = new App();
        Assert.NotNull((await app.RequestAsync(signedIn: TimeSpan.FromHours(9.9))).Principal);
        Assert.Null((await app.RequestAsync(signedIn: TimeSpan.FromHours(10))).Principal);

        app = new App { Configure = o => o.SessionLifetime = TimeSpan.FromHours(48) };
        Assert.NotNull((await app.RequestAsync(signedIn: TimeSpan.FromHours(47))).Principal);
    }

    [Fact]
    public async Task ASignInNotesItsTimeAndAnOlderCookieStartsAtItsLastRenewal()
    {
        var app = new App();
        Assert.Equal(app.Now, SignedInAt((await app.SignInAsync()).Properties));

        var context = await app.RequestAsync(signedIn: null, tokenAge: TimeSpan.FromMinutes(2));
        Assert.NotNull(context.Principal);
        Assert.True(context.ShouldRenew);
        Assert.Equal(app.Now - TimeSpan.FromMinutes(2), SignedInAt(context.Properties));
    }

    [Fact]
    public async Task ARunningAccessTokenIsLeftAlone()
    {
        var app = new App();
        var context = await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(4));

        Assert.NotNull(context.Principal);
        Assert.False(context.ShouldRenew);
        Assert.Empty(app.Asked);
    }

    [Fact]
    public async Task AnEndedAccessTokenIsRenewed()
    {
        var app = new App();
        var context = await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6));

        Assert.NotNull(context.Principal);
        Assert.True(context.ShouldRenew);
        Assert.Equal("new-access", context.Properties.GetTokenValue("access_token"));
        Assert.Equal("new-refresh", context.Properties.GetTokenValue("refresh_token"));
        Assert.Equal("Bearer", context.Properties.GetTokenValue("token_type"));
        Assert.Equal(
            app.Now.AddMinutes(5),
            DateTimeOffset.Parse(context.Properties.GetTokenValue("expires_at")!, CultureInfo.InvariantCulture));

        var form = Assert.Single(app.Asked);
        Assert.Equal("refresh_token", form["grant_type"]);
        Assert.Equal("old-refresh", form["refresh_token"]);
        Assert.Equal("my-app-app", form["client_id"]);
        Assert.Equal("made-up", form["client_secret"]);
    }

    [Fact]
    public async Task WhatTheRealmTookAwayLeavesThePrincipal()
    {
        var app = new App();
        app.Realm = _ => Renewed(["member"]);
        var user = (await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6))).Principal!;

        Assert.False(user.IsInRole("admin"));
        Assert.False(user.HasRealmRole("admin"));
        Assert.False(user.HasAppAccess("my-app"));
        Assert.True(user.IsInRole("member"));
        Assert.True(user.HasRealmRole("member"));
        Assert.True(user.IsInRole("from-the-app"), "a claim the app added itself stays");
        Assert.Equal("user-123", user.FindFirstValue("sub"));
    }

    [Fact]
    public async Task ARoleTheRealmAddsComesWithTheNextSignIn()
    {
        var app = new App();
        app.Realm = _ => Renewed(["admin", "member", "auditor"], access: true);
        var user = (await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6))).Principal!;

        Assert.True(user.IsInRole("admin"));
        Assert.True(user.HasAppAccess("my-app"));
        Assert.False(user.IsInRole("auditor"));
    }

    [Theory]
    [InlineData(HttpStatusCode.TooManyRequests, "slow down")]
    [InlineData(HttpStatusCode.BadGateway, "<html>")]
    [InlineData(HttpStatusCode.Unauthorized, """{"error":"invalid_client"}""")]
    [InlineData(HttpStatusCode.OK, "{}")]
    [InlineData(HttpStatusCode.OK, """{"access_token":"a","id_token":"not.a.token"}""")]
    public async Task NoAnswerIsNoRefusal(HttpStatusCode status, string body)
    {
        var app = new App { Realm = _ => (status, body) };
        var context = await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(20));
        Assert.NotNull(context.Principal);
        Assert.False(context.ShouldRenew);

        // Not on every request, and not for ever.
        await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(20));
        Assert.Single(app.Asked);
        app.Now += TimeSpan.FromSeconds(31);
        await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(20));
        Assert.Equal(2, app.Asked.Count);
        Assert.Null((await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(66))).Principal);
    }

    [Fact]
    public async Task RequestsThatArriveTogetherAskOnce()
    {
        var app = new App();
        var contexts = await Task.WhenAll(
            Enumerable.Range(0, 20).Select(_ => app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6))));

        Assert.Single(app.Asked);
        Assert.All(contexts, c => Assert.Equal("new-access", c.Properties.GetTokenValue("access_token")));
    }

    [Fact]
    public async Task ATokenForSomebodyElseEndsTheSession()
    {
        var app = new App { Realm = _ => Renewed([], subject: "user-456") };
        Assert.Null((await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6))).Principal);
    }

    [Fact]
    public async Task TheCheckCanBeTurnedOff()
    {
        var app = new App { Configure = o => o.RefreshSession = false };
        Assert.NotNull((await app.RequestAsync(tokenAge: TimeSpan.FromHours(2))).Principal);
        Assert.Empty(app.Asked);
        Assert.Null((await app.RequestAsync(signedIn: TimeSpan.FromHours(10))).Principal);
    }

    [Fact]
    public async Task TheAppsOwnCookieEventsStillRun()
    {
        var seen = new List<string?>();
        var app = new App
        {
            Configure = o => o.ConfigureCookie = cookie => cookie.Events.OnValidatePrincipal = context =>
            {
                seen.Add(context.Properties.GetTokenValue("access_token"));
                return Task.CompletedTask;
            },
        };
        await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6));
        await app.RequestAsync(signedIn: TimeSpan.FromHours(11));
        Assert.Equal(["new-access"], seen);
    }

    [Fact]
    public async Task ACookieWithAFixedEndKeepsIt()
    {
        var app = new App { Configure = o => o.ConfigureCookie = cookie => cookie.SlidingExpiration = false };
        var context = await app.RequestAsync(tokenAge: TimeSpan.FromMinutes(6));

        // The handler renews for ExpiresUtc - IssuedUtc, counted from now.
        Assert.True(context.ShouldRenew);
        Assert.Equal(app.Now, context.Properties.IssuedUtc);
    }

    [Fact]
    public void ALifetimeOfNothingIsRefusedAtStartup()
    {
        var app = new App { Configure = o => o.SessionLifetime = TimeSpan.Zero };
        Assert.Throws<SaasStackException>(() => app.Services);
    }

    private static DateTimeOffset SignedInAt(AuthenticationProperties properties) =>
        DateTimeOffset.Parse(properties.Items[StackSessionCheck.SignedInAt]!, CultureInfo.InvariantCulture);

    private static (HttpStatusCode, string) Renewed(string[] roles, bool access = false, string subject = "user-123") =>
        (HttpStatusCode.OK, JsonSerializer.Serialize(new
        {
            access_token = "new-access",
            refresh_token = "new-refresh",
            expires_in = 300,
            id_token = IdToken(roles, access, subject),
        }));

    private static string IdToken(string[] roles, bool access, string subject)
    {
        var claims = new Dictionary<string, object>
        {
            ["sub"] = subject,
            ["realm_access"] = JsonSerializer.SerializeToElement(new { roles }),
        };
        if (access) claims["app_access_my-app"] = "1";
        return new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = Issuer,
            Audience = "my-app-app",
            Claims = claims,
            Expires = DateTime.UtcNow.AddMinutes(5),
            SigningCredentials = new SigningCredentials(Key, SecurityAlgorithms.RsaSha256),
        });
    }

    /// <summary>An app with the SDK's defaults, and a realm that answers what the test says.</summary>
    private sealed class App : HttpMessageHandler
    {
        private static readonly AuthenticationScheme Scheme =
            new(SaasStackDefaults.CookieScheme, null, typeof(CookieAuthenticationHandler));

        private readonly Lazy<ServiceProvider> _services;

        public App() => _services = new(Build);

        public DateTimeOffset Now { get; set; } = new(2026, 1, 15, 12, 0, 0, TimeSpan.Zero);

        public Func<Dictionary<string, string>, (HttpStatusCode Status, string Body)> Realm { get; set; } =
            _ => Renewed(["admin", "member"], access: true);

        public Action<SaasStackAuthOptions>? Configure { get; init; }

        public List<Dictionary<string, string>> Asked { get; } = [];

        public IServiceProvider Services => _services.Value;

        public async Task<CookieSigningInContext> SignInAsync()
        {
            var cookie = Cookie();
            var context = new CookieSigningInContext(
                Http(), Scheme, cookie, User(), new AuthenticationProperties(), new CookieOptions());
            await cookie.Events.SigningIn(context);
            return context;
        }

        /// <summary>A request, an hour after the sign-in, with an access token that is <paramref name="tokenAge"/> old.</summary>
        public Task<CookieValidatePrincipalContext> RequestAsync(TimeSpan tokenAge) =>
            RequestAsync(TimeSpan.FromHours(1), tokenAge);

        public async Task<CookieValidatePrincipalContext> RequestAsync(TimeSpan? signedIn, TimeSpan tokenAge = default)
        {
            var issued = Now - tokenAge;
            var properties = new AuthenticationProperties { IssuedUtc = issued, ExpiresUtc = issued.AddHours(8) };
            if (signedIn is { } ago) properties.Items[StackSessionCheck.SignedInAt] = (Now - ago).ToString("o");
            properties.StoreTokens(
            [
                new() { Name = "access_token", Value = "old-access" },
                new() { Name = "refresh_token", Value = "old-refresh" },
                new() { Name = "id_token", Value = IdToken(["admin", "member"], access: true, "user-123") },
                new() { Name = "token_type", Value = "Bearer" },
                new() { Name = "expires_at", Value = issued.AddMinutes(5).ToString("o") },
            ]);
            var cookie = Cookie();
            var context = new CookieValidatePrincipalContext(
                Http(), Scheme, cookie, new AuthenticationTicket(User(), properties, Scheme.Name));
            await cookie.Events.ValidatePrincipal(context);
            return context;
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            Assert.Equal("https://auth.example.com/token", request.RequestUri!.ToString());
            var form = Microsoft.AspNetCore.WebUtilities.QueryHelpers
                .ParseQuery(await request.Content!.ReadAsStringAsync(cancel))
                .ToDictionary(f => f.Key, f => f.Value.ToString());
            lock (Asked) Asked.Add(form);
            await Task.Delay(20, cancel);
            var (status, body) = Realm(form);
            return new HttpResponseMessage(status) { Content = new StringContent(body) };
        }

        private DefaultHttpContext Http() => new() { RequestServices = Services };

        private CookieAuthenticationOptions Cookie() =>
            Services.GetRequiredService<IOptionsMonitor<CookieAuthenticationOptions>>().Get(SaasStackDefaults.CookieScheme);

        private static ClaimsPrincipal User() => new(new ClaimsIdentity(
        [
            new("sub", "user-123"),
            new("realm_access", """{"roles":["admin","member"]}"""),
            new("app_access_my-app", "1"),
            new(ClaimTypes.Role, "admin"),
            new(ClaimTypes.Role, "member"),
            new(ClaimTypes.Role, "from-the-app"),
        ], "test"));

        private ServiceProvider Build()
        {
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddDataProtection();
            services.AddSaasStackAuth(o =>
            {
                o.Issuer = Issuer;
                o.ClientId = "my-app-app";
                o.ClientSecret = "made-up";
                o.AppUrl = "https://myapp.example.com";
                o.ConfigureOpenIdConnect = oidc =>
                {
                    oidc.Backchannel = new HttpClient(this);
                    var configuration = new OpenIdConnectConfiguration
                    {
                        Issuer = Issuer,
                        TokenEndpoint = "https://auth.example.com/token",
                    };
                    configuration.SigningKeys.Add(Key);
                    oidc.ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(configuration);
                };
                Configure?.Invoke(o);
            });
            services.Configure<CookieAuthenticationOptions>(
                SaasStackDefaults.CookieScheme, c => c.TimeProvider = new Clock(this));
            return services.BuildServiceProvider();
        }

        private sealed class Clock(App app) : TimeProvider
        {
            public override DateTimeOffset GetUtcNow() => app.Now;
        }
    }
}
