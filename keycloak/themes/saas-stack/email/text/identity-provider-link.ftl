<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/identity-provider-link.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->
${msg("identityProviderLinkBody", identityProviderDisplayName, realmName, identityProviderContext.username, link, linkExpiration, linkExpirationFormatter(linkExpiration))}
<#include "legal-footer.ftl">
