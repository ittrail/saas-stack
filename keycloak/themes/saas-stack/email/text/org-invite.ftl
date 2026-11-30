<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/org-invite.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->

<#if firstName?? && lastName??>
    ${kcSanitize(msg("orgInviteBodyPersonalized", link, linkExpiration, realmName, organization.name, linkExpirationFormatter(linkExpiration), firstName, lastName))}
<#else>
    ${kcSanitize(msg("orgInviteBody", link, linkExpiration, realmName, organization.name, linkExpirationFormatter(linkExpiration)))}
</#if>


<#include "legal-footer.ftl">
