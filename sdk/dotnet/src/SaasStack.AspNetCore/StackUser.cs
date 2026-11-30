namespace SaasStack.AspNetCore;

/// <summary>
/// The identity fields an app actually puts in its session.
/// </summary>
/// <remarks>
/// Deliberately the same shape as the Node SDK's <c>StackUser</c>, so the four SDKs
/// hand a template the same object. <see cref="Subject"/> is the stable user id —
/// key your records on it, never on the email, which a user can change.
/// </remarks>
/// <param name="Subject">The token's <c>sub</c>. Stable for the life of the account.</param>
/// <param name="Email">The <c>email</c> claim, if the realm released it.</param>
/// <param name="EmailVerified">The <c>email_verified</c> claim.</param>
/// <param name="Name">The <c>name</c> claim.</param>
/// <param name="GivenName">The <c>given_name</c> claim.</param>
/// <param name="FamilyName">The <c>family_name</c> claim.</param>
/// <param name="PreferredUsername">The <c>preferred_username</c> claim.</param>
public sealed record StackUser(
    string Subject,
    string? Email = null,
    bool? EmailVerified = null,
    string? Name = null,
    string? GivenName = null,
    string? FamilyName = null,
    string? PreferredUsername = null)
{
    /// <summary>The best human label available, falling back through the name claims to the subject.</summary>
    public string DisplayName =>
        Name ?? PreferredUsername ?? Email
        ?? (GivenName is null && FamilyName is null ? Subject : $"{GivenName} {FamilyName}".Trim());
}
