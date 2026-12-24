<#-- Changed from Keycloak's theme/base/login/login-oauth-grant.ftl (Apache License 2.0: ../APACHE-LICENSE-2.0.txt). -->
<#import "template.ftl" as layout>
<#--
  Keycloak's consent screen ("Do you grant these access privileges?"), shown
  when a client with consent required asks for scopes the person has not
  granted yet: an app's CLI client (mcp.cliClient, e.g. a Git sign-in from the command line)
  and MCP connectors.

  The form is the base theme's, unchanged: the same action, the
  `session_code` hidden input, and the submit names `accept` / `cancel` Keycloak reads. What this
  file adds is the stack's own page around it, like terms.ftl: both buttons
  full width with the stack's primary and secondary classes (the base gave
  "No" PatternFly 3's btn-default, a light grey gradient under white text),
  and branding.ftl, so an app's CLI client wears the app's look
  (/branding/<clientId> maps a CLI client to its app). Scope lines go through
  advancedMsg, so a consent text of the form ${key} is read in the reader's
  locale (the stack writes those keys from an app's per-locale scope names).
  docs/mcp.md
-->
<@layout.registrationLayout bodyClass="oauth" displayMessage=false; section>
    <#if section = "header">
        <#if client.name?has_content>
            ${msg("oauthGrantTitle", advancedMsg(client.name))}
        <#else>
            ${msg("oauthGrantTitle", client.clientId)}
        </#if>
    <#elseif section = "form">
        <div id="kc-oauth" class="content-area saas-stack-consent">
            <p class="saas-stack-consent-request">${msg("oauthGrantRequest")}</p>
            <ul class="saas-stack-consent-scopes">
                <#if oauth.clientScopesRequested??>
                    <#list oauth.clientScopesRequested as clientScope>
                        <li>
                            <span><#if !clientScope.parameterizedScopeParameter??>${advancedMsg(clientScope.consentScreenText)}<#else>${advancedMsg(clientScope.consentScreenText)}: <b>${clientScope.parameterizedScopeParameter}</b></#if></span>
                        </li>
                    </#list>
                </#if>
            </ul>
            <#if client.attributes.policyUri?? || client.attributes.tosUri??>
                <p class="saas-stack-consent-info">
                    <#if client.name?has_content>
                        ${msg("oauthGrantInformation", advancedMsg(client.name))}
                    <#else>
                        ${msg("oauthGrantInformation", client.clientId)}
                    </#if>
                    <#if client.attributes.tosUri??>
                        ${msg("oauthGrantReview")}
                        <a href="${client.attributes.tosUri}" target="_blank" rel="noopener">${msg("oauthGrantTos")}</a>
                    </#if>
                    <#if client.attributes.policyUri??>
                        ${msg("oauthGrantReview")}
                        <a href="${client.attributes.policyUri}" target="_blank" rel="noopener">${msg("oauthGrantPolicy")}</a>
                    </#if>
                </p>
            </#if>

            <p class="saas-stack-consent-info">${msg("consentOwnSignInOnly")}</p>

            <form class="form-actions" action="${url.oauthAction}" method="POST">
                <input type="hidden" name="session_code" value="${oauth.code}">
                <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}">
                    <input class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="accept" id="kc-login" type="submit" value="${msg("doYes")}"/>
                </div>
                <div class="${properties.kcFormButtonsClass!} saas-stack-consent-cancel">
                    <input class="${properties.kcButtonClass!} ${properties.kcButtonSecondaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="cancel" id="kc-cancel" type="submit" value="${msg("doNo")}"/>
                </div>
            </form>
        </div>

        <#include "branding.ftl">
        <#include "legal-footer.ftl">
    </#if>
</@layout.registrationLayout>
