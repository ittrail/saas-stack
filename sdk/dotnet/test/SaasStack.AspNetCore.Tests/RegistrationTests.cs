using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging.Abstractions;
using SaasStack.AspNetCore;
using SaasStack.AspNetCore.Registration;
using Xunit;

namespace SaasStack.AspNetCore.Tests;

/// <summary>
/// Self-registration: the payload shape, what is deliberately absent from it, the
/// validation, and the promise that nothing here can fail startup.
/// </summary>
public class RegistrationTests
{
    private static AppDeclaration Declaration() => new()
    {
        AppId = "myapp",
        DisplayName = "My App",
        Domain = "myapp.example.com",
        Auth = new AuthDeclaration
        {
            RedirectUris = ["https://myapp.example.com/auth/callback"],
            WebOrigins = ["https://myapp.example.com"],
        },
        Billing = new BillingDeclaration
        {
            TierAfterRegistration = "free",
            Tiers =
            [
                new TierDeclaration
                {
                    Key = "free",
                    DisplayName = new Dictionary<string, string> { ["en"] = "Free" },
                    Features = [new Dictionary<string, string> { ["en"] = "Up to 3 sites" }],
                },
                new TierDeclaration
                {
                    Key = "pro",
                    DisplayName = new Dictionary<string, string> { ["en"] = "Pro" },
                    MonthlyPrice = "9.00",
                    AnnualPrice = "90.00",
                    Currency = "EUR",
                },
            ],
        },
    };

    private static JsonElement Payload(AppDeclaration declaration) =>
        JsonDocument.Parse(StackRegistrationClient.SerializeDeclaration(declaration)).RootElement;

    // ── Payload shape ─────────────────────────────────────────────────────────

    [Fact]
    public void Payload_UsesTheWireNamesTheStackValidates()
    {
        var json = Payload(Declaration());

        // Snake case at the top level, camel case inside the blocks. The platform API's
        // schema is not strict, so a misspelled key is silently dropped rather than
        // rejected — which is why the names are asserted rather than assumed.
        Assert.Equal("myapp", json.GetProperty("app_id").GetString());
        Assert.Equal("My App", json.GetProperty("display_name").GetString());
        Assert.Equal("myapp.example.com", json.GetProperty("domain").GetString());
        Assert.Equal(
            "https://myapp.example.com/auth/callback",
            json.GetProperty("auth").GetProperty("redirectUris")[0].GetString());
        Assert.Equal(
            "https://myapp.example.com",
            json.GetProperty("auth").GetProperty("webOrigins")[0].GetString());
        Assert.Equal("free", json.GetProperty("billing").GetProperty("tierAfterRegistration").GetString());
    }

    [Fact]
    public void Payload_DeclaresNothingTheStackOwns()
    {
        var auth = Payload(Declaration()).GetProperty("auth");

        // The platform API rejects all four with REALM_WIDE_SETTING: they are
        // operator settings on the SHARED realm, not an app's declaration.
        // They are absent from the model by design, not by omission.
        foreach (var owned in new[] { "identityProviders", "passwordPolicy", "mfa", "registrationEnabled" })
        {
            Assert.False(auth.TryGetProperty(owned, out _), $"the declaration must not carry `auth.{owned}`");
        }

        // A declaration that says nothing about its branding must not send an empty
        // `theme`: convergence merges, so an omitted block keeps what is stored.
        Assert.False(Payload(Declaration()).TryGetProperty("theme", out _));
    }

    [Fact]
    public void Payload_DeclaresThemeAndSmtpBecauseBothArePerApp()
    {
        // Neither is realm-wide, though this SDK once claimed both were: the stack
        // stores a theme on the app's OWN client in shared-realm mode, and an app's
        // SMTP block on the app's own record.
        var declaration = Declaration();
        declaration.Theme = new ThemeDeclaration { PrimaryColor = "#f59e0b", LogoUrl = "https://myapp.example.com/logo.svg" };
        declaration.Email = new EmailDeclaration
        {
            Smtp = new SmtpDeclaration { Host = "smtp.myapp.example.com", From = "no-reply@myapp.example.com", Port = 587 },
        };

        var json = Payload(declaration);
        Assert.Equal("#f59e0b", json.GetProperty("theme").GetProperty("primaryColor").GetString());
        Assert.Equal("https://myapp.example.com/logo.svg", json.GetProperty("theme").GetProperty("logoUrl").GetString());

        var smtp = json.GetProperty("email").GetProperty("smtp");
        Assert.Equal("smtp.myapp.example.com", smtp.GetProperty("host").GetString());
        Assert.Equal("no-reply@myapp.example.com", smtp.GetProperty("from").GetString());
        Assert.Equal(587, smtp.GetProperty("port").GetInt32());
        // A password the app has no copy of must not go on the wire as null: the stack
        // keeps the sealed one it stored.
        Assert.False(smtp.TryGetProperty("password", out _));
    }

    [Fact]
    public void Validate_RefusesAnSmtpFromThatIsNotAnAddress()
    {
        var options = new SaasStackRegistrationOptions
        {
            PlatformUrl = "https://platform.saas-stack.example.com",
            AdminKey = new string('k', 32),
            Declaration = Declaration(),
        };
        options.Declaration.Email = new EmailDeclaration
        {
            Smtp = new SmtpDeclaration { Host = "smtp.myapp.example.com", From = "My App" },
        };

        var ex = Assert.Throws<SaasStackException>(options.Validate);
        Assert.Equal(SaasStackErrorCode.InvalidOptions, ex.Code);
    }

