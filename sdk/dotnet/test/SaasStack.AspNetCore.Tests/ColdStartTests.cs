using System.Net;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using SaasStack.AspNetCore.Registration;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// The two things that stopped a .NET app from running out of the box: a client secret
/// that does not exist until after startup, and a forged <c>state</c> answered with a
/// 500.
/// </summary>
public class ColdStartTests
{
    // ── The secret a cold start does not have ────────────────────────────────

    [Fact]
    public async Task Provider_HandsOutTheSecretTheRegistrationDiscovered()
    {
        var provider = new StackClientSecretProvider { WaitTimeout = TimeSpan.FromSeconds(5) };
        Assert.False(provider.HasSecret);

        provider.Publish("the-client-secret");

        Assert.True(provider.HasSecret);
        Assert.Equal("the-client-secret", await provider.GetAsync());
    }

    [Fact]
    public async Task Provider_MakesASignInThatBeatsTheRegistrationWaitForIt()
    {
        // The cold-start race: the browser reaches /auth/login before the platform API
        // has answered. Waiting turns that into a slightly slow first sign-in rather
        // than `unauthorized_client`.
        var provider = new StackClientSecretProvider { WaitTimeout = TimeSpan.FromSeconds(10) };

        var waiting = provider.GetAsync();
        Assert.False(waiting.IsCompleted);

        provider.Publish("arrived-late");

        Assert.Equal("arrived-late", await waiting);
    }

    [Fact]
    public async Task Provider_ReleasesAWaiterWhenTheRegistrationFAILS()
    {
        // A stack that is unreachable must make the sign-in fail, not hang — and not
        // hold the request for the whole timeout either.
        var provider = new StackClientSecretProvider { WaitTimeout = TimeSpan.FromMinutes(5) };
        var waiting = provider.GetAsync();

        provider.Publish(null);

        Assert.Null(await waiting);
    }

    [Fact]
    public async Task Provider_StopsWaitingWhenTheWaitElapses()
    {
        var provider = new StackClientSecretProvider { WaitTimeout = TimeSpan.FromMilliseconds(50) };
        Assert.Null(await provider.GetAsync());
    }

    [Fact]
    public async Task HostedService_PublishesTheSecretForTheSignInHandler()
    {
        // The wiring Go does with ClientSecretFunc and Python with a callable. ASP.NET
        // Core has no callable secret, so the hosted service publishes and the handler's
        // events read — which is what makes the example run with SaasStack__ClientSecret
        // unset.
        var provider = new StackClientSecretProvider();
        var service = new StackRegistrationHostedService(
            RespondingWith(HttpStatusCode.Created, CreatedBody),
            Options(),
            NullLogger<StackRegistrationHostedService>.Instance,
            provider);

        await service.StartAsync(CancellationToken.None);
        await service.RegistrationTask!;

        Assert.Equal("the-client-secret", await provider.GetAsync());
        service.Dispose();
    }

    [Fact]
    public async Task HostedService_PublishesTheSecretBeforeTheAppsOwnCallbackRuns()
    {
        // Order matters: a callback that blocks, or throws, must not delay a sign-in
        // that is already waiting for the secret.
        var provider = new StackClientSecretProvider();
        var options = Options();
        string? secretAtCallbackTime = null;
        options.OnRegistered = (_, _) =>
        {
            secretAtCallbackTime = provider.Secret;
            throw new InvalidOperationException("the app's own callback blew up");
        };

        var service = new StackRegistrationHostedService(
            RespondingWith(HttpStatusCode.Created, CreatedBody),
            options,
            NullLogger<StackRegistrationHostedService>.Instance,
            provider);

        await service.StartAsync(CancellationToken.None);
        await service.RegistrationTask!;

        Assert.Equal("the-client-secret", secretAtCallbackTime);
        service.Dispose();
    }

    [Fact]
    public async Task HostedService_ReleasesWaitersWhenRegistrationFailsOrIsDisabled()
    {
        var failed = new StackClientSecretProvider { WaitTimeout = TimeSpan.FromMinutes(5) };
        var service = new StackRegistrationHostedService(
            RespondingWith(HttpStatusCode.BadRequest, """{"error":"nope"}"""),
            Options(),
            NullLogger<StackRegistrationHostedService>.Instance,
            failed);
        await service.StartAsync(CancellationToken.None);
        await service.RegistrationTask!;
        Assert.Null(await failed.GetAsync());
        service.Dispose();

        var disabled = new StackClientSecretProvider { WaitTimeout = TimeSpan.FromMinutes(5) };
        var options = Options();
        options.Enabled = false;
        var off = new StackRegistrationHostedService(
            RespondingWith(HttpStatusCode.Created, CreatedBody),
            options,
            NullLogger<StackRegistrationHostedService>.Instance,
            disabled);
        await off.StartAsync(CancellationToken.None);
        Assert.Null(await disabled.GetAsync());
        off.Dispose();
    }

