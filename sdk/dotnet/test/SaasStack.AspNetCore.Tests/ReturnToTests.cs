using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using SaasStack.AspNetCore;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// After a sign-in a person lands on a page of this app, wherever the link that started
/// it came from.
/// </summary>
public class ReturnToTests
{
    /// <summary>Paths of the app; the same list stands in every SDK's tests.</summary>
    public static TheoryData<string> Here => new()
    {
        "/", "/dashboard", "/a/b?x=1&next=https%3A%2F%2Fexample.org#top", "/search?q=a b", "/x//y", "/k\u00e4se",
    };

    /// <summary>Read as a browser reads an address, each of these is or may become another site.</summary>
    public static TheoryData<string> Elsewhere => new()
    {
        "", "dashboard", "example.org", "https://example.org/", "//example.org/", "/\\example.org/", "/\\/example.org/",
        "\\\\example.org/", "/a\\b", "/\t/example.org/", "\t//example.org/", "/\n/example.org/", "/\r\n/example.org/",
        "/\0/example.org/", "/\u0085/example.org/", " //example.org/", "/dashboard\n", "/%2F/example.org/", "/%2fexample.org/",
        "/%5Cexample.org/", "javascript:alert(1)", "https://myapp.example.com.example.org/",
        "https://myapp.example.com@example.org/", "https://myapp.example.com//example.org/",
        "https://myapp.example.com/\\example.org/", "/" + new string('x', 2048),
    };

    [Theory]
    [MemberData(nameof(Here))]
    public async Task APathOfTheAppIsWhereTheUserLands(string path)
    {
        Assert.Equal(path, await LandsOn(path));
        Assert.Equal(path, StackUrls.SafeReturnTo(path));
    }

    [Theory]
    [MemberData(nameof(Elsewhere))]
    public async Task AnythingElseIsTheStartPage(string other)
    {
        Assert.Equal("/", await LandsOn(other));
        Assert.Equal("/", StackUrls.SafeReturnTo(other));
    }

    [Theory]
    [InlineData("https://myapp.example.com/settings?tab=2")] // AppUrl
    [InlineData("https://preview.example.com/settings?tab=2")] // the host of this request
    public async Task TheAppsOwnOriginIsItsPath(string absolute)
    {
        Assert.Equal("/settings?tab=2", await LandsOn(absolute));
    }

    [Fact]
    public async Task AnAppCanStillSendTheUserElsewhereItself()
    {
        var landed = await LandsOn("/x", options => options.ConfigureOpenIdConnect = oidc =>
            oidc.Events.OnTicketReceived = context =>
            {
                context.ReturnUri = "https://other.example.com/";
                return Task.CompletedTask;
            });
        Assert.Equal("https://other.example.com/", landed);
    }

    /// <summary>Where the handler redirects to once the callback has signed the user in.</summary>
    private static async Task<string?> LandsOn(string returnTo, Action<SaasStackAuthOptions>? configure = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSaasStackAuth(o =>
        {
            o.Issuer = "https://auth.example.com/realms/saas-stack";
            o.ClientId = "my-app-app";
            o.AppUrl = "https://myapp.example.com";
            configure?.Invoke(o);
        });
        await using var provider = services.BuildServiceProvider();
        var oidc = provider.GetRequiredService<IOptionsMonitor<OpenIdConnectOptions>>()
            .Get(SaasStackDefaults.AuthenticationScheme);

        var http = new DefaultHttpContext { RequestServices = provider };
        http.Request.Scheme = "https";
        http.Request.Host = new HostString("preview.example.com");
        var ticket = new AuthenticationTicket(new(), new AuthenticationProperties(), SaasStackDefaults.AuthenticationScheme);
        var context = new TicketReceivedContext(
            http,
            new AuthenticationScheme(SaasStackDefaults.AuthenticationScheme, null, typeof(OpenIdConnectHandler)),
            oidc,
            ticket)
        { ReturnUri = returnTo };
        await oidc.Events.TicketReceived(context);
        return context.ReturnUri;
    }
}
