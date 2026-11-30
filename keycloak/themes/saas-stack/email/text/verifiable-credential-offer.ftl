<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/verifiable-credential-offer.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->

${msg("verifiableCredentialOfferBody",link, linkExpiration, realmName, credentialScopeDisplayName, linkExpirationFormatter(linkExpiration))}

<#include "legal-footer.ftl">
