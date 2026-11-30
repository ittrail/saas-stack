namespace SaasStack.AspNetCore;

/// <summary>
/// Why a stack operation failed, machine-readable.
/// </summary>
/// <remarks>
/// The Node SDK's <c>OidcErrorCode</c> covers the whole sign-in flow because that
/// package implements it. Here the OpenIdConnect handler owns the flow and raises
/// its own exceptions, so this enum covers only what this SDK owns: the options it
/// validates, the issuer check it performs on the discovery document, and
/// self-registration. Codes that overlap keep the Node spelling.
/// </remarks>
public enum SaasStackErrorCode
{
    /// <summary>An option is missing or inconsistent; the app cannot start.</summary>
    InvalidOptions,

    /// <summary>The realm's discovery document could not be fetched or is not usable.</summary>
    DiscoveryFailed,

    /// <summary>
    /// The discovery document advertises an <c>issuer</c> that is not the one this app
    /// was configured for. Every token's <c>iss</c> is checked against the configured
    /// value, so a mismatch would either reject every real token or accept one from the
    /// wrong realm. It is a refuse-to-start condition, not a warning.
    /// </summary>
    IssuerMismatch,

    /// <summary>The platform API refused or could not be reached for self-registration.</summary>
    RegistrationFailed,
}

/// <summary>
/// One exception type for the parts of the flow this SDK owns.
/// </summary>
public sealed class SaasStackException : Exception
{
    /// <summary>Machine-readable reason.</summary>
    public SaasStackErrorCode Code { get; }

    /// <summary>HTTP status of the failed request, when there was one.</summary>
    public int? Status { get; }

    /// <summary>The raw response body of a failed request, for logging.</summary>
    public string? Details { get; }

    /// <summary>Create an exception.</summary>
    public SaasStackException(
        SaasStackErrorCode code,
        string message,
        int? status = null,
        string? details = null,
        Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
        Status = status;
        Details = details;
    }
}
