using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using SaasStack.AspNetCore;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// Options validation and the derived values — above all the issuer split, which is the
/// thing this SDK exists to make hard to get wrong.
/// </summary>
public class AuthOptionsTests
{
    private static SaasStackAuthOptions Valid() => new()
    {
        Issuer = "https://auth.example.com/realms/saas-stack",
        ClientId = "myapp-app",
        AppId = "myapp",
        AppUrl = "https://myapp.example.com",
    };

    [Fact]
    public void Validate_AcceptsAMinimalConfiguration()
    {
        Valid().Validate();
    }

    [Fact]
    public void Validate_RequiresAnIssuer()
    {
        var ex = Assert.Throws<SaasStackException>(() => new SaasStackAuthOptions { ClientId = "x" }.Validate());
        Assert.Equal(SaasStackErrorCode.InvalidOptions, ex.Code);
        Assert.Contains("Issuer", ex.Message);
    }

    [Fact]
    public void Validate_RequiresAClientId()
    {
        var options = Valid();
        options.ClientId = "";
        Assert.Contains("ClientId", Assert.Throws<SaasStackException>(options.Validate).Message);
    }

    [Theory]
    [InlineData("https://auth.example.com")]
    [InlineData("https://auth.example.com/")]
    [InlineData("https://auth.example.com/realms")]
    public void Validate_RefusesAnIssuerWithoutTheRealm(string issuer)
    {
        // Pointing this at the Keycloak root is the usual first mistake and otherwise
        // surfaces as a discovery 404 with no explanation.
        var options = Valid();
        options.Issuer = issuer;
        Assert.Contains("realm", Assert.Throws<SaasStackException>(options.Validate).Message);
    }

    [Theory]
    [InlineData("auth.example.com/realms/r")]
    [InlineData("ftp://auth.example.com/realms/r")]
    public void Validate_RefusesAnIssuerThatIsNotAnHttpUrl(string issuer)
    {
        var options = Valid();
        options.Issuer = issuer;
        Assert.Throws<SaasStackException>(options.Validate);
    }

    [Fact]
    public void Validate_RefusesScopesWithoutOpenid()
    {
        var options = Valid();
        options.Scopes.Remove("openid");
        Assert.Contains("openid", Assert.Throws<SaasStackException>(options.Validate).Message);
    }

    [Fact]
    public void Validate_RefusesARelativeCallbackPath()
    {
        var options = Valid();
        options.CallbackPath = "";
        Assert.Contains("CallbackPath", Assert.Throws<SaasStackException>(options.Validate).Message);
    }

    [Fact]
    public void MetadataAddress_IsNullWhenTheAppReachesKeycloakAsTheBrowserDoes()
    {
        Assert.Null(Valid().MetadataAddress);
    }

    [Theory]
    [InlineData("http://keycloak:8080/realms/saas-stack")]
    [InlineData("http://keycloak:8080/realms/saas-stack/")]
    [InlineData("http://keycloak:8080/realms/saas-stack/.well-known/openid-configuration")]
    public void MetadataAddress_AcceptsARealmUrlOrACompleteDiscoveryUrl(string internalIssuer)
    {
        var options = Valid();
        options.InternalIssuer = internalIssuer;

        Assert.Equal(
            "http://keycloak:8080/realms/saas-stack/.well-known/openid-configuration",
            options.MetadataAddress);
    }

    [Fact]
    public void RequireHttpsMetadata_IsDecidedFromTheAddressAndCanBeForced()
    {
        // An internal container address is http, and requiring https there would make
        // the handler refuse to start on a perfectly correct configuration.
        var internalHttp = Valid();
        internalHttp.InternalIssuer = "http://keycloak:8080/realms/saas-stack";
        Assert.False(internalHttp.ResolveRequireHttpsMetadata());

        var internalHttps = Valid();
        internalHttps.InternalIssuer = "https://keycloak.internal/realms/saas-stack";
        Assert.True(internalHttps.ResolveRequireHttpsMetadata());

        // No internal address: the public issuer decides.
        Assert.True(Valid().ResolveRequireHttpsMetadata());

        var forced = Valid();
        forced.InternalIssuer = "http://keycloak:8080/realms/saas-stack";
        forced.RequireHttpsMetadata = true;
        Assert.True(forced.ResolveRequireHttpsMetadata());
    }

    [Fact]
    public void GatewayTokenEndpoint_IsNullUntilAGatewayIsConfigured()
    {
        Assert.Null(Valid().GatewayTokenEndpoint);
    }

