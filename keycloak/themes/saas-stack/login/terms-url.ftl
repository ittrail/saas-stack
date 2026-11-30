<#--
  The platform terms URL, resolved once for every template that links to it.

  WHERE THE VALUE COMES FROM. `theme.properties` sets

      termsUrl=${env.PLATFORM_TERMS_URL:}

  and Keycloak substitutes the environment variable into the theme property
  when it loads the theme. So an operator points the platform terms at their
  own document by setting PLATFORM_TERMS_URL on the KEYCLOAK service and
  restarting it — no image is rebuilt and no file in this theme is edited.

  WHY THE FALLBACK IS HERE AND NOT IN theme.properties. Compose writes
  `PLATFORM_TERMS_URL: ${PLATFORM_TERMS_URL:-}`, which sets the variable to the
  empty string when the operator has not set one — "set but empty" is not
  "unset", so the property-file default would never fire. And when the variable
  is genuinely absent Keycloak leaves the unresolved `${env...}` text in the
  property. Both cases have to land on the placeholder, so the decision is made
  here where both are visible.

  THE PLACEHOLDER IS DELIBERATELY BROKEN. `.invalid` is reserved by RFC 2606
  and never resolves. A stack that has not been configured shows a link that
  visibly does not work rather than a plausible URL nobody checks — the terms
  wording is the operator's to supply, and this file must never look like it
  has supplied it.
-->
<#assign platformTermsUrl = (properties.termsUrl!"")?trim>
<#if !platformTermsUrl?has_content || platformTermsUrl?starts_with("${")>
    <#assign platformTermsUrl = "https://terms.not-configured.invalid/platform-terms">
</#if>
