<#-- Changed from Keycloak's theme/base/login/register-commons.ftl (Apache License 2.0: ../APACHE-LICENSE-2.0.txt). -->
<#include "terms-url.ftl">
<#--
  Overrides the base theme's macro for the same reason terms.ftl does: the
  terms URL comes from the environment, not from the message bundles.

  This is the OTHER place the platform terms are presented. When the
  TERMS_AND_CONDITIONS required action is enabled and default, Keycloak sets
  `termsAcceptanceRequired` on the registration page and expects the checkbox
  below; a user who self-registers therefore accepts on the registration form
  and never sees the separate interstitial. Both surfaces have to name the same
  document, which is why both read platformTermsUrl.
-->
<#macro termsAcceptance>
    <#if termsAcceptanceRequired??>
        <div class="form-group">
            <div class="${properties.kcInputWrapperClass!}">
                ${msg("termsTitle")}
                <div id="kc-registration-terms-text">
                    ${kcSanitize(msg("termsText", platformTermsUrl))?no_esc}
                </div>
            </div>
        </div>
        <div class="form-group">
            <div class="${properties.kcLabelWrapperClass!}">
                <input type="checkbox" id="termsAccepted" name="termsAccepted" class="${properties.kcCheckboxInputClass!}"
                       aria-invalid="<#if messagesPerField.existsError('termsAccepted')>true</#if>"
                />
                <label for="termsAccepted" class="${properties.kcLabelClass!}">${kcSanitize(msg("acceptTerms", platformTermsUrl))?no_esc}</label>
            </div>
            <#if messagesPerField.existsError('termsAccepted')>
                <div class="${properties.kcLabelWrapperClass!}">
                    <span id="input-error-terms-accepted" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('termsAccepted'))?no_esc}
                    </span>
                </div>
            </#if>
        </div>
    </#if>
</#macro>