    [Fact]
    public void GatewayTokenEndpoint_IsTheAppScopedProxyPath()
    {
        var options = Valid();
        options.AuthGatewayUrl = "https://auth-gw.saas-stack.example.com/";

        Assert.Equal(
            "https://auth-gw.saas-stack.example.com/api/v1/myapp/protocol/openid-connect/token",
            options.GatewayTokenEndpoint);
    }

    [Fact]
    public void AGatewayThatIsNamedOnceServesBothHalvesOfTheSignIn()
    {
        // The app's rules for a sign-in are checked at the gateway's two addresses, so
        // naming one of them must not leave the other at the realm.
        var byUrl = Valid();
        byUrl.AuthGatewayUrl = "https://auth-gw.saas-stack.example.com/";
        Assert.Equal(
            "https://auth-gw.saas-stack.example.com/api/v1/myapp/.well-known/openid-configuration",
            byUrl.MetadataAddress);

        var byDiscovery = Valid();
        byDiscovery.InternalIssuer = "http://auth-gateway:3000/api/v1/myapp/.well-known/openid-configuration";
        Assert.Equal(
            "http://auth-gateway:3000/api/v1/myapp/protocol/openid-connect/token",
            byDiscovery.GatewayTokenEndpoint);
        Assert.False(byDiscovery.ResolveRequireHttpsMetadata());

        // The realm's own discovery: the realm's own token endpoint.
        var direct = Valid();
        direct.InternalIssuer = "http://keycloak:8080/realms/saas-stack";
        Assert.Null(direct.GatewayTokenEndpoint);
    }

    [Fact]
    public void EffectiveAppId_FallsBackToTheClientId()
    {
        var options = Valid();
        options.AppId = null;
        Assert.Equal("myapp-app", options.EffectiveAppId);
    }

    [Fact]
    public void UsePlainHttp_IsDecidedFromTheAppUrlAndCanBeForced()
    {
        var https = Valid();
        Assert.False(https.UsePlainHttp());

        var http = Valid();
        http.AppUrl = "http://localhost:5080";
        Assert.True(http.UsePlainHttp());

        var forced = Valid();
        forced.AllowHttpCookies = true;
        Assert.True(forced.UsePlainHttp());
    }

    [Fact]
    public void AddSaasStackAuth_ConfiguresTheHandlerForTheIssuerSplit()
    {
        // This asserts the wiring this SDK performs on Microsoft's options object — not
        // the handler's behaviour, which is Microsoft's to test.
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackAuth(options =>
        {
            options.Issuer = "http://auth.saas.localtest.me:8080/realms/saas-stack";
            options.InternalIssuer = "http://keycloak:8080/realms/saas-stack";
            options.ClientId = "myapp-app";
            options.ClientSecret = "s3cret";
            options.AppId = "myapp";
            options.AppUrl = "http://localhost:5080";
            options.AuthGatewayUrl = "http://auth-gw.saas-stack.localtest.me:8080";
        });

        var oidc = services.BuildServiceProvider()
            .GetRequiredService<IOptionsMonitor<OpenIdConnectOptions>>()
            .Get(SaasStackDefaults.AuthenticationScheme);

        // Authority is the PUBLIC issuer — what the browser is sent to and what `iss`
        // must equal. MetadataAddress is the INTERNAL one — where this process fetches
        // discovery. Collapsing them into one setting is the mistake this SDK prevents.
        Assert.Equal("http://auth.saas.localtest.me:8080/realms/saas-stack", oidc.Authority);
        Assert.Equal(
            "http://keycloak:8080/realms/saas-stack/.well-known/openid-configuration",
            oidc.MetadataAddress);
        Assert.False(oidc.RequireHttpsMetadata);
        Assert.Equal(
            "http://auth.saas.localtest.me:8080/realms/saas-stack",
            oidc.TokenValidationParameters.ValidIssuer);

        Assert.True(oidc.UsePkce);
        Assert.True(oidc.ProtocolValidator.RequireNonce);
        Assert.True(oidc.SaveTokens);
        Assert.False(oidc.MapInboundClaims);
        Assert.Equal("code", oidc.ResponseType);
        Assert.Equal(["openid", "profile", "email"], oidc.Scope);
        Assert.Equal("myapp-app", oidc.TokenValidationParameters.ValidAudience);
        Assert.DoesNotContain("none", oidc.TokenValidationParameters.ValidAlgorithms!);
        Assert.DoesNotContain("HS256", oidc.TokenValidationParameters.ValidAlgorithms!);
    }

