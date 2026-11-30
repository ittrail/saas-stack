using System.Security.Claims;
using SaasStack.AspNetCore;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// The claim helpers. Nothing here verifies a token — the OpenIdConnect handler does
/// that — so what is tested is the reading, and specifically the two rules about
/// <c>app_access_*</c> that have bitten inside the stack repo.
/// </summary>
public class ClaimsTests
{
    private static ClaimsPrincipal Principal(params (string Type, string Value)[] claims) =>
        new(new ClaimsIdentity(claims.Select(c => new Claim(c.Type, c.Value)), "test"));

    [Fact]
    public void GetStackUser_ReadsTheProtocolClaimNames()
    {
        var user = Principal(
            ("sub", "d5f6b0e2-1111-2222-3333-444455556666"),
            ("email", "ada@example.com"),
            ("email_verified", "true"),
            ("name", "Ada Lovelace"),
            ("given_name", "Ada"),
            ("family_name", "Lovelace"),
            ("preferred_username", "ada")).GetStackUser();

        Assert.Equal("d5f6b0e2-1111-2222-3333-444455556666", user.Subject);
        Assert.Equal("ada@example.com", user.Email);
        Assert.True(user.EmailVerified);
        Assert.Equal("Ada Lovelace", user.Name);
        Assert.Equal("Ada", user.GivenName);
        Assert.Equal("Lovelace", user.FamilyName);
        Assert.Equal("ada", user.PreferredUsername);
        Assert.Equal("Ada Lovelace", user.DisplayName);
    }

    [Fact]
    public void GetStackUser_FallsBackToTheMappedClaimTypes()
    {
        // An app that leaves .NET's inbound claim map on gets the SOAP-era URIs. The
        // helper reads either, so it does not depend on that one option.
        var user = Principal(
            (ClaimTypes.NameIdentifier, "sub-1"),
            (ClaimTypes.Email, "ada@example.com")).GetStackUser();

        Assert.Equal("sub-1", user.Subject);
        Assert.Equal("ada@example.com", user.Email);
    }

    [Fact]
    public void GetStackUser_WithoutASubjectThrows()
    {
        Assert.Throws<InvalidOperationException>(() => Principal(("email", "a@b.c")).GetStackUser());
    }

    [Fact]
    public void GetStackUser_LeavesEmailVerifiedNullWhenTheRealmDidNotSendIt()
    {
        Assert.Null(Principal(("sub", "s")).GetStackUser().EmailVerified);
    }

    [Fact]
    public void DisplayName_FallsBackThroughTheNameClaimsToTheSubject()
    {
        Assert.Equal("ada", new StackUser("s", PreferredUsername: "ada").DisplayName);
        Assert.Equal("a@b.c", new StackUser("s", Email: "a@b.c").DisplayName);
        Assert.Equal("Ada Lovelace", new StackUser("s", GivenName: "Ada", FamilyName: "Lovelace").DisplayName);
        Assert.Equal("s", new StackUser("s").DisplayName);
    }

    [Fact]
    public void AppAccess_ListsTheAppsSortedAndDeduplicated()
    {
        var apps = Principal(
            ("sub", "s"),
            ("app_access_example", "1"),
            ("app_access_admin-portal", "1"),
            ("app_access_example", "1"),
            ("email", "a@b.c")).AppAccess();

        Assert.Equal(["admin-portal", "example"], apps);
    }

    [Fact]
    public void AppAccess_IsPresenceNotValue()
    {
        // The gateway writes the string "1" and nothing reads it. A value of "0", "false"
        // or "" still means the user has signed into that app, so a truthiness test here
        // would deny access to a real user.
        var principal = Principal(("sub", "s"), ("app_access_example", "0"), ("app_access_other", ""));

        Assert.Equal(["example", "other"], principal.AppAccess());
        Assert.True(principal.HasAppAccess("example"));
        Assert.True(principal.HasAppAccess("other"));
    }

    [Fact]
    public void AppAccess_DoesNotMatchAPrefixOfAnAppId()
    {
        var principal = Principal(("sub", "s"), ("app_access_example-staging", "1"));

        Assert.False(principal.HasAppAccess("example"));
        Assert.True(principal.HasAppAccess("example-staging"));
    }

    [Fact]
    public void AppAccess_IsEmptyWhenTheTokenCarriesNoSuchClaim()
    {
        // Not an error. Onboarding puts the mapper on the app's own client, so a token
        // normally carries it; a client that predates the mapper, and a user's very
        // first sign-in, do not. An app that needs the answer then asks the gateway.
        Assert.Empty(Principal(("sub", "s"), ("email", "a@b.c")).AppAccess());
        Assert.False(Principal(("sub", "s")).HasAppAccess("example"));
    }

    [Fact]
    public void RealmRoles_ReadsKeycloaksNestedClaim()
    {
        var principal = Principal(
            ("sub", "s"),
            ("realm_access", """{"roles":["offline_access","admin","uma_authorization"]}"""));

        Assert.Equal(["offline_access", "admin", "uma_authorization"], principal.RealmRoles());
        Assert.True(principal.HasRealmRole("admin"));
        Assert.False(principal.HasRealmRole("Admin"));
    }

    [Fact]
    public void RealmRoles_IsEmptyForAMissingOrMalformedClaim()
    {
        Assert.Empty(Principal(("sub", "s")).RealmRoles());
        Assert.Empty(Principal(("sub", "s"), ("realm_access", "not json")).RealmRoles());
        Assert.Empty(Principal(("sub", "s"), ("realm_access", "{}")).RealmRoles());
        Assert.Empty(Principal(("sub", "s"), ("realm_access", """{"roles":"admin"}""")).RealmRoles());
        Assert.Empty(Principal(("sub", "s"), ("realm_access", "[1,2]")).RealmRoles());
    }

    [Fact]
    public void RealmRoles_SkipsNonStringEntries()
    {
        Assert.Equal(
            ["admin"],
            ClaimsPrincipalExtensions.ParseRealmRoles("""{"roles":["admin", 7, null, ""]}"""));
    }
}
