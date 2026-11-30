<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/email-update-confirmation.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->
${msg("emailUpdateConfirmationBody",link, newEmail, realmName, linkExpirationFormatter(linkExpiration))}

<#include "legal-footer.ftl">
