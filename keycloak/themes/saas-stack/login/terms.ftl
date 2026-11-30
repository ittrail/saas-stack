<#-- Changed from Keycloak's theme/base/login/terms.ftl (Apache License 2.0: ../APACHE-LICENSE-2.0.txt). -->
<#import "template.ftl" as layout>
<#include "terms-url.ftl">
<#--
  The PLATFORM terms interstitial, shown by the TERMS_AND_CONDITIONS
  required action. The only thing this file does that the base theme's does not
  is pass the terms URL into the message as {0}: the base renders
  msg("termsText") with no arguments, which forces the URL to be hard-coded
  inside all twenty-two locale bundles. See terms-url.ftl for where it comes
  from.
-->
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${msg("termsTitle")}
    <#elseif section = "form">
        <div id="kc-terms-text">
            ${kcSanitize(msg("termsText", platformTermsUrl))?no_esc}
        </div>
        <form class="form-actions" action="${url.loginAction}" method="POST">
            <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}">
                <input class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="accept" id="kc-accept" type="submit" value="${msg("doAccept")}"/>
            </div>
            <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}" style="margin-top: 0.75rem;">
                <input class="${properties.kcButtonClass!} ${properties.kcButtonSecondaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="cancel" id="kc-decline" type="submit" value="${msg("doDecline")}"/>
            </div>
        </form>

        <#include "branding.ftl">
        <#include "legal-footer.ftl">
    </#if>
</@layout.registrationLayout>
