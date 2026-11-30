namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// Carries the OIDC client secret from self-registration to the sign-in handler, so an
/// app runs from a cold start with nothing configured.
/// </summary>
/// <remarks>
/// <para>
/// The problem this solves: on a first boot there IS no client secret. It does not
/// exist until the stack creates the realm client, which happens in the background,
/// after the host has started. Without it a sign-in dies at the pushed authorization
/// request with <c>invalid_request</c> and at the token endpoint with
/// <c>unauthorized_client / Invalid client credentials</c>. Go hands the secret through
/// <c>Config.ClientSecretFunc</c> and Python through a callable; the .NET SDK needs its
/// own answer because ASP.NET Core's options model has no callable secret.
/// </para>
/// <para>
/// <b>What ASP.NET Core does and does not allow.</b> <c>OpenIdConnectOptions.ClientSecret</c>
/// is a plain <c>string</c>, bound once when the named options instance is first
/// materialised — there is no <c>Func&lt;string&gt;</c> overload and no
/// <c>IOptionsChangeTokenSource</c> that would re-run the handler's own
/// <c>InitializeAsync</c>. So the secret genuinely cannot be *configured* after startup.
/// What the framework does support is reaching the values at REQUEST time through the
/// handler's event model, which is exactly what it is for: every event carries the
/// resolved options and the outgoing protocol message, and the handler reads both AFTER
/// the event returns. The SDK fills the secret in there — see
/// <c>SaasStackExtensions.ApplyDiscoveredClientSecret</c> — so nothing mutates
/// configuration and nothing needs a restart.
/// </para>
/// <para>
/// It is a singleton, published to exactly once per registration. Reading it is
/// lock-free; the secret is never logged.
/// </para>
/// </remarks>
public sealed class StackClientSecretProvider
{
    private readonly TaskCompletionSource<string?> _settled =
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private volatile string? _secret;

    /// <summary>
    /// How long a sign-in waits for a registration that is still in flight.
    /// </summary>
    /// <remarks>
    /// A cold start races the first sign-in: the browser can reach <c>/auth/login</c>
    /// before the platform API has answered. Waiting turns that race into a slightly
    /// slow first sign-in instead of a failed one. Bounded, because a stack that is
    /// unreachable must make requests fail, never hang — set from
    /// <see cref="SaasStackRegistrationOptions.Timeout"/>, since waiting longer than one
    /// registration attempt can take is waiting for nothing.
    /// </remarks>
    public TimeSpan WaitTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>The secret discovered so far, or null while registration is in flight.</summary>
    public string? Secret => _secret;

    /// <summary>Whether a non-empty secret has been discovered.</summary>
    public bool HasSecret => _secret is { Length: > 0 };

    /// <summary>Whether the registration has finished, successfully or not.</summary>
    public bool IsSettled => _settled.Task.IsCompleted;

    /// <summary>
    /// Publish the outcome of one registration. Idempotent: the first call wins.
    /// </summary>
    /// <param name="secret">
    /// The client secret, or null when the registration failed or the stack made this a
    /// public client. Null settles the wait too — a failure must release a waiting
    /// sign-in, not hold it for the timeout.
    /// </param>
    public void Publish(string? secret)
    {
        if (secret is { Length: > 0 }) _secret = secret;
        _settled.TrySetResult(secret);
    }

    /// <summary>
    /// The secret, waiting up to <see cref="WaitTimeout"/> for a registration still in
    /// flight.
    /// </summary>
    /// <returns>The secret, or null if none was discovered before the wait elapsed.</returns>
    public async Task<string?> GetAsync(CancellationToken cancellationToken = default)
    {
        if (_secret is { Length: > 0 }) return _secret;
        if (_settled.Task.IsCompleted) return _secret;

        var completed = await Task.WhenAny(
            _settled.Task,
            Task.Delay(WaitTimeout, cancellationToken)).ConfigureAwait(false);

        // Either the registration settled, or the wait elapsed — and in both cases the
        // answer is whatever is known now. A sign-in that proceeds without a secret gets
        // a clear refusal from the realm; one that waits forever gets nothing.
        _ = completed;
        return _secret;
    }
}
