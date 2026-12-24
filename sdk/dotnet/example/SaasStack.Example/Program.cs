// A minimal ASP.NET Core app that signs in against the IT-Trail SaaS Stack.
//
// It is deliberately short. Everything that is not `AddSaasStackAuth`, the declaration
// and two links is scaffolding — which is the point: sign-in, account management and
// billing are three configuration blocks and three links, not three screens.
//
//   dotnet run --project example/SaasStack.Example
//
// See sdk/dotnet/README.md for the environment variables.

using System.Net;
using System.Text;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using SaasStack.AspNetCore;
using SaasStack.AspNetCore.Registration;

var builder = WebApplication.CreateBuilder(args);
var config = builder.Configuration.GetSection("SaasStack");

// ── 1. Sign-in ───────────────────────────────────────────────────────────────
//
// This wraps Microsoft.AspNetCore.Authentication.OpenIdConnect. Discovery, PKCE, the
// nonce, JWKS caching, key rotation and ID-token validation are all its work; what the
// SDK adds is the stack-specific configuration around it.
builder.Services.AddSaasStackAuth(options =>
{
    // The issuer split. These are two different hosts on this stack, and conflating
    // them is most of the pain of integrating with it.
    options.Issuer = config["Issuer"]!;                 // what the browser sees
    options.InternalIssuer = config["InternalIssuer"];  // what this process can reach

    options.ClientId = config["ClientId"]!;
    options.ClientSecret = config["ClientSecret"];
    options.AppId = config["AppId"];
    options.AppUrl = config["AppUrl"];

    // The gateway, which checks the app's rules for a sign-in (consent, a closed
    // registration) and stamps `app_access_<appId>`. Without it none of them holds.
    options.AuthGatewayUrl = config["AuthGatewayUrl"];
    options.PortalBaseUrl = config["PortalBaseUrl"];
});

// ── 2. Self-registration ─────────────────────────────────────────────────────
//
// Runs at startup, in the background. Safe on every boot, and it cannot fail startup.
// It also feeds the client secret it discovers straight to the sign-in handler above,
// so this example runs from a COLD START: no app in the stack, no client, no secret.
// The first boot registers with the operator's AdminKey (PLATFORM_ADMIN_KEY); the
// outcome carries the app's own apiKey (register scope), which every later boot
// uses instead -- set AppKey and drop the master key.
if (config.GetValue("Register", false)
    && (!string.IsNullOrWhiteSpace(config["AdminKey"]) || !string.IsNullOrWhiteSpace(config["AppKey"])))
{
    builder.Services.AddSaasStackRegistration(options =>
    {
        options.PlatformUrl = config["PlatformUrl"]!;
        options.AdminKey = config["AdminKey"] ?? "";
        options.AppKey = config["AppKey"] ?? "";
        options.Declaration = new AppDeclaration
        {
            AppId = config["AppId"]!,
            DisplayName = ".NET SDK Example",

            // The tier CATALOGUE, with amounts. The stack creates the products; a
            // tier with no amount creates none, which is how `free` declares itself.
            Billing = new BillingDeclaration
            {
                TierAfterRegistration = "free",
                Tiers =
                [
                    new TierDeclaration
                    {
                        Key = "free",
                        DisplayName = new Dictionary<string, string> { ["en"] = "Free", ["de"] = "Kostenlos" },
                        Features =
                        [
                            new Dictionary<string, string> { ["en"] = "1 project", ["de"] = "1 Projekt" },
                        ],
                    },
                    new TierDeclaration
                    {
                        Key = "pro",
                        DisplayName = new Dictionary<string, string> { ["en"] = "Pro" },
                        MonthlyPrice = "9.00",
                        AnnualPrice = "90.00",
                        Currency = "EUR",
                        Featured = true,
                        Features =
                        [
                            new Dictionary<string, string> { ["en"] = "Unlimited projects" },
                            new Dictionary<string, string> { ["en"] = "Priority support" },
                        ],
                    },
                ],
            },

            // Per-tier licence entitlements. A tier absent from `Plans` has no caps,
            // which the stack reads as unlimited rather than as zero.
            Licensing = new LicensingDeclaration
            {
                GraceMonths = 1,
                Plans = new Dictionary<string, IDictionary<string, int>>
                {
                    ["free"] = new Dictionary<string, int> { ["seats"] = 1 },
                    ["pro"] = new Dictionary<string, int> { ["seats"] = 25 },
                },
            },

            // Transactional mail branding — the wording, not the mail server.
            Email = new EmailDeclaration
            {
                FromName = ".NET SDK Example",
                BrandName = ".NET SDK Example",
                SupportEmail = "support@example.test",
            },
        }
        // Derives app_id, the redirect URIs and the web origin from the SAME values the
        // sign-in handler uses, so a declared URI and a used URI cannot disagree.
        .FromAuthOptions(new SaasStackAuthOptions
        {
            Issuer = config["Issuer"]!,
            ClientId = config["ClientId"]!,
            AppId = config["AppId"],
            AppUrl = config["AppUrl"],
        });

        // The SDK has ALREADY handed the client secret to the sign-in handler by the
        // time this runs (StackClientSecretProvider), so this app signs a user in on
        // the very boot that created it — no `SaasStack__ClientSecret`, no restart.
        // This callback is only for what an app wants to do with the outcome itself:
        // persist the platform API key, which is issued exactly once.
        options.OnRegistered = (outcome, _) =>
        {
            Console.WriteLine(outcome.Succeeded
                ? $"[saas-stack] registered: clientId={outcome.Result?.Auth?.Client?.ClientId} "
                  + $"secret={(outcome.Result?.Auth?.Client?.Secret is { Length: > 0 } ? "received" : "none")} "
                  + $"apiKey={(outcome.IsFirstRegistration ? "issued (first registration)" : "already held")}"
                : $"[saas-stack] registration failed ({outcome.Status}); the app is serving anyway");
            return Task.CompletedTask;
        };
    });
}