    [Fact]
    public void Payload_DeclaresEmailBrandingWithoutAnUndeclaredSmtpBlock()
    {
        var declaration = Declaration();
        declaration.Email = new EmailDeclaration
        {
            FromName = "My App",
            BrandName = "My App",
            SupportEmail = "support@myapp.example.com",
            Templates = new Dictionary<string, EmailTemplateDeclaration>
            {
                ["subscription.started"] = new() { Subject = "Welcome aboard" },
            },
        };

        var email = Payload(declaration).GetProperty("email");
        Assert.Equal("My App", email.GetProperty("fromName").GetString());
        Assert.Equal(
            "Welcome aboard",
            email.GetProperty("templates").GetProperty("subscription.started").GetProperty("subject").GetString());
        // An app that declares no mail server of its own sends no `smtp` block at all,
        // and goes on using the stack's transport.
        Assert.False(email.TryGetProperty("smtp", out _));
    }

    [Fact]
    public void Payload_DeclaresAmountsNotProviderPriceIds()
    {
        var tiers = Payload(Declaration()).GetProperty("billing").GetProperty("tiers");

        var pro = tiers[1];
        Assert.Equal("9.00", pro.GetProperty("monthlyPrice").GetString());
        Assert.Equal("90.00", pro.GetProperty("annualPrice").GetString());
        Assert.Equal("EUR", pro.GetProperty("currency").GetString());

        // A tier with no amount creates no product in the payment provider. That is how
        // a free tier declares itself — the key must be ABSENT, not null or "".
        var free = tiers[0];
        Assert.False(free.TryGetProperty("monthlyPrice", out _));
        Assert.False(free.TryGetProperty("annualPrice", out _));
    }

    [Fact]
    public void Payload_OmitsEveryUnsetOptionalBlock()
    {
        // The registration is convergent and the stack MERGES the config block, so an
        // omitted section keeps its stored value. A null written out as `null` would
        // erase it instead — which is exactly how a self-registering app once wiped its
        // own licensing entitlements on each boot.
        var minimal = new AppDeclaration
        {
            AppId = "myapp",
            DisplayName = "My App",
            Auth = new AuthDeclaration { RedirectUris = ["https://myapp.example.com/auth/callback"] },
        };

        var json = StackRegistrationClient.SerializeDeclaration(minimal);
        Assert.DoesNotContain("null", json);
        foreach (var block in new[] { "billing", "mcp", "licensing", "email", "domain", "webOrigins" })
        {
            Assert.DoesNotContain($"\"{block}\"", json);
        }
    }

    [Fact]
    public void Payload_CarriesTheMcpResourceScopesAndDcr()
    {
        var declaration = Declaration();
        declaration.Mcp = new McpDeclaration
        {
            ResourceUrl = "https://myapp.example.com/mcp",
            Scopes =
            [
                new McpScopeDeclaration
                {
                    Name = "sites:read",
                    DisplayName = new Dictionary<string, string> { ["en"] = "View your sites" },
                },
            ],
            Dcr = new McpDcrDeclaration { Enabled = true, MaxClients = 500, ConsentRequired = true },
        };

        var mcp = Payload(declaration).GetProperty("mcp");
        Assert.Equal("https://myapp.example.com/mcp", mcp.GetProperty("resourceUrl").GetString());
        Assert.Equal("sites:read", mcp.GetProperty("scopes")[0].GetProperty("name").GetString());
        Assert.True(mcp.GetProperty("dcr").GetProperty("enabled").GetBoolean());
        Assert.Equal(500, mcp.GetProperty("dcr").GetProperty("maxClients").GetInt32());
    }

    private static AppDeclaration WithDcr(McpDcrDeclaration dcr)
    {
        var declaration = Declaration();
        declaration.Mcp = new McpDeclaration
        {
            ResourceUrl = "https://myapp.example.com/mcp",
            Scopes = [new McpScopeDeclaration { Name = "sites:read" }],
            Dcr = dcr,
        };
        return declaration;
    }

    [Fact]
    public void Payload_CarriesTheDcrTrustedHostsUnderTheirWireName()
    {
        var dcr = Payload(WithDcr(new McpDcrDeclaration
        {
            Enabled = true,
            TrustedHosts = ["agent.example.com", "tools.example.com"],
        })).GetProperty("mcp").GetProperty("dcr");

        var hosts = dcr.GetProperty("trustedHosts");
        Assert.Equal(JsonValueKind.Array, hosts.ValueKind);
        Assert.Equal(
            new[] { "agent.example.com", "tools.example.com" },
            hosts.EnumerateArray().Select(h => h.GetString()!).ToArray());
    }

    [Fact]
    public void Payload_OmitsUnsetDcrTrustedHostsRatherThanSendingNull()
    {
        // The stack's schema refuses a null for an optional field.
        var declaration = WithDcr(new McpDcrDeclaration { Enabled = true });

        var dcr = Payload(declaration).GetProperty("mcp").GetProperty("dcr");
        Assert.False(dcr.TryGetProperty("trustedHosts", out _));
        Assert.DoesNotContain("null", StackRegistrationClient.SerializeDeclaration(declaration));
    }

    [Fact]
    public void Payload_CarriesLicensingPlansAsTierToEntitlementCaps()
    {
        var declaration = Declaration();
        declaration.Licensing = new LicensingDeclaration
        {
            GraceMonths = 2,
            Plans = new Dictionary<string, IDictionary<string, int>>
            {
                ["pro"] = new Dictionary<string, int> { ["seats"] = 25 },
            },
        };

        var licensing = Payload(declaration).GetProperty("licensing");
        Assert.Equal(2, licensing.GetProperty("graceMonths").GetInt32());
        Assert.Equal(25, licensing.GetProperty("plans").GetProperty("pro").GetProperty("seats").GetInt32());
    }

    // ── Deriving the declaration from the sign-in configuration ───────────────

