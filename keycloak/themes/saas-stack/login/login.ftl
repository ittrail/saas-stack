<#-- Changed from Keycloak's theme/base/login/login.ftl (Apache License 2.0: ../APACHE-LICENSE-2.0.txt). -->
<#import "template.ftl" as layout>
<#include "legal-urls.ftl">
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password') displayInfo=realm.password && realm.registrationAllowed && !registrationDisabled??; section>
    <#if section = "header">
    <#elseif section = "form">
        <#-- Both lines are messages (poweredByOperator, ecosystemNotice), so they
             follow the reader's language. data-template keeps the {0} that
             branding.ftl replaces with the operator's name from /platform-info. -->
        <div class="saas-stack-powered-by" id="powered-by-text" data-template="${msg("poweredByOperator")}"></div>
        <div class="saas-stack-ecosystem-notice">
            ${msg("ecosystemNotice", realm.displayName!"")}
        </div>
        <div id="kc-form" <#if realm.password && social.providers??>class="content-area"</#if>>
            <div id="kc-form-wrapper" <#if realm.password && social.providers??>class="split-area"</#if>>
                <#if realm.password>
                    <form id="kc-form-login" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
                        <#if !usernameHidden??>
                            <div class="form-group">
                                <label for="username" class="pf-c-form__label"><span class="pf-c-form__label-text"><#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if></span></label>
                                <input tabindex="1" id="username" class="pf-c-form-control" name="username" value="${(login.username!'')}" type="text" autofocus autocomplete="off"
                                       aria-invalid="<#if messagesPerField.existsError('username','password')>true</#if>" />
                                <#if messagesPerField.existsError('username','password')>
                                    <span id="input-error" class="pf-c-form__helper-text pf-m-error" aria-live="polite">${kcSanitize(messagesPerField.getFirstError('username','password'))?no_esc}</span>
                                </#if>
                            </div>
                        </#if>

                        <div class="form-group">
                            <label for="password" class="pf-c-form__label"><span class="pf-c-form__label-text">${msg("password")}</span></label>
                            <div class="pf-c-input-group">
                                <input tabindex="2" id="password" class="pf-c-form-control" name="password" type="password" autocomplete="off"
                                       aria-invalid="<#if messagesPerField.existsError('username','password')>true</#if>" />
                                <button class="pf-c-button pf-m-control" type="button" aria-label="${msg('showPassword')}"
                                        onclick="var p=document.getElementById('password');p.type=p.type==='password'?'text':'password';this.querySelector('i').classList.toggle('fa-eye');this.querySelector('i').classList.toggle('fa-eye-slash');">
                                    <i class="fa fa-eye" aria-hidden="true"></i>
                                </button>
                            </div>
                        </div>

                        <div class="form-group login-pf-settings">
                            <div id="kc-form-options">
                                <#if realm.rememberMe && !usernameHidden??>
                                    <div class="checkbox">
                                        <label>
                                            <#if login.rememberMe??>
                                                <input tabindex="3" id="rememberMe" name="rememberMe" type="checkbox" checked> ${msg("rememberMe")}
                                            <#else>
                                                <input tabindex="3" id="rememberMe" name="rememberMe" type="checkbox"> ${msg("rememberMe")}
                                            </#if>
                                        </label>
                                    </div>
                                </#if>
                            </div>
                            <div class="form-options-links">
                                <#if realm.resetPasswordAllowed>
                                    <span><a tabindex="5" href="${url.loginResetCredentialsUrl}">${msg("doForgotPassword")}</a></span>
                                </#if>
                            </div>
                        </div>

                        <div id="kc-form-buttons" class="form-group">
                            <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if>/>
                            <input tabindex="4" class="pf-c-button pf-m-primary pf-m-block btn-lg" name="login" id="kc-login" type="submit" value="${msg("doLogIn")}"/>
                        </div>
                    </form>
                </#if>
            </div>

            <#if realm.password && (social.providers)?has_content>
                <div id="kc-social-providers" class="form-group">
                    <ul class="list-unstyled" style="list-style:none;padding:0;">
                        <#list social.providers as p>
                            <li style="margin-bottom:0.5rem;">
                                <a id="social-${p.alias}" class="pf-c-button pf-m-secondary pf-m-block" type="button" href="${p.loginUrl}">
                                    <#if p.iconClasses?has_content><i class="${p.iconClasses}" aria-hidden="true"></i> </#if>
                                    <span>${p.displayName!}</span>
                                </a>
                            </li>
                        </#list>
                    </ul>
                    <div class="saas-stack-social-notice">
                        ${msg("socialLoginNotice")}
                        <a href="${privacyUrl}" target="_blank" rel="noopener">${msg("privacyPolicy")}</a>
                    </div>
                </div>
            </#if>
        </div>

        <#include "branding.ftl">
        <#include "legal-footer.ftl">

    <#elseif section = "info" >
        <#if realm.password && realm.registrationAllowed && !registrationDisabled??>
            <div id="kc-registration-container">
                <div id="kc-registration">
                    <span>${msg("noAccount")} <a tabindex="6" href="${url.registrationUrl}">${msg("doRegister")}</a></span>
                </div>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
