<#-- Per-client branding: hides page, fetches theme, then reveals -->
<style>body { opacity: 0; transition: opacity 0.15s ease-in; }</style>
<script>
(function() {
    function reveal() { document.body.style.opacity = '1'; }

    // WHAT A PER-APP THEME MAY AND MAY NOT DO ON THIS PAGE.
    //
    // The branding is app-supplied and stored, and this page is the one
    // people type their password into. A URL is only used when it is http(s),
    // a data: image, or a path on this origin, and only ever quoted — never
    // spliced into CSS. Custom CSS may restyle anything but may not load
    // anything: @import, url(), src(), image() and image-set() are taken out
    // however they are written, so no stylesheet can send what is typed here
    // somewhere else, and the legacy expression/behavior vectors go with them.
    // The portal's app-css.js has the same rule; its test reads this one too.
    function safeUrl(u) {
        if (typeof u !== 'string') return null;
        var v = u.trim();
        if (/^https?:\/\//i.test(v) || /^data:image\//i.test(v) || /^\/(?!\/)/.test(v)) return v;
        return null;
    }
    function safeCss(css) {
        if (typeof css !== 'string') return '';
        // CSS lets an escape stand for any character: `\75 rl(` is `url(`. Escaped
        // letters are written out first, so that what follows sees every name.
        var letter = /\\(?:(0{0,3}(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a])(?![0-9a-f])|0{4}(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]))(?:\r\n|[ \t\r\n\f])?|([g-z]))/gi;
        for (var round = 0, before = null; css !== before; round += 1) {
            if (round > 10) return '';
            before = css;
            css = css.replace(letter, function (_escape, hex, char) { return char || String.fromCharCode(parseInt(hex, 16)); });
        }
        return css
            .replace(/@import/gi, '@x-removed')
            .replace(/url\s*\([^)]*\)?/gi, 'none')
            .replace(/(?:src|image(?:(?:-|\\-|\\0{0,4}2d(?:\r\n|[ \t\r\n\f])?)set)?)\(/gi, '-x-removed(')
            .replace(/expression\s*\(/gi, 'none(')
            .replace(/-moz-binding\s*:/gi, '-x-removed:')
            .replace(/behavior\s*:/gi, '-x-removed:');
    }

    // Fetch platform info for "Powered by" text. The wording is the
    // poweredByOperator message in the reader's language, which login.ftl
    // puts on the element with its {0} still in it; split/join rather than
    // replace() so a name containing `$&` is inserted as written.
    // The operator's own logo (BRAND_LOGO_URL) replaces the theme's neutral mark, unless
    // an app's logo has already been applied: on an app's branded page the app wins,
    // whichever of the two answers arrives first.
    var appLogoApplied = false;
    fetch('/platform-info')
        .then(function(r) { return r.ok ? r.json() : {}; })
        .then(function(p) {
            var platformLogo = safeUrl(p.brandLogoUrl);
            if (platformLogo && !appLogoApplied) {
                var wrapper = document.getElementById('kc-header-wrapper');
                if (wrapper) wrapper.style.setProperty('--brand-logo-url', 'url(' + JSON.stringify(platformLogo) + ')');
            }
            var el = document.getElementById('powered-by-text');
            if (!el) return;
            var name = p.brandLegalName || p.brandName || '';
            var template = el.getAttribute('data-template') || 'Powered by {0}';
            if (template.indexOf('{0}') === -1) template += ' {0}';
            if (name) el.textContent = template.split('{0}').join(name);
        })
        .catch(function() {});

    // Fetch per-client branding. `(client.clientId)!""` and not
    // `client.clientId!""`: an error page Keycloak renders before it knows
    // the client -- a logout with neither client_id nor id_token_hint, or one
    // whose two disagree -- has no `client` at all, and the unguarded form
    // turned that error page into a bare HTTP 500.
    var clientId = '${(client.clientId)!""}';
    // An MCP client that signs in by its metadata document has that document's
    // URL for an id, and like every client the stack did not make it never
    // wears an app's look: there is nothing to ask for.
    if (!clientId || /^https?:/i.test(clientId)) { reveal(); return; }

    // THE APP A STACK CLIENT'S LOGIN IS ON ITS WAY TO.
    //
    // Two clients of the realm sign people in for an app without being one:
    // the admin portal, on the way to an app's hosted plan page, and the
    // account console, opened from an app's "Manage account". Their own
    // branding is the stack's, so a customer coming from the app met the
    // stack's look in the middle of it. Both name the app as
    // `referrer=<appId>-app`, Keycloak's convention: the portal on its
    // authorization request (admin-portal/app-referrer.js), the account
    // console inside its redirect_uri. Only a login's first page is that
    // request. Keycloak's later pages — a wrong password, sign-up, a reset, a
    // mail link in another tab — carry the redirect_uri only in client_data,
    // and the portal's not at all, so the referrer is remembered under the
    // login's tab id. A referrer whose branding is empty, which is what an id
    // that is no app gets, falls back to the client's own.
    var STACK_CLIENTS = { 'admin-portal-app': true, 'account-console': true };
    var REMEMBER_MS = 60 * 60 * 1000;
    function appClient(v) {
        return typeof v === 'string' && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-app$/.test(v) && !STACK_CLIENTS[v] ? v : '';
    }
    function referrerIn(uri) {
        try { return new URL(uri).searchParams.get('referrer'); } catch (e) { return null; }
    }
    function tabIdIn(s) {
        var m = /(?:^|[?&;])tab_id=([A-Za-z0-9_-]+)/.exec(s || '');
        return m ? m[1] : '';
    }
    function referredApp() {
        var q = new URLSearchParams(window.location.search);
        var found = appClient(q.get('referrer')) || appClient(referrerIn(q.get('redirect_uri')));
        if (!found && q.get('client_data')) {
            try {
                found = appClient(referrerIn(JSON.parse(atob(q.get('client_data').replace(/-/g, '+').replace(/_/g, '/'))).ru));
            } catch (e) {}
        }
        var form = document.querySelector('form[action*="tab_id="]');
        var tab = '${(authenticationSession.tabId)!""}' || q.get('tab_id') || tabIdIn(form && form.getAttribute('action'));
        if (!tab) return found;
        try {
            var now = Date.now();
            for (var i = localStorage.length - 1; i >= 0; i--) {
                var k = localStorage.key(i);
                if (k && k.indexOf('ss-referrer:') === 0) {
                    var old = null;
                    try { old = JSON.parse(localStorage.getItem(k)); } catch (e) {}
                    if (!old || !(now - old.at < REMEMBER_MS)) localStorage.removeItem(k);
                }
            }
            var key = 'ss-referrer:' + clientId + ':' + tab;
            if (found) {
                localStorage.setItem(key, JSON.stringify({ app: found, at: now }));
            } else {
                var kept = JSON.parse(localStorage.getItem(key) || 'null');
                if (kept) found = appClient(kept.app);
            }
        } catch (e) {}
        return found;
    }
    var referrer = STACK_CLIENTS[clientId] ? referredApp() : '';

    function branding(id) {
        return fetch('/branding/' + encodeURIComponent(id))
            .then(function(r) { return r.ok ? r.json() : {}; });
    }
    function isEmpty(b) { return !b || typeof b !== 'object' || Object.keys(b).length === 0; }

    branding(referrer || clientId)
        .then(function(b) { return referrer && isEmpty(b) ? branding(clientId) : b; })
        .then(function(b) {
            if (isEmpty(b)) { reveal(); return; }

            var root = document.documentElement;
            if (b.primaryColor) root.style.setProperty('--brand-primary', b.primaryColor);
            // secondaryColor has been validated, stored, read back and typed
            // since the theme API existed, and was applied nowhere. It is the
            // accent: link underlines, link hover, focus.
            if (b.secondaryColor) {
                root.style.setProperty('--brand-secondary', b.secondaryColor);
                root.style.setProperty('--brand-secondary-soft', b.secondaryColor);
            }
            if (b.backgroundColor) root.style.setProperty('--brand-bg', b.backgroundColor);
            // Same story for faviconUrl. It is a URL, not a colour, so it
            // cannot travel through a custom property — it replaces the tab
            // icon directly. Keycloak renders its own <link rel="icon">, so
            // this reuses that element rather than adding a second one the
            // browser would have to choose between.
            var favicon = safeUrl(b.faviconUrl);
            if (favicon) {
                var icon = document.querySelector('link[rel~="icon"]');
                if (!icon) {
                    icon = document.createElement('link');
                    icon.rel = 'icon';
                    document.head.appendChild(icon);
                }
                icon.removeAttribute('type');
                icon.href = favicon;
            }
            if (b.displayName) {
                var header = document.getElementById('kc-header-wrapper');
                if (header) header.textContent = b.displayName;
            }
            var logo = safeUrl(b.logoUrl);
            if (logo) {
                var header = document.getElementById('kc-header-wrapper');
                // JSON.stringify yields a double-quoted CSS string with every
                // quote and backslash escaped, so the value cannot close the
                // url() and start a declaration of its own.
                appLogoApplied = true;
                if (header) header.style.setProperty('--brand-logo-url', 'url(' + JSON.stringify(logo) + ')');
            }
            var css = safeCss(b.customCss);
            if (css) {
                var s = document.createElement('style');
                s.textContent = css;
                document.head.appendChild(s);
            }
            reveal();
        })
        .catch(function() { reveal(); });
})();
</script>
