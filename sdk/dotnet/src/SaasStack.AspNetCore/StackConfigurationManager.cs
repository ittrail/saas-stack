using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

namespace SaasStack.AspNetCore;

/// <summary>
/// Wraps the handler's own configuration manager to do the two stack-specific things
/// to a discovery document that Microsoft's code has no reason to do.
/// </summary>
/// <remarks>
/// <para>
/// <b>1. Check the issuer.</b> OIDC Discovery §4.3 says the <c>issuer</c> in the
/// document must be the issuer it was requested for. When discovery is fetched over an
/// internal address — which on this stack it always is — the request URL and the
/// advertised issuer legitimately differ, so nothing downstream compares them. That
/// makes it this SDK's job. A mismatch means either the internal address points at the
/// wrong realm or Keycloak's public hostname is misconfigured; both produce a sign-in
/// that fails on every token with an opaque issuer error, so it is a refuse-to-start
/// condition here instead.
/// </para>
/// <para>
/// <b>2. Redirect the code exchange.</b> When the app wants the gateway's per-app
/// registration control, the token endpoint has to be the gateway's proxy rather than
/// the realm's own. Everything else in the document — the authorization endpoint the
/// browser is sent to, the JWKS the signature is checked against, the end-session
/// endpoint — stays exactly as the realm answered.
/// </para>
/// <para>
/// Both are done on the document rather than by intercepting requests, so the handler
/// keeps ownership of discovery, caching and refresh.
/// </para>
/// </remarks>
internal sealed class StackConfigurationManager : IConfigurationManager<OpenIdConnectConfiguration>
{
    private readonly IConfigurationManager<OpenIdConnectConfiguration> _inner;
    private readonly string _expectedIssuer;
    private readonly string? _tokenEndpointOverride;

    public StackConfigurationManager(
        IConfigurationManager<OpenIdConnectConfiguration> inner,
        string expectedIssuer,
        string? tokenEndpointOverride)
    {
        _inner = inner ?? throw new ArgumentNullException(nameof(inner));
        _expectedIssuer = expectedIssuer.TrimEnd('/');
        _tokenEndpointOverride = tokenEndpointOverride;
    }

    public async Task<OpenIdConnectConfiguration> GetConfigurationAsync(CancellationToken cancel)
    {
        OpenIdConnectConfiguration config;
        try
        {
            config = await _inner.GetConfigurationAsync(cancel).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new SaasStackException(
                SaasStackErrorCode.DiscoveryFailed,
                $"could not fetch the realm's discovery document: {ex.Message}",
                innerException: ex);
        }

        var advertised = config.Issuer?.TrimEnd('/');
        if (!string.Equals(advertised, _expectedIssuer, StringComparison.Ordinal))
        {
            throw new SaasStackException(
                SaasStackErrorCode.IssuerMismatch,
                $"the discovery document advertises issuer `{config.Issuer ?? "(none)"}`, but this app is "
                + $"configured for `{_expectedIssuer}`. Either InternalIssuer points at the wrong realm, or "
                + "Keycloak's public hostname does not match the Issuer this app advertises.");
        }

        if (_tokenEndpointOverride is null) return config;

        // The manager caches and hands back the same instance, so patching it in place
        // would be idempotent but would also mutate shared state on a refresh. Copying
        // the one field onto a shallow clone keeps the override deterministic.
        return CloneWithTokenEndpoint(config, _tokenEndpointOverride);
    }

    public void RequestRefresh() => _inner.RequestRefresh();

    /// <summary>
    /// Copy a configuration, replacing only the token endpoint.
    /// </summary>
    /// <remarks>
    /// Only the fields the OpenIdConnect handler reads are carried over; the rest of a
    /// discovery document is metadata this flow never consults.
    /// </remarks>
    internal static OpenIdConnectConfiguration CloneWithTokenEndpoint(
        OpenIdConnectConfiguration source,
        string tokenEndpoint)
    {
        var copy = new OpenIdConnectConfiguration
        {
            Issuer = source.Issuer,
            AuthorizationEndpoint = source.AuthorizationEndpoint,
            TokenEndpoint = tokenEndpoint,
            UserInfoEndpoint = source.UserInfoEndpoint,
            EndSessionEndpoint = source.EndSessionEndpoint,
            JwksUri = source.JwksUri,
            JsonWebKeySet = source.JsonWebKeySet,
        };
        foreach (var key in source.SigningKeys) copy.SigningKeys.Add(key);
        return copy;
    }
}
