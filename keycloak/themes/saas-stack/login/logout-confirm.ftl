<#-- Changed from Keycloak's theme/base/login/logout-confirm.ftl (Apache License 2.0: ../APACHE-LICENSE-2.0.txt). -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
    <#elseif section = "form">
        <div id="kc-logout-confirm" class="content-area">
            <p class="instruction" style="text-align:center;">${msg("logoutConfirmHeader")}</p>

            <form class="form-actions" action="${url.logoutConfirmAction}" onsubmit="confirmLogout.disabled = true; return true;" method="POST">
                <input type="hidden" name="session_code" value="${logoutConfirm.code}">
                <div id="kc-form-buttons" class="form-group" style="display:flex;gap:0.75rem;margin-top:1.5rem;">
                    <input tabindex="1"
                           class="pf-c-button pf-m-primary pf-m-block btn-lg"
                           name="confirmLogout" id="kc-logout" type="submit" value="${msg("doLogout")}"/>
                    <#if (client.baseUrl)?has_content>
                        <a tabindex="2" class="pf-c-button pf-m-secondary pf-m-block btn-lg" href="${client.baseUrl}">${msg("doCancel")}</a>
                    <#else>
                        <a tabindex="2" class="pf-c-button pf-m-secondary pf-m-block btn-lg" href="javascript:history.back()">${msg("doCancel")}</a>
                    </#if>
                </div>
            </form>
        </div>

        <#include "branding.ftl">
        <#include "legal-footer.ftl">
    </#if>
</@layout.registrationLayout>
