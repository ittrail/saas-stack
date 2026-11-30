<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/event-remove_credential.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->
${msg("eventRemoveCredentialBody", event.getDetail("credential_type")!"unknown", event.date, event.ipAddress)}

<#include "legal-footer.ftl">
