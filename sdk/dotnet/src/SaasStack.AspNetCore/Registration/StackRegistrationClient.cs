using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// The <c>POST /api/v1/apps</c> client.
/// </summary>
/// <remarks>
/// <para>
/// Safe to call on every boot. The platform API treats an existing app as a state to
/// converge to rather than a conflict, merging the config block so an omitted section
/// keeps its stored value.
/// </para>
/// <para>
/// It returns an outcome instead of throwing, because the caller is a startup path and
/// a stack that is briefly unreachable must not stop an app from serving. The
/// declaration is convergent, so the next restart makes it true again.
/// </para>
/// </remarks>
public sealed class StackRegistrationClient
{
    /// <summary>The name under which this client's <see cref="HttpClient"/> is registered.</summary>
    public const string HttpClientName = "SaasStack.Registration";

    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        PropertyNameCaseInsensitive = true,
    };

    private readonly HttpClient _http;

    /// <summary>Create a client over a caller-supplied <see cref="HttpClient"/>.</summary>
    public StackRegistrationClient(HttpClient http)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
    }

    /// <summary>
    /// Serialize a declaration exactly as it goes on the wire.
    /// </summary>
    /// <remarks>
    /// Public so a test — or an operator debugging a 400 — can see the payload without
    /// making the call.
    /// </remarks>
    public static string SerializeDeclaration(AppDeclaration declaration)
    {
        ArgumentNullException.ThrowIfNull(declaration);
        return JsonSerializer.Serialize(declaration, SerializerOptions);
    }

    /// <summary>
    /// Declare this app to the stack.
    /// </summary>
    /// <param name="options">The platform URL, admin key and declaration.</param>
    /// <param name="cancellationToken">Cancels the attempt.</param>
    /// <returns>The outcome. Never throws for a network or HTTP failure.</returns>
    public async Task<RegistrationOutcome> RegisterAsync(
        SaasStackRegistrationOptions options,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();

        var url = $"{options.PlatformUrl.TrimEnd('/')}/api/v1/apps";
        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = JsonContent.Create(options.Declaration, options: SerializerOptions),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", options.Credential);

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(options.Timeout);

        HttpResponseMessage response;
        try
        {
            response = await _http.SendAsync(request, timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return new RegistrationOutcome
            {
                Succeeded = false,
                Exception = new SaasStackException(
                    SaasStackErrorCode.RegistrationFailed,
                    $"self-registration at {url} could not be delivered: {ex.Message}",
                    innerException: ex),
            };
        }

        using (response)
        {
            var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            var status = (int)response.StatusCode;

            if (!response.IsSuccessStatusCode)
            {
                var reason = status == 403 && options.UsesAppKey
                    ? $"the stack refused this app's own key for {url} (403): the key lacks the register scope or belongs "
                      + "to a different app. A key from a first registration carries the scope; otherwise register once "
                      + "with PLATFORM_ADMIN_KEY, or mint a key with the register scope"
                    : $"the stack refused this app's declaration: {url} returned {status}";
                return new RegistrationOutcome
                {
                    Succeeded = false,
                    Status = status,
                    RawBody = body,
                    Exception = new SaasStackException(SaasStackErrorCode.RegistrationFailed, reason, status, body),
                };
            }

            RegistrationResult? result = null;
            try
            {
                result = JsonSerializer.Deserialize<RegistrationResult>(body, SerializerOptions);
            }
            catch (JsonException)
            {
                // A 2xx with an unreadable body still means the stack accepted the
                // declaration; the parse is a convenience, not the contract.
            }

            return new RegistrationOutcome { Succeeded = true, Status = status, RawBody = body, Result = result };
        }
    }
}
