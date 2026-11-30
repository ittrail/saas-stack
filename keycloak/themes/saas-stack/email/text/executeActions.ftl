<#ftl output_format="plainText"><#-- Changed from Keycloak's theme/base/email/text/executeActions.ftl (Apache License 2.0: ../../APACHE-LICENSE-2.0.txt). -->
<#assign requiredActionsText><#if requiredActions??><#list requiredActions><#items as reqActionItem>${msg("requiredAction.${reqActionItem}")}<#sep>, </#items></#list><#else></#if></#assign>

${msg("executeActionsBody",link, linkExpiration, realmName, requiredActionsText, linkExpirationFormatter(linkExpiration))}
<#include "legal-footer.ftl">