    [Fact]
    public void FromAuthOptions_DerivesTheRedirectUrisFromTheSameValuesTheHandlerUses()
    {
        var auth = new SaasStackAuthOptions
        {
            Issuer = "https://auth.example.com/realms/saas-stack",
            ClientId = "myapp-app",
            AppId = "myapp",
            AppUrl = "https://myapp.example.com/",
        };

        var declaration = new AppDeclaration { DisplayName = "My App" }.FromAuthOptions(auth);

        Assert.Equal("myapp", declaration.AppId);
        Assert.Equal(
            ["https://myapp.example.com/auth/callback", "https://myapp.example.com/auth/signed-out"],
            declaration.Auth.RedirectUris);
        Assert.Equal(["https://myapp.example.com"], declaration.Auth.WebOrigins);
    }

    [Fact]
    public void FromAuthOptions_IsIdempotent()
    {
        var auth = new SaasStackAuthOptions
        {
            Issuer = "https://auth.example.com/realms/saas-stack",
            ClientId = "myapp-app",
            AppUrl = "https://myapp.example.com",
        };
        var declaration = new AppDeclaration { DisplayName = "My App" }.FromAuthOptions(auth).FromAuthOptions(auth);

        Assert.Equal(2, declaration.Auth.RedirectUris.Count);
        Assert.Single(declaration.Auth.WebOrigins!);
    }

    [Fact]
    public void FromAuthOptions_RequiresAnAppUrl()
    {
        var auth = new SaasStackAuthOptions
        {
            Issuer = "https://auth.example.com/realms/saas-stack",
            ClientId = "myapp-app",
        };
        Assert.Throws<SaasStackException>(() => new AppDeclaration().FromAuthOptions(auth));
    }

    // ── Validation ────────────────────────────────────────────────────────────

    private static SaasStackRegistrationOptions Options(AppDeclaration? declaration = null) => new()
    {
        PlatformUrl = "https://platform.saas-stack.example.com",
        AdminKey = new string('k', 48),
        Declaration = declaration ?? Declaration(),
    };

    [Fact]
    public void Validate_AcceptsAGoodDeclaration()
    {
        Options().Validate();
    }

    [Theory]
    [InlineData("A")]
    [InlineData("MyApp")]
    [InlineData("-myapp")]
    [InlineData("myapp-")]
    [InlineData("my_app")]
    [InlineData("my app")]
    public void Validate_EnforcesTheAppIdRule(string appId)
    {
        var declaration = Declaration();
        declaration.AppId = appId;
        Assert.Contains("AppId", Assert.Throws<SaasStackException>(Options(declaration).Validate).Message);
    }

    [Fact]
    public void Payload_CarriesWhereASignOutLandsAndWhereASignInStarts_AndNeitherWhenUnset()
    {
        var declaration = Declaration();
        declaration.Auth.PostLogoutRedirectUris = ["https://myapp.example.com/signed-out"];
        declaration.Auth.InitiateLoginUri = "https://myapp.example.com/auth/login";
        var auth = Payload(declaration).GetProperty("auth");
        Assert.Equal("https://myapp.example.com/signed-out", auth.GetProperty("postLogoutRedirectUris")[0].GetString());
        Assert.Equal("https://myapp.example.com/auth/login", auth.GetProperty("initiateLoginUri").GetString());

        // Unset, both stay off the wire: an omitted post-logout list keeps Keycloak's
        // "+", and the stack's schema is strict about keys.
        var bare = Payload(Declaration()).GetProperty("auth");
        Assert.False(bare.TryGetProperty("postLogoutRedirectUris", out _));
        Assert.False(bare.TryGetProperty("initiateLoginUri", out _));
    }

    [Fact]
    public void Validate_RequiresAbsoluteSignOutLandingsAndSignInStart()
    {
        var landing = Declaration();
        landing.Auth.PostLogoutRedirectUris = ["/signed-out"];
        Assert.Contains("PostLogoutRedirectUris", Assert.Throws<SaasStackException>(Options(landing).Validate).Message);

        var start = Declaration();
        start.Auth.InitiateLoginUri = "javascript:alert(1)";
        Assert.Contains("InitiateLoginUri", Assert.Throws<SaasStackException>(Options(start).Validate).Message);
    }

    [Fact]
    public void Validate_RequiresAtLeastOneRedirectUri()
    {
        var declaration = Declaration();
        declaration.Auth.RedirectUris = [];
        Assert.Contains("RedirectUris", Assert.Throws<SaasStackException>(Options(declaration).Validate).Message);
    }

    [Fact]
    public void Validate_RequiresAbsoluteRedirectUris()
    {
        var declaration = Declaration();
        declaration.Auth.RedirectUris = ["/auth/callback"];
        Assert.Throws<SaasStackException>(Options(declaration).Validate);

        // On Linux and macOS a leading slash parses as an absolute file:// URI, and a
        // scheme the realm cannot redirect to must be refused everywhere.
        declaration.Auth.RedirectUris = ["file:///auth/callback"];
        Assert.Throws<SaasStackException>(Options(declaration).Validate);
        declaration.Auth.RedirectUris = ["mailto:someone@example.test"];
        Assert.Throws<SaasStackException>(Options(declaration).Validate);
    }

    [Fact]
    public void Validate_RefusesAPriceThatIsNotAnAmount()
    {
        // The failure this catches: pasting a Stripe price id into a field the stack
        // reads as money. It would be accepted as a string and then create a product
        // priced at nothing.
        var declaration = Declaration();
        declaration.Billing!.Tiers![1].MonthlyPrice = "price_1QxYzAbCdEf";

        var ex = Assert.Throws<SaasStackException>(Options(declaration).Validate);
        Assert.Contains("never a provider price id", ex.Message);
    }

