<#-- Changed from Keycloak's theme/base/login/delete-account-confirm.ftl (Apache License 2.0: ../APACHE-LICENSE-2.0.txt). -->
<#--
  The page of Keycloak's `delete_account` step. The Auth Gateway keeps that step
  off, so nobody is led here; the page is for a realm where somebody switched it on.

  Keycloak's own version of this page runs the `delete_account` required
  action, which deletes THE KEYCLOAK IDENTITY AND NOTHING ELSE: every app
  keeps what it stores about the person, PayGate keeps the subscription rows,
  and the consent records stay -- all under an id that from that moment on
  nobody can look up (docs/authentication.md, "Data export and deletion"). The stack's real erasure is the
  Platform API's webhook-first sequence, which every app's deleteUserUrl,
  PayGate's erasure and the consent erasure run BEFORE the identity goes.

  So this page does not delete anything. It explains what a deletion covers
  and sends the person to the admin portal's own account page, which is
  served on the SAME hostname (Traefik routes /realms and /resources here and
  everything else to the portal -- the legal footer relies on the same fact),
  and which runs that sequence for the signed-in person's own identity and
  no other. Cancel withdraws the required action Keycloak queued for the
  button press, so nothing is left pending on the account.
-->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("deleteAccountConfirm")}
    <#elseif section = "form">
        <div id="kc-delete-account-handoff" class="content-area">
            <div class="alert alert-warning kc-alert-delete-account" style="margin-bottom:1rem;">
                <span class="pficon pficon-warning-triangle-o"></span>
                ${msg("irreversibleAction")}
            </div>

            <p class="instruction">${msg("deletingImplies")}</p>
            <ul class="kc-delete-account-list">
                <li>${msg("loggingOutImmediately")}</li>
                <li>${msg("errasingData")}</li>
            </ul>

            <form action="${url.loginAction}" class="form-vertical" method="post" id="kc-deleteaccount-form">
                <div id="kc-form-buttons" class="form-group" style="display:flex;gap:0.75rem;margin-top:1.5rem;">
                    <a tabindex="1" id="kc-delete-account-continue"
                       class="pf-c-button pf-m-primary pf-m-block btn-lg"
                       href="/account/delete">${msg("doContinue")}</a>
                    <#if triggered_from_aia>
                        <button tabindex="2" class="pf-c-button pf-m-secondary pf-m-block btn-lg kc-delete-account-cancel"
                                type="submit" name="cancel-aia" value="true">${msg("doCancel")}</button>
                    </#if>
                </div>
            </form>
        </div>

        <#include "branding.ftl">
        <#include "legal-footer.ftl">
    </#if>
</@layout.registrationLayout>
