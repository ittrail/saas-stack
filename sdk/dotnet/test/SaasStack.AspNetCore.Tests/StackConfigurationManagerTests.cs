using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using SaasStack.AspNetCore;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// The two things this SDK does to a discovery document that Microsoft's handler has no
/// reason to do: check the issuer, and send the code exchange through the gateway.
/// </summary>
public class StackConfigurationManagerTests
{
    private const string PublicIssuer = "https://auth.example.com/realms/saas-stack";

    private sealed class StubManager(OpenIdConnectConfiguration config)
        : IConfigurationManager<OpenIdConnectConfiguration>
    {
        public int Refreshes { get; private set; }
        public Task<OpenIdConnectConfiguration> GetConfigurationAsync(CancellationToken cancel) =>
            Task.FromResult(config);
        public void RequestRefresh() => Refreshes++;
    }

    private sealed class ThrowingManager(Exception ex) : IConfigurationManager<OpenIdConnectConfiguration>
    {
        public Task<OpenIdConnectConfiguration> GetConfigurationAsync(CancellationToken cancel) =>
            Task.FromException<OpenIdConnectConfiguration>(ex);
        public void RequestRefresh() { }
    }

    /// <summary>
    /// A document as Keycloak answers it when asked over the INTERNAL address: the
    /// issuer and the front-channel endpoints on the public hostname, the back-channel
    /// endpoints on the origin the request arrived over. That asymmetry is the whole
    /// point of the issuer split, and it is what makes one document serve both halves.
    /// </summary>
    private static OpenIdConnectConfiguration KeycloakAnswer() => new()
    {
        Issuer = PublicIssuer,
        AuthorizationEndpoint = PublicIssuer + "/protocol/openid-connect/auth",
        EndSessionEndpoint = PublicIssuer + "/protocol/openid-connect/logout",
        TokenEndpoint = "http://keycloak:8080/realms/saas-stack/protocol/openid-connect/token",
        JwksUri = "http://keycloak:8080/realms/saas-stack/protocol/openid-connect/certs",
    };

    [Fact]
    public async Task PassesThroughADocumentWhoseIssuerMatches()
    {
        var manager = new StackConfigurationManager(new StubManager(KeycloakAnswer()), PublicIssuer, null);

        var config = await manager.GetConfigurationAsync(CancellationToken.None);

        Assert.Equal(PublicIssuer, config.Issuer);
        Assert.Equal(KeycloakAnswer().TokenEndpoint, config.TokenEndpoint);
    }

    [Fact]
    public async Task ToleratesATrailingSlashOnEitherSide()
    {
        var answer = KeycloakAnswer();
        answer.Issuer = PublicIssuer + "/";
        var manager = new StackConfigurationManager(new StubManager(answer), PublicIssuer, null);

        await manager.GetConfigurationAsync(CancellationToken.None);
    }

    [Fact]
    public async Task RefusesADocumentFromTheWrongRealm()
    {
        // OIDC Discovery §4.3. When discovery is fetched over an internal address the
        // request URL and the advertised issuer legitimately differ, so nothing
        // downstream compares them — which makes this the SDK's check. Without it, a
        // mistyped InternalIssuer is a sign-in that fails on every token with an opaque
        // issuer error.
        var answer = KeycloakAnswer();
        answer.Issuer = "https://auth.example.com/realms/some-other-realm";
        var manager = new StackConfigurationManager(new StubManager(answer), PublicIssuer, null);

        var ex = await Assert.ThrowsAsync<SaasStackException>(
            () => manager.GetConfigurationAsync(CancellationToken.None));

        Assert.Equal(SaasStackErrorCode.IssuerMismatch, ex.Code);
        Assert.Contains("some-other-realm", ex.Message);
        Assert.Contains(PublicIssuer, ex.Message);
    }

    [Fact]
    public async Task WrapsAFailedFetchAsDiscoveryFailed()
    {
        var manager = new StackConfigurationManager(
            new ThrowingManager(new HttpRequestException("no route to host")), PublicIssuer, null);

        var ex = await Assert.ThrowsAsync<SaasStackException>(
            () => manager.GetConfigurationAsync(CancellationToken.None));

        Assert.Equal(SaasStackErrorCode.DiscoveryFailed, ex.Code);
        Assert.Contains("no route to host", ex.Message);
    }

    [Fact]
    public async Task RedirectsOnlyTheTokenEndpointToTheGateway()
    {
        const string gateway = "https://auth-gw.saas-stack.example.com/api/v1/myapp/protocol/openid-connect/token";
        var answer = KeycloakAnswer();
        answer.SigningKeys.Clear();
        var manager = new StackConfigurationManager(new StubManager(answer), PublicIssuer, gateway);

        var config = await manager.GetConfigurationAsync(CancellationToken.None);

        Assert.Equal(gateway, config.TokenEndpoint);
        // Everything else stays as the realm answered. The gateway proxies the realm's
        // own response, so the ID token still validates against the realm's keys — which
        // it could not if the JWKS URI had moved with it.
        Assert.Equal(answer.AuthorizationEndpoint, config.AuthorizationEndpoint);
        Assert.Equal(answer.EndSessionEndpoint, config.EndSessionEndpoint);
        Assert.Equal(answer.JwksUri, config.JwksUri);
        Assert.Equal(answer.Issuer, config.Issuer);
    }

    [Fact]
    public async Task DoesNotMutateTheCachedDocumentWhenOverridingTheTokenEndpoint()
    {
        // The inner manager caches and hands back the same instance on every call.
        // Patching it in place would leak the override into whatever else reads it.
        var answer = KeycloakAnswer();
        var original = answer.TokenEndpoint;
        var manager = new StackConfigurationManager(new StubManager(answer), PublicIssuer, "https://gw/token");

        await manager.GetConfigurationAsync(CancellationToken.None);

        Assert.Equal(original, answer.TokenEndpoint);
    }

    [Fact]
    public void PassesRefreshThrough()
    {
        var inner = new StubManager(KeycloakAnswer());
        new StackConfigurationManager(inner, PublicIssuer, null).RequestRefresh();
        Assert.Equal(1, inner.Refreshes);
    }
}
