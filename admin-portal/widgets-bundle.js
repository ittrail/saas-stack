// The widget bundle, served from the portal's own origin.
//
// The hosted plan page used to load it from PayGate's public host. The
// stack's edge (the gate's Caddyfile in deploy/compose.yaml) sends `script-src 'self'
// 'unsafe-inline'` for auth.*, so every browser refused that script,
// `SaasStack` was never defined, and the plan page showed a back link and the
// billing button and no tier to choose (2026-10-25). The e2e runs
// without the edge, which is why it never saw this.
//
// So the portal fetches the same file from PayGate over the internal network
// and serves it itself, at the path PayGate uses. It is 'self' under any edge
// policy, and it is still the one copy baked into the PayGate image. It is
// kept for five minutes, and kept past that while PayGate cannot be reached,
// so a PayGate restart does not take the plan page down with it.

const PATH = '/static/saas-stack-widgets.js';

function registerWidgetsBundle(app, { paygateUrl, fetchImpl = fetch, ttlMs = 5 * 60 * 1000, now = Date.now }) {
  let cached = null;

  async function load() {
    if (cached && now() - cached.at < ttlMs) return cached.body;
    try {
      const res = await fetchImpl(`${paygateUrl}${PATH}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`PayGate answered ${res.status}`);
      cached = { body: Buffer.from(await res.arrayBuffer()), at: now() };
    } catch (err) {
      if (!cached) throw err;
      console.error('Widget bundle: PayGate unreachable, serving the copy from', new Date(cached.at).toISOString(), '-', err.message);
    }
    return cached.body;
  }

  app.get(PATH, async (req, res) => {
    try {
      const body = await load();
      res.set('Content-Type', 'application/javascript; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=300');
      res.send(body);
    } catch (err) {
      console.error('Widget bundle unavailable:', err.message);
      res.status(502).set('Content-Type', 'application/javascript; charset=utf-8').send('/* the widget bundle is unavailable */');
    }
  });
}

module.exports = { registerWidgetsBundle, WIDGETS_BUNDLE_PATH: PATH };
