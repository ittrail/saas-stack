using SaasStack.AspNetCore;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// The two links an app owes its users. Both are strings this SDK builds, so both are
/// this SDK's to get right — and both have a failure mode that is silent rather than
/// loud, which is why they are tested character for character.
/// </summary>
public class StackUrlsTests
{
    private const string Issuer = "https://auth.example.com/realms/saas-stack";

    [Fact]
    public void AccountUrl_WithNoOptions_IsTheBareConsole()
    {
        Assert.Equal("https://auth.example.com/realms/saas-stack/account/", StackUrls.AccountUrl(Issuer));
    }

    [Fact]
    public void AccountUrl_DoesNotLeaveATrailingQuestionMark()
    {
        // An empty query string must be absent, not `?`. The Node SDK produces the bare
        // URL, and the four SDKs' outputs are meant to be comparable.
        Assert.DoesNotContain('?', StackUrls.AccountUrl(Issuer, new AccountUrlOptions()));
    }

    [Fact]
    public void AccountUrl_TrimsATrailingSlashFromTheIssuer()
    {
        Assert.Equal(StackUrls.AccountUrl(Issuer), StackUrls.AccountUrl(Issuer + "/"));
    }

    [Fact]
    public void AccountUrl_CarriesTheReferrerPairAndTheKeycloakLocaleParameter()
    {
        var url = StackUrls.AccountUrl(Issuer, new AccountUrlOptions
        {
            Referrer = "myapp-app",
            ReferrerUri = "https://myapp.example.com",
            Locale = "de",
        });

        Assert.Equal(
            "https://auth.example.com/realms/saas-stack/account/"
            + "?referrer=myapp-app&referrer_uri=https%3A%2F%2Fmyapp.example.com&kc_locale=de",
            url);
    }

    [Fact]
    public void AccountUrl_UsesKcLocaleNotLocale()
    {
        // The account console reads `kc_locale`. A plain `locale` is accepted by the URL
        // and ignored by Keycloak, which is exactly the kind of silent nothing this
        // asserts against.
        var url = StackUrls.AccountUrl(Issuer, new AccountUrlOptions { Locale = "de" });
        Assert.Contains("kc_locale=de", url);
        Assert.DoesNotContain("?locale=", url);
    }

    [Fact]
    public void AccountUrl_OmitsEmptyOptions()
    {
        var url = StackUrls.AccountUrl(Issuer, new AccountUrlOptions { Referrer = "myapp-app", ReferrerUri = "" });
        Assert.Equal("https://auth.example.com/realms/saas-stack/account/?referrer=myapp-app", url);
    }

    [Fact]
    public void PlanUrl_IsThePortalOriginNotTheRealmIssuer()
    {
        Assert.Equal(
            "https://auth.example.com/apps/myapp/plan",
            StackUrls.PlanUrl("https://auth.example.com", "myapp"));
    }

    [Fact]
    public void PlanUrl_AddsTheLocaleAsPlainLocale()
    {
        Assert.Equal(
            "https://auth.example.com/apps/myapp/plan?locale=de",
            StackUrls.PlanUrl("https://auth.example.com/", "myapp", "de"));
    }

    [Fact]
    public void PlanUrl_EscapesTheAppId()
    {
        Assert.Equal(
            "https://auth.example.com/apps/my%2Fapp/plan",
            StackUrls.PlanUrl("https://auth.example.com", "my/app"));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public void PlanUrl_RefusesAnEmptyAppId(string appId)
    {
        Assert.Throws<ArgumentException>(() => StackUrls.PlanUrl("https://auth.example.com", appId));
    }

    [Fact]
    public void CancelUrl_IsTheAppsCancellationPage()
    {
        Assert.Equal("https://auth.example.com/apps/myapp/cancel", StackUrls.CancelUrl("https://auth.example.com/", "myapp"));
        Assert.Equal(
            "https://auth.example.com/apps/a%20b/cancel?lang=de",
            StackUrls.CancelUrl("https://auth.example.com", "a b", "de"));
        Assert.Throws<ArgumentException>(() => StackUrls.CancelUrl("https://auth.example.com", " "));
    }

    [Fact]
    public void DeleteAccountUrl_IsTheStacksDeletionPage()
    {
        Assert.Equal("https://auth.example.com/account/delete", StackUrls.DeleteAccountUrl("https://auth.example.com/"));
        Assert.Equal(
            "https://auth.example.com/account/delete?app=myapp&lang=fr",
            StackUrls.DeleteAccountUrl("https://auth.example.com", "myapp", "fr"));
        Assert.Equal(
            "https://auth.example.com/account/delete?lang=es",
            StackUrls.DeleteAccountUrl("https://auth.example.com", lang: "es"));
    }

    [Fact]
    public void Links_FillInTheCancellationAndDeletionLinksFromTheAuthOptions()
    {
        var links = new SaasStackLinks(new SaasStackAuthOptions
        {
            Issuer = Issuer,
            ClientId = "myapp-app",
            AppId = "myapp",
            PortalBaseUrl = "https://portal.example.com/",
        });

        Assert.Equal("https://portal.example.com/apps/myapp/cancel", links.CancelUrl());
        Assert.Equal("https://portal.example.com/apps/myapp/cancel?lang=de", links.CancelUrl("de"));
        Assert.Equal("https://portal.example.com/account/delete?app=myapp", links.DeleteAccountUrl());
        Assert.Equal("https://portal.example.com/account/delete?app=myapp&lang=es", links.DeleteAccountUrl("es"));
    }

    [Fact]
    public void Links_FillInTheReferrerPairFromTheAuthOptions()
    {
        var options = new SaasStackAuthOptions
        {
            Issuer = Issuer,
            ClientId = "myapp-app",
            AppId = "myapp",
            AppUrl = "https://myapp.example.com",
        };
        var links = new SaasStackLinks(options);

        Assert.Equal(
            "https://auth.example.com/realms/saas-stack/account/"
            + "?referrer=myapp-app&referrer_uri=https%3A%2F%2Fmyapp.example.com",
            links.AccountUrl());
        // The portal origin defaults to the issuer's origin, without the realm path.
        Assert.Equal("https://auth.example.com/apps/myapp/plan", links.PlanUrl());
    }

    [Fact]
    public void Links_PreferAnExplicitPortalBaseUrl()
    {
        var links = new SaasStackLinks(new SaasStackAuthOptions
        {
            Issuer = Issuer,
            ClientId = "myapp-app",
            AppId = "myapp",
            PortalBaseUrl = "https://portal.example.com/",
        });

        Assert.Equal("https://portal.example.com/apps/myapp/plan", links.PlanUrl());
    }

    [Fact]
    public void Links_FallBackToTheClientIdWhenNoAppIdIsSet()
    {
        var links = new SaasStackLinks(new SaasStackAuthOptions { Issuer = Issuer, ClientId = "myapp-app" });
        Assert.Equal("https://auth.example.com/apps/myapp-app/plan", links.PlanUrl());
    }
}