    [Fact]
    public void AddSaasStackRegistration_RegistersTheProviderBoundedByTheRegistrationTimeout()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackRegistration(options =>
        {
            options.PlatformUrl = "https://platform.saas-stack.example.com";
            options.AdminKey = new string('k', 48);
            options.Timeout = TimeSpan.FromSeconds(7);
            options.Declaration = new AppDeclaration
            {
                AppId = "myapp",
                DisplayName = "My App",
                Auth = new AuthDeclaration { RedirectUris = ["https://myapp.example.com/auth/callback"] },
            };
        });

        var provider = services.BuildServiceProvider().GetRequiredService<StackClientSecretProvider>();

        // Waiting longer than one registration attempt can take is waiting for nothing.
        Assert.Equal(TimeSpan.FromSeconds(7), provider.WaitTimeout);
    }

    [Fact]
    public async Task TheHandlerReadsTheDiscoveredSecretOnBothLegsOfTheSignIn()
    {
        // What the framework allows and what it does not: OpenIdConnectOptions.ClientSecret
        // is a string bound once, so the secret cannot be CONFIGURED after startup — but
        // the handler reads the resolved options and the outgoing token request AFTER
        // each event returns, so both can still be filled in per request. These are the
        // two events the SDK installs, driven the way the handler drives them.
        var secrets = new StackClientSecretProvider();
        secrets.Publish("discovered-after-startup");

        var http = new DefaultHttpContext
        {
            RequestServices = new ServiceCollection()
                .AddLogging()
                .AddSingleton(secrets)
                .BuildServiceProvider(),
        };

        var oidc = ConfiguredOptions(clientSecret: null);
        Assert.Null(oidc.ClientSecret);   // a cold start: nothing configured

        // Leg 1 — the challenge. The pushed authorization request is built from the
        // options after this returns, which is why PAR used to fail with
        // `invalid_request`.
        await oidc.Events.RedirectToIdentityProvider(new RedirectContext(
            http, new AuthenticationScheme(SaasStackDefaults.AuthenticationScheme, null, typeof(OpenIdConnectHandler)),
            oidc, new AuthenticationProperties())
        {
            ProtocolMessage = new OpenIdConnectMessage(),
        });
        Assert.Equal("discovered-after-startup", oidc.ClientSecret);

        // Leg 2 — the code exchange. This is what used to fail with
        // `unauthorized_client / Invalid client credentials`.
        var codeContext = new AuthorizationCodeReceivedContext(
            http, new AuthenticationScheme(SaasStackDefaults.AuthenticationScheme, null, typeof(OpenIdConnectHandler)),
            oidc, new AuthenticationProperties())
        {
            TokenEndpointRequest = new OpenIdConnectMessage { Code = "the-code" },
        };
        await oidc.Events.AuthorizationCodeReceived(codeContext);

        Assert.Equal("discovered-after-startup", codeContext.TokenEndpointRequest!.ClientSecret);
    }

    [Fact]
    public async Task AConfiguredSecretIsNeverOverwrittenByADiscoveredOne()
    {
        // Once an operator has put the secret in configuration, that is the one in use.
        var secrets = new StackClientSecretProvider();
        secrets.Publish("discovered");

        var http = new DefaultHttpContext
        {
            RequestServices = new ServiceCollection().AddLogging().AddSingleton(secrets).BuildServiceProvider(),
        };
        var oidc = ConfiguredOptions(clientSecret: "configured");

        await oidc.Events.RedirectToIdentityProvider(new RedirectContext(
            http, new AuthenticationScheme(SaasStackDefaults.AuthenticationScheme, null, typeof(OpenIdConnectHandler)),
            oidc, new AuthenticationProperties())
        {
            ProtocolMessage = new OpenIdConnectMessage(),
        });

        Assert.Equal("configured", oidc.ClientSecret);
    }

    [Fact]
    public async Task AnAppThatDoesNotSelfRegisterIsUnaffected()
    {
        // No StackClientSecretProvider in the container: the events must not wait, throw
        // or invent an empty-string credential.
        var http = new DefaultHttpContext
        {
            RequestServices = new ServiceCollection().AddLogging().BuildServiceProvider(),
        };
        var oidc = ConfiguredOptions(clientSecret: null);

        await oidc.Events.RedirectToIdentityProvider(new RedirectContext(
            http, new AuthenticationScheme(SaasStackDefaults.AuthenticationScheme, null, typeof(OpenIdConnectHandler)),
            oidc, new AuthenticationProperties())
        {
            ProtocolMessage = new OpenIdConnectMessage(),
        });

        Assert.Null(oidc.ClientSecret);   // still a public client, which is a valid app
    }

    // ── A forged `state` ─────────────────────────────────────────────────────

    [Fact]
    public async Task AForgedOrStaleStateIs400AndNotA500()
    {
        // ASP.NET's default is to rethrow, which the host renders as a 500. The state IS
        // rejected either way and no session is created — this is about the shape of the
        // answer, and Node, Go and Python all answer 400.
        var (context, body) = FailureContext(new Exception("Correlation failed."));

        await SaasStackExtensions.DefaultRemoteFailure(context);

        Assert.Equal(StatusCodes.Status400BadRequest, context.Response.StatusCode);
        Assert.True(context.Result?.Handled, "the handler must take over the response, or the host rethrows");
        Assert.Contains("stale", body());
    }

    [Fact]
    public async Task ARefusalByTheIdentityProviderIs403()
    {
        // Retrying will not help, so it is not a bad request — the same split the Go
        // example makes between CodeInvalidState and CodeAuthorizationError.
        var (context, body) = FailureContext(
            new OpenIdConnectProtocolException("Message contains error: 'access_denied'"));

        await SaasStackExtensions.DefaultRemoteFailure(context);

        Assert.Equal(StatusCodes.Status403Forbidden, context.Response.StatusCode);
        Assert.Contains("refused", body());
    }

    [Fact]
    public async Task AnAppCanReplaceTheFailureAnswerEntirely()
    {
        var options = AuthOptions();
        options.OnRemoteFailure = context =>
        {
            context.HandleResponse();
            context.Response.StatusCode = StatusCodes.Status302Found;
            context.Response.Headers.Location = "/sign-in-problem";
            return Task.CompletedTask;
        };

        var oidc = ConfiguredOptions(clientSecret: null, options);
        var (context, _) = FailureContext(new Exception("Correlation failed."), oidc);

        await oidc.Events.RemoteFailure(context);

        Assert.Equal(StatusCodes.Status302Found, context.Response.StatusCode);
        Assert.Equal("/sign-in-problem", context.Response.Headers.Location);
    }

    // ── Scaffolding ──────────────────────────────────────────────────────────

    private const string CreatedBody = """
        {
          "appId": "myapp",
          "status": "active",
          "apiKey": "ssk_test_abc123",
          "auth": { "client": { "clientId": "myapp-app", "secret": "the-client-secret" } }
        }
        """;

    private sealed class StubHandler(HttpStatusCode status, string body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage r, CancellationToken ct) =>
            Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body) });
    }

    private static StackRegistrationClient RespondingWith(HttpStatusCode status, string body) =>
        new(new HttpClient(new StubHandler(status, body)));

    private static SaasStackRegistrationOptions Options() => new()
    {
        PlatformUrl = "https://platform.saas-stack.example.com",
        AdminKey = new string('k', 48),
        Declaration = new AppDeclaration
        {
            AppId = "myapp",
            DisplayName = "My App",
            Auth = new AuthDeclaration { RedirectUris = ["https://myapp.example.com/auth/callback"] },
        },
    };

    private static SaasStackAuthOptions AuthOptions() => new()
    {
        Issuer = "https://auth.example.com/realms/saas-stack",
        ClientId = "myapp-app",
        AppId = "myapp",
        AppUrl = "https://myapp.example.com",
    };

    /// <summary>The OpenIdConnectOptions exactly as <c>AddSaasStackAuth</c> configures them.</summary>
    private static OpenIdConnectOptions ConfiguredOptions(string? clientSecret, SaasStackAuthOptions? auth = null)
    {
        auth ??= AuthOptions();
        auth.ClientSecret = clientSecret;

        var oidc = new OpenIdConnectOptions();
        var services = new ServiceCollection();
        services.AddSaasStackAuth(configured =>
        {
            configured.Issuer = auth.Issuer;
            configured.ClientId = auth.ClientId;
            configured.ClientSecret = auth.ClientSecret;
            configured.AppId = auth.AppId;
            configured.AppUrl = auth.AppUrl;
            configured.OnRemoteFailure = auth.OnRemoteFailure;
            // The SDK's own configuration runs before this hook, so capturing the
            // options here is capturing exactly what an app would run with.
            configured.ConfigureOpenIdConnect = configuredOidc => Copy(configuredOidc, oidc);
        });

        // Materialise the named options, which runs every configure callback.
        _ = services.BuildServiceProvider()
            .GetRequiredService<Microsoft.Extensions.Options.IOptionsMonitor<OpenIdConnectOptions>>()
            .Get(SaasStackDefaults.AuthenticationScheme);

        return oidc;
    }

    private static void Copy(OpenIdConnectOptions from, OpenIdConnectOptions to)
    {
        to.Authority = from.Authority;
        to.ClientId = from.ClientId;
        to.ClientSecret = from.ClientSecret;
        to.Events = from.Events;
        to.ConfigurationManager = from.ConfigurationManager;
    }

    private static (RemoteFailureContext Context, Func<string> Body) FailureContext(
        Exception failure, OpenIdConnectOptions? oidc = null)
    {
        var http = new DefaultHttpContext
        {
            RequestServices = new ServiceCollection().AddLogging().BuildServiceProvider(),
        };
        var written = new MemoryStream();
        http.Response.Body = written;

        var context = new RemoteFailureContext(
            http,
            new AuthenticationScheme(SaasStackDefaults.AuthenticationScheme, null, typeof(OpenIdConnectHandler)),
            oidc ?? ConfiguredOptions(clientSecret: null),
            failure);

        return (context, () => System.Text.Encoding.UTF8.GetString(written.ToArray()));
    }
}
