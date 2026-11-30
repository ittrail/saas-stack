<#--
  The operator's imprint, privacy notice and platform terms, resolved once for
  every template that links to them.

  WHERE THE VALUES COME FROM. `theme.properties` sets

      imprintUrl=${env.BRAND_IMPRINT_URL:}
      privacyUrl=${env.BRAND_PRIVACY_URL:}
      brandTermsUrl=${env.BRAND_TERMS_URL:}

  and Keycloak substitutes the environment variables into the theme
  properties when it loads the theme — the same mechanism terms-url.ftl uses
  for PLATFORM_TERMS_URL. The compose file defaults each of them to the admin
  portal's own legal pages (https://auth.<domain>/legal/...), so an operator
  who has not written an imprint elsewhere still links to one that exists.

  THE FALLBACK IS RELATIVE, AND THAT IS CORRECT HERE. The admin portal is
  served on the SAME hostname as this login page — Traefik routes /realms to
  Keycloak and everything else on auth.<domain> to the portal — so when the
  variable is empty (set-but-empty, which compose produces) or unresolved
  (genuinely absent, which Keycloak leaves as literal `${env...}` text),
  `/legal/imprint` on this origin IS the portal's imprint. Nothing here names
  an operator; a stack nobody configured links to its own generic pages.
-->
<#assign imprintUrl = (properties.imprintUrl!"")?trim>
<#if !imprintUrl?has_content || imprintUrl?starts_with("${")>
    <#assign imprintUrl = "/legal/imprint">
</#if>
<#assign privacyUrl = (properties.privacyUrl!"")?trim>
<#if !privacyUrl?has_content || privacyUrl?starts_with("${")>
    <#assign privacyUrl = "/legal/privacy">
</#if>
<#assign brandTermsUrl = (properties.brandTermsUrl!"")?trim>
<#if !brandTermsUrl?has_content || brandTermsUrl?starts_with("${")>
    <#assign brandTermsUrl = "/legal/terms">
</#if>
