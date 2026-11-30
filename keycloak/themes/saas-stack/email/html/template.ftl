<#--
  The frame every HTML mail Keycloak sends is wrapped in.

  Overriding this one macro brands password reset, email verification, the
  required-actions link, organisation invitations and anything a later
  Keycloak adds, without copying a single message body — so an upgrade that
  changes the wording of a reset mail keeps its new wording and still looks
  like us.

  Tables and inline styles are not a stylistic choice: they are what mail
  clients render. `realmName` is Keycloak's own variable and is the display
  name of the realm, which the stack sets from BRAND_NAME.
-->
<#--
  The operator's identity for the footer. Each value is a theme property
  filled from the environment (email/theme.properties); compose sets an
  absent variable to the empty string and Keycloak leaves a genuinely
  missing one as literal `${env...}`, so both read as "not set" here.

  The address arrives through the JVM's environment decoding — which is why
  the keycloak service sets LANG=C.UTF-8 in compose. Without it a Latin-1
  default turns "Straße" into "StraÃŸe" in every mail.
-->
<#function themeValue name>
    <#local v = (properties[name]!"")?trim>
    <#if !v?has_content || v?starts_with("${")><#return ""></#if>
    <#return v>
</#function>
<#assign legalName = themeValue("legalName")>
<#-- One entry per address line; the separator is markup below, because
     Keycloak auto-escapes interpolations and an entity inside one would
     arrive as literal text. -->
<#assign legalAddressLines = themeValue("legalAddress")?replace("\\n", "\n")?split("\n")>
<#assign legalEmail = themeValue("legalEmail")>
<#assign imprintUrl = themeValue("imprintUrl")>
<#assign privacyUrl = themeValue("privacyUrl")>
<#macro emailLayout>
<html lang="${locale.language}" dir="${(ltr)?then('ltr','rtl')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body style="margin:0;padding:0;background:#f4f5f7;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e3e5e8;font-family:'Source Sans Pro',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2328;">
          <tr>
            <td style="padding:18px 28px;background:#1b1f22;">
              <span style="font-size:15px;font-weight:600;letter-spacing:0.03em;color:#ffffff;">${realmName}</span>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px;font-size:15px;line-height:1.6;">
              <#nested>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 22px 28px;border-top:1px solid #eef0f2;font-size:12px;line-height:1.5;color:#6b7280;">
              <#-- The footer's words are this theme's messages (messages/, en de
                   fr es), in the recipient's locale like the body above. -->
              ${msg("mailFooterReason", realmName)}
            </td>
          </tr>
          <#if legalName?has_content || imprintUrl?has_content || privacyUrl?has_content>
          <tr>
            <td style="padding:0 28px 22px 28px;font-size:11px;line-height:1.5;color:#9ca3af;">
              <#if legalName?has_content>${legalName}</#if><#list legalAddressLines as line><#if line?trim?has_content> &middot; ${line?trim}</#if></#list><#if legalEmail?has_content> &middot; <a href="mailto:${legalEmail}" style="color:#9ca3af;">${legalEmail}</a></#if><br>
              <#if imprintUrl?has_content><a href="${imprintUrl}" style="color:#9ca3af;">${msg("mailFooterLegalNotice")}</a></#if><#if privacyUrl?has_content><#if imprintUrl?has_content> &middot; </#if><a href="${privacyUrl}" style="color:#9ca3af;">${msg("mailFooterPrivacyNotice")}</a></#if>
            </td>
          </tr>
          </#if>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
</#macro>
