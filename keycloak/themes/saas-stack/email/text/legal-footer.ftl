<#ftl output_format="plainText">
<#--
  The legal footer of the PLAIN-TEXT part of every mail Keycloak sends: who
  is sending, in law, and where the imprint and the privacy notice are. The
  HTML part has the same footer from html/template.ftl; a client that shows
  the text alternative -- a watch, a screen reader, a strict corporate
  mailbox -- used to get a mail that named nobody.

  Keycloak's base theme has no layout macro for text mails (each text
  template is a bare message), so there is nothing to wrap: every text
  template in this directory is Keycloak's own, copied verbatim, with one
  include of this file appended. The values are the same theme properties
  the HTML footer reads, filled from the keycloak service's environment.
-->
<#function themeValue name>
    <#local v = (properties[name]!"")?trim>
    <#if !v?has_content || v?starts_with("${")><#return ""></#if>
    <#return v>
</#function>
<#assign legalName = themeValue("legalName")>
<#assign legalAddressLines = themeValue("legalAddress")?replace("\\n", "\n")?split("\n")>
<#assign legalEmail = themeValue("legalEmail")>
<#assign imprintUrl = themeValue("imprintUrl")>
<#assign privacyUrl = themeValue("privacyUrl")>
<#if legalName?has_content || imprintUrl?has_content || privacyUrl?has_content>

--
<#if legalName?has_content>${legalName}</#if><#list legalAddressLines as line><#if line?trim?has_content> · ${line?trim}</#if></#list><#if legalEmail?has_content> · ${legalEmail}</#if>
<#if imprintUrl?has_content>${msg("mailFooterLegalNotice")}: ${imprintUrl}
</#if><#if privacyUrl?has_content>${msg("mailFooterPrivacyNotice")}: ${privacyUrl}
</#if></#if>
