<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/event-update_credential.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->
${msg("eventUpdateCredentialBody", event.getDetail("credential_type")!"unknown", event.date, event.ipAddress)}

<#include "legal-footer.ftl">