    [Fact]
    public void Validate_RefusesACurrencyThatIsNotThreeLetters()
    {
        var declaration = Declaration();
        declaration.Billing!.Tiers![1].Currency = "EURO";
        Assert.Contains("ISO 4217", Assert.Throws<SaasStackException>(Options(declaration).Validate).Message);
    }

    [Fact]
    public void Validate_RefusesAnMcpBlockWithNoScopes()
    {
        var declaration = Declaration();
        declaration.Mcp = new McpDeclaration { ResourceUrl = "https://myapp.example.com/mcp", Scopes = [] };
        Assert.Contains("scopes", Assert.Throws<SaasStackException>(Options(declaration).Validate).Message);
    }

    [Fact]
    public void Validate_RefusesAnAdminKeyTheStackWouldReject()
    {
        var options = Options();
        options.AdminKey = "short";
        Assert.Contains("32 characters", Assert.Throws<SaasStackException>(options.Validate).Message);
    }

    // ── The call ──────────────────────────────────────────────────────────────

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public HttpRequestMessage? LastRequest { get; private set; }
        public string? LastBody { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            LastRequest = request;
            LastBody = request.Content is null
                ? null
                : await request.Content.ReadAsStringAsync(cancellationToken);
            return respond(request);
        }
    }

    private const string CreatedBody = """
        {
          "appId": "myapp",
          "displayName": "My App",
          "status": "active",
          "apiKey": "ssk_test_abc123",
          "auth": {
            "tenantId": "myapp",
            "enabled": true,
            "client": {
              "clientId": "myapp-app",
              "secret": "the-client-secret",
              "redirectUris": ["https://myapp.example.com/auth/callback"]
            }
          },
          "createdAt": "2026-08-31T09:00:00.000Z"
        }
        """;

    [Fact]
    public async Task RegisterAsync_PrefersTheAppKeyOverTheAdminKey()
    {
        var handler = new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.Created)
        {
            Content = new StringContent(CreatedBody),
        });
        var client = new StackRegistrationClient(new HttpClient(handler));

        var options = Options();
        options.AppKey = "ssk_test_own";
        var outcome = await client.RegisterAsync(options);

        Assert.True(outcome.Succeeded);
        Assert.Equal("ssk_test_own", handler.LastRequest!.Headers.Authorization!.Parameter);

        // And the app key alone is enough: the master key can leave the environment.
        options.AdminKey = "";
        options.Validate();
        Assert.True(options.UsesAppKey);
    }

    [Fact]
    public async Task RegisterAsync_NamesTheRegisterScopeOnA403ForTheAppKey()
    {
        var handler = new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.Forbidden)
        {
            Content = new StringContent("{\"error\":\"REGISTER_SCOPE_REQUIRED\"}"),
        });
        var client = new StackRegistrationClient(new HttpClient(handler));
        var options = Options();
        options.AppKey = "ssk_test_old";

        var outcome = await client.RegisterAsync(options);

        Assert.False(outcome.Succeeded);
        Assert.Contains("register scope", outcome.Exception!.Message);
    }

    [Fact]
    public void Validate_RequiresOneCredentialAndAnSskAppKey()
    {
        var neither = Options();
        neither.AdminKey = "";
        Assert.Throws<SaasStackException>(() => neither.Validate());

        var notAnAppKey = Options();
        notAnAppKey.AppKey = new string('k', 48);
        Assert.Throws<SaasStackException>(() => notAnAppKey.Validate());
    }

    [Fact]
    public void Payload_CarriesGdprAndConsents()
    {
        var declaration = new AppDeclaration
        {
            AppId = "myapp",
            DisplayName = "My App",
            Auth = new AuthDeclaration { RedirectUris = ["https://myapp.example.com/auth/callback"] },
            Gdpr = new GdprDeclaration
            {
                DeleteUserUrl = "https://myapp.example.com/gdpr/delete",
                ExportUserDataUrl = "https://myapp.example.com/gdpr/export",
                SuspendUserUrl = "https://myapp.example.com/gdpr/suspend",
                WebhookSecret = new string('s', 40),
            },
            Consents =
            [
                new ConsentDeclaration { Key = "terms", Version = "2026-09-08", Url = "https://myapp.example.com/terms" },
                new ConsentDeclaration { Key = "dpa", Version = "1", Url = "https://myapp.example.com/dpa", Required = true },
            ],
        };
        var options = Options();
        options.Declaration = declaration;
        options.Validate();

        var json = StackRegistrationClient.SerializeDeclaration(declaration);
        Assert.Contains("\"deleteUserUrl\":\"https://myapp.example.com/gdpr/delete\"", json);
        Assert.Contains("\"suspendUserUrl\":\"https://myapp.example.com/gdpr/suspend\"", json);
        Assert.Contains("\"webhookSecret\":\"" + new string('s', 40) + "\"", json);
        Assert.Contains("\"consents\":[{\"key\":\"terms\"", json);
        Assert.Contains("\"required\":true", json);

        // An omitted secret keeps the stored one; an empty consents list reaches the stack.
        declaration.Gdpr.WebhookSecret = null;
        declaration.Gdpr.SuspendUserUrl = null;
        declaration.Consents = [];
        var again = StackRegistrationClient.SerializeDeclaration(declaration);
        Assert.DoesNotContain("webhookSecret", again);
        Assert.DoesNotContain("suspendUserUrl", again);
        Assert.Contains("\"consents\":[]", again);
    }

    [Fact]
    public void Validate_RefusesAShortGdprSecretAndABadConsentKey()
    {
        var shortSecret = Options();
        shortSecret.Declaration.Gdpr = new GdprDeclaration
        {
            DeleteUserUrl = "https://myapp.example.com/d",
            ExportUserDataUrl = "https://myapp.example.com/e",
            WebhookSecret = "short",
        };
        Assert.Throws<SaasStackException>(() => shortSecret.Validate());
        shortSecret.Declaration.Gdpr.WebhookSecret = null;
        shortSecret.Declaration.Gdpr.SuspendUserUrl = "suspend";
        Assert.Throws<SaasStackException>(() => shortSecret.Validate());

        var badKey = Options();
        badKey.Declaration.Consents = [new ConsentDeclaration { Key = "Terms", Version = "1", Url = "https://myapp.example.com/t" }];
        Assert.Throws<SaasStackException>(() => badKey.Validate());
    }

    [Theory]
    [InlineData("ssk_test_made_up\n")]
    [InlineData("ssk_test_made_up\r\n")]
    public async Task RegisterAsync_TakesAKeyWithTheLineBreakOfTheFileItCameFrom(string key)
    {
        string? sent = null;
        var client = new StackRegistrationClient(new HttpClient(new StubHandler(request =>
        {
            sent = request.Headers.Authorization?.ToString();
            return new HttpResponseMessage(HttpStatusCode.Created) { Content = new StringContent(CreatedBody) };
        })));
        var options = Options();
        options.AppKey = key;
        Assert.True((await client.RegisterAsync(options)).Succeeded);
        Assert.Equal("Bearer ssk_test_made_up", sent);
    }

    [Fact]
    public async Task RegisterAsync_PostsToTheAppsEndpointWithTheAdminKeyAsBearer()
    {
        var handler = new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.Created)
        {
            Content = new StringContent(CreatedBody),
        });
        var client = new StackRegistrationClient(new HttpClient(handler));

        var outcome = await client.RegisterAsync(Options());

        Assert.True(outcome.Succeeded);
        Assert.Equal(HttpMethod.Post, handler.LastRequest!.Method);
        Assert.Equal(
            "https://platform.saas-stack.example.com/api/v1/apps",
            handler.LastRequest.RequestUri!.ToString());
        Assert.Equal("Bearer", handler.LastRequest.Headers.Authorization!.Scheme);
        Assert.Equal(new string('k', 48), handler.LastRequest.Headers.Authorization.Parameter);
        Assert.Contains("\"app_id\":\"myapp\"", handler.LastBody);
    }

    [Fact]
    public async Task RegisterAsync_ReadsTheClientSecretAndTheFirstRegistrationSignal()
    {
        var client = new StackRegistrationClient(new HttpClient(
            new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent(CreatedBody),
            })));

        var outcome = await client.RegisterAsync(Options());

        Assert.True(outcome.IsFirstRegistration);
        Assert.Equal("myapp-app", outcome.Result!.Auth!.Client!.ClientId);
        Assert.Equal("the-client-secret", outcome.Result.Auth.Client.Secret);
    }

    [Fact]
    public async Task RegisterAsync_TreatsAConvergingCallAsSuccessEvenWithNoApiKey()
    {
        // The platform API issues the API key exactly once, so a body without it means
        // "already registered" — a normal every-boot outcome, never an error.
        var client = new StackRegistrationClient(new HttpClient(
            new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent("""{"appId":"myapp","status":"active"}"""),
            })));

        var outcome = await client.RegisterAsync(Options());

        Assert.True(outcome.Succeeded);
        Assert.False(outcome.IsFirstRegistration);
        Assert.Null(outcome.Result!.ApiKey);
    }

    [Fact]
    public async Task RegisterAsync_ReturnsAFailureRatherThanThrowingOnA400()
    {
        var client = new StackRegistrationClient(new HttpClient(
            new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.BadRequest)
            {
                Content = new StringContent("""{"error":"Invalid app configuration"}"""),
            })));

        var outcome = await client.RegisterAsync(Options());

        Assert.False(outcome.Succeeded);
        Assert.Equal(400, outcome.Status);
        Assert.Equal(SaasStackErrorCode.RegistrationFailed, outcome.Exception!.Code);
        Assert.Contains("Invalid app configuration", outcome.RawBody);
    }

    [Fact]
    public async Task RegisterAsync_ReturnsAFailureRatherThanThrowingWhenTheStackIsUnreachable()
    {
        var client = new StackRegistrationClient(new HttpClient(
            new StubHandler(_ => throw new HttpRequestException("no route to host"))));

        var outcome = await client.RegisterAsync(Options());

        Assert.False(outcome.Succeeded);
        Assert.Null(outcome.Status);
        Assert.Contains("no route to host", outcome.Exception!.Message);
    }

    [Fact]
    public async Task HostedService_NeverBlocksStartupAndNeverFailsIt()
    {
        // The promise the Go client's comment states and this one must keep: a stack
        // that is briefly unreachable does not stop the app from serving. StartAsync
        // must return before the (here, indefinitely slow) call completes.
        var gate = new TaskCompletionSource();
        var client = new StackRegistrationClient(new HttpClient(new StubHandler(_ =>
        {
            gate.Task.GetAwaiter().GetResult();
            throw new HttpRequestException("connection refused");
        })));

        var service = new StackRegistrationHostedService(
            client, Options(), NullLogger<StackRegistrationHostedService>.Instance);

        var start = service.StartAsync(CancellationToken.None);
        Assert.True(start.IsCompletedSuccessfully);

        gate.SetResult();
        await service.RegistrationTask!;   // the failure is swallowed, not rethrown
        await service.StopAsync(CancellationToken.None);
        service.Dispose();
    }

    [Fact]
    public async Task HostedService_HandsTheOutcomeToTheAppAndSurvivesItThrowing()
    {
        RegistrationOutcome? seen = null;
        var options = Options();
        options.OnRegistered = (outcome, _) =>
        {
            seen = outcome;
            throw new InvalidOperationException("the app's own callback blew up");
        };

        var client = new StackRegistrationClient(new HttpClient(
            new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent(CreatedBody),
            })));

        var service = new StackRegistrationHostedService(
            client, options, NullLogger<StackRegistrationHostedService>.Instance);

        await service.StartAsync(CancellationToken.None);
        await service.RegistrationTask!;

        Assert.NotNull(seen);
        Assert.Equal("the-client-secret", seen!.Result!.Auth!.Client!.Secret);
        service.Dispose();
    }

    [Fact]
    public async Task HostedService_DoesNothingWhenDisabled()
    {
        var options = Options();
        options.Enabled = false;
        var service = new StackRegistrationHostedService(
            new StackRegistrationClient(new HttpClient(new StubHandler(_ => throw new InvalidOperationException()))),
            options,
            NullLogger<StackRegistrationHostedService>.Instance);

        await service.StartAsync(CancellationToken.None);
        Assert.Null(service.RegistrationTask);
        service.Dispose();
    }

    // ── Consumer commerce (docs/paygate-api.md) ──
    //
    // The fields the platform API learnt on 2026-10-23. A registrar that dropped them
    // would make an unlisted promotion tier PUBLIC, without a word; one that sent them
    // under the wrong name is a 400, because the schema is strict.

    private static AppDeclaration CommerceDeclaration() => new()
    {
        AppId = "myapp",
        DisplayName = "My App",
        Auth = new AuthDeclaration { RedirectUris = ["https://myapp.example.com/auth/callback"] },
        Billing = new BillingDeclaration
        {
            TierAfterRegistration = "free",
            RenewalReminder = new RenewalReminderDeclaration { YearlyDays = 14, MonthlyDays = 0 },
            EntitlementWebhookUrl = "https://myapp.example.com/hooks/entitlement",
            Tiers =
            [
                new TierDeclaration { Key = "free", DisplayName = new Dictionary<string, string> { ["en"] = "Free" } },
                new TierDeclaration
                {
                    Key = "alles",
                    DisplayName = new Dictionary<string, string> { ["en"] = "All" },
                    MonthlyPrice = "5.99",
                    AnnualPrice = "49.99",
                    OneTimePrice = "149.99",
                },
                new TierDeclaration
                {
                    Key = "alles-code",
                    DisplayName = new Dictionary<string, string> { ["en"] = "All (code)" },
                    AnnualPrice = "24.99",
                    Listed = false,
                },
            ],
        },
        Email = new EmailDeclaration
        {
            DefaultLocale = "de",
            Templates = new Dictionary<string, EmailTemplateDeclaration>
            {
                ["subscription.started"] = new()
                {
                    Subject = TemplatePart.PerLanguage(new Dictionary<string, string> { ["de"] = "Willkommen", ["en"] = "Welcome" }),
                    Text = "All languages",
                },
                ["purchase.lifetime"] = new() { Subject = TemplatePart.AllLanguages("Yours for good") },
            },
        },
        Consents =
        [
            new ConsentDeclaration
            {
                Key = "terms", Version = "3", Url = "https://myapp.example.com/agb",
                DocumentUrl = "https://myapp.example.com/agb-v3.pdf",
            },
        ],
        Legal = new LegalDeclaration
        {
            CheckoutWaiver = new LegalByKindDeclaration
            {
                Subscription = TemplatePart.PerLanguage(new Dictionary<string, string> { ["de"] = "Ihr Widerrufsrecht bleibt bestehen." }),
                Payment = "https://myapp.example.com/legal/waiver-{lang}.txt",
            },
            TermsLine = TemplatePart.PerLanguage(new Dictionary<string, string> { ["de"] = "Ich habe die [AGB]({url}) gelesen." }),
        },
        Stores = new StoresDeclaration
        {
            Apple = new AppleStoreDeclaration
            {
                BundleId = "test.myapp", IssuerId = "issuer-uuid", KeyId = "KEY123",
                PrivateKey = "-----BEGIN PRIVATE KEY-----apple", AppAppleId = 1234567890, Environment = "sandbox",
                Products = new Dictionary<string, StoreProductsDeclaration>
                {
                    ["alles"] = new() { Monthly = "alles.monthly", Yearly = "alles.yearly", Once = "alles.once" },
                },
            },
            Google = new GoogleStoreDeclaration
            {
                PackageName = "test.myapp", ServiceAccountJson = "{\"type\":\"service_account\"}",
                PubsubAudience = "https://myapp.example.com/push", PushToken = "push-secret",
                Products = new Dictionary<string, StoreProductsDeclaration>
                {
                    ["alles-code"] = new() { Yearly = "alles_code_yearly" },
                },
            },
        },
    };

    [Fact]
    public void Payload_CarriesTheConsumerCommerceFieldsUnderTheirWireNames()
    {
        var declaration = CommerceDeclaration();
        Options(declaration).Validate();
        var json = Payload(declaration);
        Assert.DoesNotContain("null", StackRegistrationClient.SerializeDeclaration(declaration));

        var billing = json.GetProperty("billing");
        // 0 is "off", not "unset": it must reach the stack.
        Assert.Equal(14, billing.GetProperty("renewalReminder").GetProperty("yearlyDays").GetInt32());
        Assert.Equal(0, billing.GetProperty("renewalReminder").GetProperty("monthlyDays").GetInt32());
        Assert.Equal("https://myapp.example.com/hooks/entitlement", billing.GetProperty("entitlementWebhookUrl").GetString());
        var tiers = billing.GetProperty("tiers");
        Assert.Equal("149.99", tiers[1].GetProperty("oneTimePrice").GetString());
        Assert.False(tiers[2].GetProperty("listed").GetBoolean());
        Assert.False(tiers[1].TryGetProperty("listed", out _), "an unset flag is left to the stack default");

        var email = json.GetProperty("email");
        Assert.Equal("de", email.GetProperty("defaultLocale").GetString());
        var started = email.GetProperty("templates").GetProperty("subscription.started");
        // On the wire a part is a JSON object or a JSON string, nothing else.
        Assert.Equal(JsonValueKind.Object, started.GetProperty("subject").ValueKind);
        Assert.Equal("Willkommen", started.GetProperty("subject").GetProperty("de").GetString());
        Assert.Equal("Welcome", started.GetProperty("subject").GetProperty("en").GetString());
        Assert.Equal(JsonValueKind.String, started.GetProperty("text").ValueKind);
        Assert.Equal("All languages", started.GetProperty("text").GetString());
        Assert.False(started.TryGetProperty("html", out _));
        Assert.Equal(
            "Yours for good",
            email.GetProperty("templates").GetProperty("purchase.lifetime").GetProperty("subject").GetString());

        Assert.Equal("https://myapp.example.com/agb-v3.pdf", json.GetProperty("consents")[0].GetProperty("documentUrl").GetString());

        // Order S24: a text per language, or one URL for all of them.
        var legal = json.GetProperty("legal");
        Assert.Equal("Ihr Widerrufsrecht bleibt bestehen.", legal.GetProperty("checkoutWaiver").GetProperty("subscription").GetProperty("de").GetString());
        Assert.Equal("https://myapp.example.com/legal/waiver-{lang}.txt", legal.GetProperty("checkoutWaiver").GetProperty("payment").GetString());
        Assert.Equal("Ich habe die [AGB]({url}) gelesen.", legal.GetProperty("termsLine").GetProperty("de").GetString());
        Assert.False(legal.TryGetProperty("withdrawalInstructions", out _), "an unset block stays off the wire");

        var apple = json.GetProperty("stores").GetProperty("apple");
        Assert.Equal("test.myapp", apple.GetProperty("bundleId").GetString());
        Assert.Equal("issuer-uuid", apple.GetProperty("issuerId").GetString());
        Assert.Equal("KEY123", apple.GetProperty("keyId").GetString());
        Assert.Equal("-----BEGIN PRIVATE KEY-----apple", apple.GetProperty("privateKey").GetString());
        Assert.Equal(1234567890L, apple.GetProperty("appAppleId").GetInt64());
        Assert.Equal("sandbox", apple.GetProperty("environment").GetString());
        var product = apple.GetProperty("products").GetProperty("alles");
        Assert.Equal("alles.monthly", product.GetProperty("monthly").GetString());
        Assert.Equal("alles.yearly", product.GetProperty("yearly").GetString());
        Assert.Equal("alles.once", product.GetProperty("once").GetString());

        var google = json.GetProperty("stores").GetProperty("google");
        Assert.Equal("test.myapp", google.GetProperty("packageName").GetString());
        Assert.Equal("{\"type\":\"service_account\"}", google.GetProperty("serviceAccountJson").GetString());
        Assert.Equal("https://myapp.example.com/push", google.GetProperty("pubsubAudience").GetString());
        Assert.Equal("push-secret", google.GetProperty("pushToken").GetString());
        var googleProduct = google.GetProperty("products").GetProperty("alles-code");
        Assert.Equal("alles_code_yearly", googleProduct.GetProperty("yearly").GetString());
        Assert.False(googleProduct.TryGetProperty("monthly", out _));
    }

    [Fact]
    public void Payload_OmitsUnsetCommerceFieldsAndStoreSecrets()
    {
        var declaration = Declaration();
        declaration.Email = new EmailDeclaration { BrandName = "My App" };
        declaration.Consents = [new ConsentDeclaration { Key = "terms", Version = "1", Url = "https://myapp.example.com/t" }];
        // A store whose secrets are omitted keeps the stored ones.
        declaration.Stores = new StoresDeclaration
        {
            Apple = new AppleStoreDeclaration { BundleId = "b", IssuerId = "i", KeyId = "k" },
        };
        Options(declaration).Validate();

        var raw = StackRegistrationClient.SerializeDeclaration(declaration);
        Assert.DoesNotContain("null", raw);
        foreach (var key in new[]
                 {
                     "renewalReminder", "entitlementWebhookUrl", "oneTimePrice", "listed", "defaultLocale", "documentUrl",
                     "privateKey", "appAppleId", "environment", "google",
                 })
        {
            Assert.DoesNotContain($"\"{key}\"", raw);
        }
        Assert.Equal(
            JsonValueKind.Object,
            Payload(declaration).GetProperty("stores").GetProperty("apple").GetProperty("products").ValueKind);

        // And a declaration without a stores block sends none.
        Assert.DoesNotContain("\"stores\"", StackRegistrationClient.SerializeDeclaration(Declaration()));
    }

    [Fact]
    public void TemplatePart_IsAStringOrAnObjectAndReadsBackEitherWay()
    {
        var template = new EmailTemplateDeclaration
        {
            Subject = new Dictionary<string, string> { ["fr"] = "Bonjour" },   // implicit: per language
            Html = "<p>Hi</p>",                                                  // implicit: every language
        };
        var json = JsonSerializer.Serialize(template);
        var wire = JsonDocument.Parse(json).RootElement;
        Assert.Equal(JsonValueKind.Object, wire.GetProperty("subject").ValueKind);
        Assert.Equal("Bonjour", wire.GetProperty("subject").GetProperty("fr").GetString());
        Assert.Equal(JsonValueKind.String, wire.GetProperty("html").ValueKind);
        Assert.Equal("<p>Hi</p>", wire.GetProperty("html").GetString());
        Assert.False(wire.TryGetProperty("text", out _));

        var back = JsonSerializer.Deserialize<EmailTemplateDeclaration>(json)!;
        Assert.Equal("Bonjour", back.Subject!.ByLanguage!["fr"]);
        Assert.Null(back.Subject.Text);
        Assert.Equal("<p>Hi</p>", back.Html!.Text);
        Assert.Null(back.Html.ByLanguage);
        Assert.Null(back.Text);
    }

    // The stack's own list, read from the repository: a key the SDK lacks is an
    // override the platform API would take and the SDK refuses before sending it.
    private static List<string> StackMailTemplateKeys()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "shared", "src", "mail-templates.ts")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        var source = File.ReadAllText(Path.Combine(dir!.FullName, "packages", "shared", "src", "mail-templates.ts"));
        var list = Regex.Match(source, @"MAIL_TEMPLATE_KEYS = \[([\s\S]*?)\] as const");
        Assert.True(list.Success, "MAIL_TEMPLATE_KEYS not found in packages/shared/src/mail-templates.ts");
        return list.Groups[1].Value
            .Split('\n')
            .Select(line => Regex.Replace(line, "//.*", ""))
            .SelectMany(line => Regex.Matches(line, "'([^']+)'").Select(m => m.Groups[1].Value))
            .ToList();
    }

    [Fact]
    public void StackMail_ListsTheStacksTemplatesAndTheFourLanguages()
    {
        Assert.Equal(StackMailTemplateKeys(), StackMail.TemplateKeys);
        Assert.Equal(["en", "de", "fr", "es"], StackMail.Locales);
    }

    public static TheoryData<string, Action<AppDeclaration>> CommerceRefusals => new()
    {
        { "OneTimePrice", d => d.Billing!.Tiers![1].OneTimePrice = "price_1Abc" },
        { "RenewalReminder.YearlyDays", d => d.Billing!.RenewalReminder!.YearlyDays = 120 },
        { "RenewalReminder.YearlyDays", d => d.Billing!.RenewalReminder!.YearlyDays = -1 },
        { "RenewalReminder.MonthlyDays", d => d.Billing!.RenewalReminder!.MonthlyDays = 28 },
        { "EntitlementWebhookUrl", d => d.Billing!.EntitlementWebhookUrl = "/hooks/entitlement" },
        { "DefaultLocale", d => d.Email!.DefaultLocale = "it" },
        {
            "per-language",
            d => d.Email!.Templates!["subscription.started"].Subject =
                TemplatePart.PerLanguage(new Dictionary<string, string> { ["it"] = "x" })
        },
        {
            "per-language",
            d => d.Email!.Templates!["subscription.started"].Html = TemplatePart.PerLanguage(new Dictionary<string, string>())
        },
        { "not a stack mail template", d => d.Email!.Templates!["welcome"] = new() { Subject = "Hi" } },
        { "at least one of Subject", d => d.Email!.Templates!["payment.failed"] = new() },
        { "must be https", d => d.Consents![0].DocumentUrl = "http://myapp.example.com/agb.pdf" },
        { "Legal.TermsLine.de must contain", d => d.Legal!.TermsLine = TemplatePart.PerLanguage(new Dictionary<string, string> { ["de"] = "Ohne Link." }) },
        {
            "Legal.CheckoutWaiver.Subscription.de is 1201",
            d => d.Legal!.CheckoutWaiver!.Subscription = TemplatePart.PerLanguage(new Dictionary<string, string> { ["de"] = new string('x', 1201) })
        },
        { "Legal.CheckoutWaiver.Payment is a single https URL", d => d.Legal!.CheckoutWaiver!.Payment = "http://myapp.example.com/w.txt" },
        { "Legal.ModelForm: `it`", d => d.Legal!.ModelForm = TemplatePart.PerLanguage(new Dictionary<string, string> { ["it"] = "Modulo" }) },
        { "Stores.Apple.BundleId", d => d.Stores!.Apple!.BundleId = " " },
        { "Stores.Apple.IssuerId", d => d.Stores!.Apple!.IssuerId = "" },
        { "Stores.Apple.KeyId", d => d.Stores!.Apple!.KeyId = "" },
        { "production or sandbox", d => d.Stores!.Apple!.Environment = "staging" },
        { "Stores.Google.PackageName", d => d.Stores!.Google!.PackageName = "" },
        { "at least one of Monthly", d => d.Stores!.Google!.Products["alles"] = new StoreProductsDeclaration() },
        { "not one of the declared tiers", d => d.Stores!.Apple!.Products["gold"] = new() { Yearly = "gold.yearly" } },
    };

    [Theory]
    [MemberData(nameof(CommerceRefusals))]
    public void Validate_RefusesMalformedCommerceFields(string expected, Action<AppDeclaration> breakIt)
    {
        var declaration = CommerceDeclaration();
        breakIt(declaration);

        var ex = Assert.Throws<SaasStackException>(Options(declaration).Validate);
        Assert.Equal(SaasStackErrorCode.InvalidOptions, ex.Code);
        Assert.Contains(expected, ex.Message);
        // A refusal names the field, never a credential beside it.
        Assert.DoesNotContain("BEGIN PRIVATE KEY", ex.Message);
        Assert.DoesNotContain("push-secret", ex.Message);
    }

    [Fact]
    public void Validate_AcceptsTheReminderBoundsAndProductsForTiersItDoesNotCarry()
    {
        var bounds = CommerceDeclaration();
        bounds.Billing!.RenewalReminder = new RenewalReminderDeclaration { YearlyDays = 90, MonthlyDays = 27 };
        Options(bounds).Validate();

        // Without a catalogue in the declaration the stored tiers are not known here,
        // so the product keys are left to the stack.
        var noTiers = CommerceDeclaration();
        noTiers.Billing = null;
        noTiers.Stores!.Apple!.Products["gold"] = new StoreProductsDeclaration { Once = "gold.once" };
        Options(noTiers).Validate();
    }
}
