using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// Announces this app to the stack at startup.
/// </summary>
/// <remarks>
/// <para>
/// The point is that deploying the app is enough: it declares itself on every start,
/// and auth, billing, licensing and MCP are configured from what it declares. Nobody
/// opens the stack's admin portal to wire up a new instance.
/// </para>
/// <para>
/// <b>It never blocks startup and never fails it.</b> <c>StartAsync</c> returns as soon
/// as the work is handed to a background task, and every exception on that task —
/// including one thrown by the app's own <c>OnRegistered</c> callback — is logged and
/// swallowed. A stack that is briefly unreachable must not stop this app from serving
/// requests, and the declaration is convergent, so the next restart makes it true
/// again.
/// </para>
/// </remarks>
public sealed class StackRegistrationHostedService : IHostedService, IDisposable
{
    private readonly StackRegistrationClient _client;
    private readonly SaasStackRegistrationOptions _options;
    private readonly ILogger<StackRegistrationHostedService> _logger;
    private readonly StackClientSecretProvider? _secrets;
    private readonly CancellationTokenSource _stopping = new();
    private Task? _task;

    /// <summary>Create the hosted service.</summary>
    /// <param name="client">The platform API client.</param>
    /// <param name="options">What to declare, and where.</param>
    /// <param name="logger">Where the outcome is reported.</param>
    /// <param name="secrets">
    /// Where the discovered OIDC client secret is published, so the sign-in handler can
    /// use it without a restart. Optional: an app that registers but signs in with some
    /// other scheme does not need one.
    /// </param>
    public StackRegistrationHostedService(
        StackRegistrationClient client,
        SaasStackRegistrationOptions options,
        ILogger<StackRegistrationHostedService> logger,
        StackClientSecretProvider? secrets = null)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _logger = logger ?? throw new ArgumentNullException(nameof(logger));
        _secrets = secrets;
    }

    /// <summary>
    /// The task the registration runs on. Exposed so a test can await what production
    /// deliberately does not.
    /// </summary>
    internal Task? RegistrationTask => _task;

    /// <inheritdoc />
    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (!_options.Enabled)
        {
            _logger.LogInformation("saas-stack self-registration is disabled; not declaring this app");
            // Nothing will ever be discovered, so release anything that would wait for
            // it rather than making every sign-in pay the timeout.
            _secrets?.Publish(null);
            return Task.CompletedTask;
        }

        // Deliberately not awaited. Registration is not on the critical path of serving
        // a request, and a slow platform API must not become a slow deploy.
        _task = Task.Run(() => RunAsync(_stopping.Token), CancellationToken.None);
        return Task.CompletedTask;
    }

    private async Task RunAsync(CancellationToken cancellationToken)
    {
        try
        {
            var outcome = await _client.RegisterAsync(_options, cancellationToken).ConfigureAwait(false);

            // FIRST, before the app's own callback and before the log line: a sign-in
            // may already be waiting on it. A failure publishes null, which releases the
            // waiter with a clear refusal instead of the full timeout.
            _secrets?.Publish(outcome.Result?.Auth?.Client?.Secret);

            if (!outcome.Succeeded)
            {
                _logger.LogError(
                    outcome.Exception,
                    "saas-stack self-registration failed for app {AppId}; the app is serving anyway. status={Status} body={Body}",
                    _options.Declaration.AppId, outcome.Status, Truncate(outcome.RawBody));
            }
            else
            {
                _logger.LogInformation(
                    "registered with the saas stack: app={AppId} first={First} clientId={ClientId} tiers={Tiers} mcp={Mcp}",
                    _options.Declaration.AppId,
                    outcome.IsFirstRegistration,
                    outcome.Result?.Auth?.Client?.ClientId,
                    _options.Declaration.Billing?.Tiers?.Count ?? 0,
                    _options.Declaration.Mcp is not null);
            }

            if (_options.OnRegistered is { } callback)
            {
                await callback(outcome, cancellationToken).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // The host is shutting down mid-registration. Nothing to report.
        }
        catch (Exception ex)
        {
            // Includes a SaasStackException from options validation and anything the
            // app's own callback threw. Nothing here is allowed to reach the host.
            _secrets?.Publish(null);
            _logger.LogError(ex, "saas-stack self-registration threw; the app is serving anyway");
        }
    }

    /// <inheritdoc />
    public async Task StopAsync(CancellationToken cancellationToken)
    {
        await _stopping.CancelAsync().ConfigureAwait(false);
        if (_task is null) return;
        // Give the in-flight attempt the shutdown budget, but never hold the host open
        // for it.
        var completed = await Task.WhenAny(_task, Task.Delay(Timeout.Infinite, cancellationToken))
            .ConfigureAwait(false);
        if (completed == _task) await _task.ConfigureAwait(false);
    }

    /// <inheritdoc />
    public void Dispose() => _stopping.Dispose();

    private static string? Truncate(string? body) =>
        body is { Length: > 2000 } ? body[..2000] + "…" : body;
}