    [Fact]
    public void AddSaasStackAuth_LetsTheAppOverrideAnythingLast()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackAuth(options =>
        {
            options.Issuer = "https://auth.example.com/realms/saas-stack";
            options.ClientId = "myapp-app";
            options.Scopes.Add("offline_access");
            options.ConfigureOpenIdConnect = oidc => oidc.ResponseMode = "form_post";
        });

        var oidc = services.BuildServiceProvider()
            .GetRequiredService<IOptionsMonitor<OpenIdConnectOptions>>()
            .Get(SaasStackDefaults.AuthenticationScheme);

        Assert.Equal("form_post", oidc.ResponseMode);
        Assert.Contains("offline_access", oidc.Scope);
    }

    [Fact]
    public void Validate_TreatsABlankOptionalSettingAsUnset()
    {
        // A configuration binder hands back "" for a key that is present but blank,
        // which is what an appsettings.json documenting an optional setting looks like.
        // Refusing to start on that would make every optional setting mandatory.
        var options = Valid();
        options.InternalIssuer = "";
        options.AuthGatewayUrl = "";
        options.PortalBaseUrl = "";

        options.Validate();

        Assert.Null(options.MetadataAddress);
        Assert.Null(options.GatewayTokenEndpoint);
        Assert.Equal("https://auth.example.com", options.EffectivePortalBaseUrl);
    }

    [Fact]
    public void Validate_StillRefusesANonBlankGarbageUrl()
    {
        var options = Valid();
        options.AuthGatewayUrl = "not a url";
        Assert.Throws<SaasStackException>(options.Validate);
    }

    [Fact]
    public void AddSaasStackAuth_TreatsABlankClientSecretAsAPublicClient()
    {
        // "" is what an unfilled configuration key produces. Passing it through would
        // send `client_secret=` on the exchange, which the realm rejects as
        // `invalid_client` — a failure that reads as a wrong secret, not a missing one.
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackAuth(options =>
        {
            options.Issuer = "https://auth.example.com/realms/saas-stack";
            options.ClientId = "myapp-app";
            options.ClientSecret = "";
        });

        var oidc = services.BuildServiceProvider()
            .GetRequiredService<IOptionsMonitor<OpenIdConnectOptions>>()
            .Get(SaasStackDefaults.AuthenticationScheme);

        Assert.Null(oidc.ClientSecret);
    }

    [Fact]
    public void AddSaasStackAuth_LeavesProtocolValidatorStateValidationOff()
    {
        // The handler does not delegate the `state` check to the protocol validator: it
        // round-trips the protected AuthenticationProperties in `state` and binds them
        // to a one-shot correlation cookie, which it verifies itself. Turning this on
        // makes the validator demand a `State` the handler never populates, and every
        // callback dies on IDX21329. The check is on; this is not the switch for it.
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackAuth(options =>
        {
            options.Issuer = "https://auth.example.com/realms/saas-stack";
            options.ClientId = "myapp-app";
        });

        var oidc = services.BuildServiceProvider()
            .GetRequiredService<IOptionsMonitor<OpenIdConnectOptions>>()
            .Get(SaasStackDefaults.AuthenticationScheme);

        Assert.False(oidc.ProtocolValidator.RequireStateValidation);
        Assert.True(oidc.ProtocolValidator.RequireNonce);
    }

    [Fact]
    public async Task AddSaasStackAuth_NamesTheSchemeAfterTheProductNotAVendor()
    {
        // The name a login picker shows for this scheme, on somebody else's installation.
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackAuth(options =>
        {
            options.Issuer = "https://auth.example.com/realms/saas-stack";
            options.ClientId = "myapp-app";
        });

        var scheme = await services.BuildServiceProvider()
            .GetRequiredService<Microsoft.AspNetCore.Authentication.IAuthenticationSchemeProvider>()
            .GetSchemeAsync(SaasStackDefaults.AuthenticationScheme);

        Assert.Equal("SaaS Stack", scheme?.DisplayName);
    }

    [Fact]
    public void AddSaasStackAuth_ThrowsAtStartupOnBadOptions()
    {
        var services = new ServiceCollection();
        var ex = Assert.Throws<SaasStackException>(() =>
            services.AddSaasStackAuth(options => options.ClientId = "myapp-app"));
        Assert.Equal(SaasStackErrorCode.InvalidOptions, ex.Code);
    }
}
