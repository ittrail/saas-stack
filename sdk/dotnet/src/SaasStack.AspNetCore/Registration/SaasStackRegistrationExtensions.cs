using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;

namespace SaasStack.AspNetCore.Registration;

/// <summary>
/// Wires self-registration into the host.
/// </summary>
public static class SaasStackRegistrationExtensions
{
    /// <summary>
    /// Declare this app to the stack on every start, in the background.
    /// </summary>
    /// <remarks>
    /// Options are validated here, at configuration time, so a malformed declaration is
    /// a startup exception with a readable message rather than a 400 buried in a
    /// background log. Once past that, nothing about the registration can fail startup.
    /// </remarks>
    /// <param name="services">The service collection.</param>
    /// <param name="configure">Fills in <see cref="SaasStackRegistrationOptions"/>.</param>
    /// <returns>The service collection, for chaining.</returns>
    /// <exception cref="SaasStackException">The options or the declaration are invalid.</exception>
    public static IServiceCollection AddSaasStackRegistration(
        this IServiceCollection services,
        Action<SaasStackRegistrationOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);

        var options = new SaasStackRegistrationOptions();
        configure(options);
        if (options.Enabled) options.Validate();

        services.AddSingleton(options);
        // The bridge from the registration to the sign-in handler. Registered here and
        // not in AddSaasStackAuth, because an app that does not self-register has
        // nothing to discover — the handler resolves it optionally.
        services.TryAddSingleton(new StackClientSecretProvider { WaitTimeout = options.Timeout });
        services.AddHttpClient(StackRegistrationClient.HttpClientName);
        services.TryAddSingleton(sp => new StackRegistrationClient(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(StackRegistrationClient.HttpClientName)));
        services.AddHostedService<StackRegistrationHostedService>();

        return services;
    }
}