builder.Services.AddAuthorization();

var app = builder.Build();
app.UseAuthentication();
app.UseAuthorization();

// ── 3. The three routes any app needs ────────────────────────────────────────

// `returnTo` is whatever the link says; the SDK redirects to it only when it is a path
// of this app, and to `/` otherwise.
app.MapGet("/auth/login", (string? returnTo) => Results.Challenge(
    new AuthenticationProperties { RedirectUri = returnTo ?? "/" },
    [SaasStackDefaults.AuthenticationScheme]));

// Sign out of BOTH: this app's cookie first, then the realm. An IdP logout that fails
// must not leave the user still signed into the app.
app.MapGet("/auth/logout", () => Results.SignOut(
    new AuthenticationProperties { RedirectUri = "/" },
    [SaasStackDefaults.CookieScheme, SaasStackDefaults.AuthenticationScheme]));

app.MapGet("/auth/signed-out", () => Results.Redirect("/"));

// ── 4. The page ──────────────────────────────────────────────────────────────

app.MapGet("/", async (HttpContext http, SaasStackLinks links) =>
{
    var user = http.User;
    var page = new StringBuilder();
    page.Append("<!doctype html><meta charset=utf-8><title>SaaS Stack .NET SDK example</title>");
    page.Append("<style>body{font:15px/1.6 system-ui,sans-serif;max-width:44rem;margin:4rem auto;padding:0 1rem;"
              + "background:#14110d;color:#efe6d8}a{color:#f0b429}code{color:#f0b429}"
              + "table{border-collapse:collapse}td{padding:.15rem .9rem .15rem 0;vertical-align:top}"
              + "td:first-child{color:#9c8f7d}</style>");
    page.Append("<h1>SaaS Stack &middot; .NET SDK</h1>");

    if (user.Identity?.IsAuthenticated != true)
    {
        page.Append("<p>Not signed in.</p><p><a href=\"/auth/login\">Sign in</a></p>");
        return Results.Content(page.ToString(), "text/html");
    }

    var stackUser = user.GetStackUser();
    var appAccess = user.AppAccess();
    var roles = user.RealmRoles();

    page.Append("<p>Signed in as <strong>")
        .Append(WebUtility.HtmlEncode(stackUser.DisplayName))
        .Append("</strong>.</p><table>");
    Row("sub", stackUser.Subject);
    Row("email", stackUser.Email);
    Row("email_verified", stackUser.EmailVerified?.ToString());
    Row("preferred_username", stackUser.PreferredUsername);
    Row("name", stackUser.Name);
    Row("app_access", appAccess.Count == 0 ? "(none in this token — a first sign-in, or a client that predates the mapper)" : string.Join(", ", appAccess));
    Row("realm roles", roles.Count == 0 ? "(none)" : string.Join(", ", roles));
    Row("has app access", user.HasAppAccess(config["AppId"]!).ToString());

    var accessToken = await http.GetTokenAsync(SaasStackDefaults.CookieScheme, "access_token");
    Row("access token", accessToken is null ? "(not saved)" : $"{accessToken.Length} chars");
    page.Append("</table>");

    // The two surfaces this app does not build.
    page.Append("<h2>Your account</h2><ul>")
        .Append("<li><a href=\"").Append(links.AccountUrl()).Append("\">Manage your account</a> ")
        .Append("&mdash; password, sessions and devices, second factors, personal data, deletion</li>")
        .Append("<li><a href=\"").Append(links.PlanUrl()).Append("\">Manage your plan</a> ")
        .Append("&mdash; current plan, upgrades, invoices, credit balance</li></ul>")
        .Append("<p><a href=\"/auth/logout\">Sign out</a></p>");

    return Results.Content(page.ToString(), "text/html");

    void Row(string label, string? value) => page
        .Append("<tr><td><code>").Append(WebUtility.HtmlEncode(label))
        .Append("</code></td><td>").Append(WebUtility.HtmlEncode(value ?? "—")).Append("</td></tr>");
});

// A machine-readable version of the same thing, for a smoke test that has no browser.
app.MapGet("/me", (HttpContext http, SaasStackLinks links) =>
{
    if (http.User.Identity?.IsAuthenticated != true) return Results.Unauthorized();
    var user = http.User.GetStackUser();
    return Results.Json(new
    {
        user.Subject,
        user.Email,
        user.EmailVerified,
        user.PreferredUsername,
        user.Name,
        appAccess = http.User.AppAccess(),
        realmRoles = http.User.RealmRoles(),
        hasAppAccess = http.User.HasAppAccess(config["AppId"]!),
        accountUrl = links.AccountUrl(),
        planUrl = links.PlanUrl(),
    });
});

app.Run();
