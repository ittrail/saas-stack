namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// Builds the parts of a declaration that can be derived from what the app is already
/// configured with, so the declaration cannot drift from the running configuration.
/// </summary>
public static class AppDeclarationBuilder
{
    /// <summary>
    /// Fill in <c>app_id</c>, the redirect URI and the web origin from the sign-in
    /// options.
    /// </summary>
    /// <remarks>
    /// The redirect URI is built by joining <see cref="SaasStackAuthOptions.AppUrl"/>
    /// and <see cref="SaasStackAuthOptions.CallbackPath"/> — the same two values the
    /// handler joins to produce the URI it actually sends — so a declared URI and a used
    /// URI cannot disagree. That is the failure this exists to prevent: registered
    /// redirect URIs are written once at onboarding, and a later domain change does not
    /// revisit them, so a mismatch shows up as Keycloak's
    /// <c>Invalid parameter: redirect_uri</c> before the app sees anything.
    /// </remarks>
    /// <param name="declaration">The declaration to fill in. Existing values are kept.</param>
    /// <param name="auth">The configured sign-in options.</param>
    /// <returns>The same declaration, for chaining.</returns>
    /// <exception cref="SaasStackException"><see cref="SaasStackAuthOptions.AppUrl"/> is not set.</exception>
    public static AppDeclaration FromAuthOptions(this AppDeclaration declaration, SaasStackAuthOptions auth)
    {
        ArgumentNullException.ThrowIfNull(declaration);
        ArgumentNullException.ThrowIfNull(auth);

        if (string.IsNullOrWhiteSpace(auth.AppUrl))
        {
            throw new SaasStackException(
                SaasStackErrorCode.InvalidOptions,
                "SaasStackAuthOptions.AppUrl must be set to derive a redirect URI; there is nothing else "
                + "that knows the app's public origin at startup, before a request exists");
        }

        var appUrl = auth.AppUrl.TrimEnd('/');

        if (string.IsNullOrWhiteSpace(declaration.AppId)) declaration.AppId = auth.EffectiveAppId;

        var callback = appUrl + auth.CallbackPath;
        if (!declaration.Auth.RedirectUris.Contains(callback, StringComparer.Ordinal))
        {
            declaration.Auth.RedirectUris.Add(callback);
        }

        // The realm drops post_logout_redirect_uri unless it matches a registered
        // redirect URI, so the signed-out landing page has to be declared too — a
        // logout that silently strands the user on Keycloak's own page is this rule
        // going unnoticed.
        var signedOut = appUrl + auth.SignedOutCallbackPath;
        if (!declaration.Auth.RedirectUris.Contains(signedOut, StringComparer.Ordinal))
        {
            declaration.Auth.RedirectUris.Add(signedOut);
        }

        declaration.Auth.WebOrigins ??= [];
        var origin = Uri.TryCreate(appUrl, UriKind.Absolute, out var uri)
            ? uri.GetLeftPart(UriPartial.Authority)
            : appUrl;
        if (!declaration.Auth.WebOrigins.Contains(origin, StringComparer.Ordinal))
        {
            declaration.Auth.WebOrigins.Add(origin);
        }

        return declaration;
    }
}
