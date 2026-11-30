using System.Text.Json.Serialization;

namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// What the platform API hands back from <c>POST /api/v1/apps</c> (HTTP 201).
/// </summary>
/// <remarks>
/// The body is the onboarding result itself, not wrapped in a <c>data</c> envelope.
/// Only the fields an app has a use for are modelled; the rest is left in
/// <see cref="RegistrationOutcome.RawBody"/>.
/// </remarks>
public sealed class RegistrationResult
{
    /// <summary>The app id, echoed.</summary>
    [JsonPropertyName("appId")]
    public string? AppId { get; set; }

    /// <summary>The display name, echoed.</summary>
    [JsonPropertyName("displayName")]
    public string? DisplayName { get; set; }

    /// <summary>The app's domain, echoed.</summary>
    [JsonPropertyName("domain")]
    public string? Domain { get; set; }

    /// <summary>Always <c>active</c> on success.</summary>
    [JsonPropertyName("status")]
    public string? Status { get; set; }

    /// <summary>
    /// The platform API key — <b>on the first registration only</b>.
    /// </summary>
    /// <remarks>
    /// A converging call returns a body with no <c>apiKey</c> at all, because the key is
    /// not reissued. Treat a null here as "already registered", never as an error, and
    /// never log the value.
    /// </remarks>
    [JsonPropertyName("apiKey")]
    public string? ApiKey { get; set; }

    /// <summary>The auth tenant and the OIDC client the stack created for this app.</summary>
    [JsonPropertyName("auth")]
    public RegistrationAuthResult? Auth { get; set; }

    /// <summary>When the registration was recorded.</summary>
    [JsonPropertyName("createdAt")]
    public string? CreatedAt { get; set; }
}

/// <summary>The auth half of the onboarding result.</summary>
public sealed class RegistrationAuthResult
{
    /// <summary>The auth gateway's tenant id for this app.</summary>
    [JsonPropertyName("tenantId")]
    public string? TenantId { get; set; }

    /// <summary>Whether the tenant is enabled.</summary>
    [JsonPropertyName("enabled")]
    public bool? Enabled { get; set; }

    /// <summary>The OIDC client, which is what sign-in needs.</summary>
    [JsonPropertyName("client")]
    public RegistrationClientResult? Client { get; set; }
}

/// <summary>The OIDC client the stack created or converged.</summary>
public sealed class RegistrationClientResult
{
    /// <summary>
    /// The client id, always <c>&lt;app_id&gt;-app</c>.
    /// </summary>
    [JsonPropertyName("clientId")]
    public string? ClientId { get; set; }

    /// <summary>
    /// The client secret, or null for a public client.
    /// </summary>
    /// <remarks>
    /// This is where an app's OIDC secret comes from. It is a credential: keep it out of
    /// logs, and prefer feeding it to configuration over holding it in a field.
    /// </remarks>
    [JsonPropertyName("secret")]
    public string? Secret { get; set; }

    /// <summary>The redirect URIs now registered — the ones the app declared.</summary>
    [JsonPropertyName("redirectUris")]
    public IList<string>? RedirectUris { get; set; }
}

/// <summary>
/// The result of one self-registration attempt, success or failure.
/// </summary>
/// <remarks>
/// Registration must never fail startup, so the client returns an outcome rather than
/// throwing. An app that wants to react to a failure inspects
/// <see cref="Exception"/>; an app that does not can ignore this entirely.
/// </remarks>
public sealed class RegistrationOutcome
{
    /// <summary>Whether the stack accepted the declaration.</summary>
    public bool Succeeded { get; init; }

    /// <summary>The parsed result, on success.</summary>
    public RegistrationResult? Result { get; init; }

    /// <summary>The raw response body, for logging a failure or reading an unmodelled field.</summary>
    public string? RawBody { get; init; }

    /// <summary>The HTTP status, when a response was received at all.</summary>
    public int? Status { get; init; }

    /// <summary>Why it failed.</summary>
    public SaasStackException? Exception { get; init; }

    /// <summary>
    /// Whether this call created the app rather than converging an existing one.
    /// </summary>
    /// <remarks>
    /// The platform API signals it by returning the platform API key, which it issues
    /// exactly once.
    /// </remarks>
    public bool IsFirstRegistration => Result?.ApiKey is { Length: > 0 };
}
