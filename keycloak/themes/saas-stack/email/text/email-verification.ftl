<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/email-verification.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->
${msg("emailVerificationBody",link, linkExpiration, realmName, linkExpirationFormatter(linkExpiration))}
<#include "legal-footer.ftl">
