// Licence binding e2e against a running paygate (run inside the paygate container).
const base = 'http://localhost:3001';
const app = 'test-app';
const { PADM, U1, U2 } = process.env;
const A = 'a'.repeat(26);
const B = 'b'.repeat(26);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('ok   ' + m); } else { fail++; console.log('FAIL ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body, auth = true) {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + PADM } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
}
// The renew route allows 10 requests a minute per address: pace them.
async function renew(license, cluster) {
  await sleep(6500);
  return call('POST', '/api/v1/licenses/renew', cluster ? { license, cluster_id: cluster } : { license }, false);
}
const claim = (k) => {
  try { return JSON.parse(Buffer.from(k.split('.')[2], 'base64url').toString()).cluster_id ?? null; } catch { return 'UNDECODABLE'; }
};
const exp = new Date(Date.now() + 30 * 864e5).toISOString();

(async () => {
  let r = await call('POST', `/api/v1/${app}/users/${U1}/license`, { plan: 'pro', expiresAt: exp });
  ok(r.s === 201, `operator issues a licence (${r.s})`);
  const K0 = r.j?.data?.license;
  ok(K0 && claim(K0) === null, 'a fresh licence carries no cluster_id');

  r = await renew(K0);
  ok(r.s === 200 && claim(r.j.data.license) === null, `renewal without an id renews unbound (${r.s})`);

  r = await renew(K0, A);
  ok(r.s === 200 && claim(r.j.data.license) === A, `first renewal with A binds to A (${r.s})`);
  const KA = r.j?.data?.license;

  r = await call('GET', `/api/v1/${app}/users/${U1}/license`);
  ok(r.j?.data?.cluster_id === A && !!r.j?.data?.cluster_bound_at, 'GET shows cluster_id A and cluster_bound_at');

  r = await renew(KA, A);
  ok(r.s === 200 && claim(r.j.data.license) === A, `renewal with A again stays bound to A (${r.s})`);

  r = await renew(K0, B);
  ok(r.s === 409 && r.j?.error === 'LICENSE_BOUND', `renewal with B is refused 409 LICENSE_BOUND (${r.s} ${r.j?.error})`);

  r = await renew(KA);
  ok(r.s === 409 && r.j?.error === 'LICENSE_BOUND', `renewal without an id on a bound licence is refused (${r.s})`);

  r = await call('POST', `/api/v1/${app}/users/${U1}/license`, { plan: 'pro', expiresAt: new Date(Date.now() + 40 * 864e5).toISOString() });
  ok(r.s === 201 && claim(r.j.data.license) === A, `an operator re-issue keeps the binding (${r.s}, claim ${r.j?.data && claim(r.j.data.license)})`);
  r = await call('GET', `/api/v1/${app}/users/${U1}/license`);
  ok(r.j?.data?.cluster_id === A, 'GET still shows A after the re-issue');
  const KA2 = r.j?.data?.license;
  r = await renew(KA2, A);
  ok(r.s === 200 && claim(r.j.data.license) === A, `renewal with A after the re-issue (${r.s})`);

  const rel = (by, cluster) => call('POST', `/api/v1/${app}/users/${U1}/license/release`, cluster ? { by, cluster_id: cluster } : { by });
  r = await rel('holder');
  ok(r.s === 400, `holder release without a target is 400 (${r.s})`);
  r = await rel('holder', A);
  ok(r.s === 409 && r.j?.error === 'ALREADY_BOUND_THERE', `holder release to the current binding is 409 ALREADY_BOUND_THERE (${r.s} ${r.j?.error})`);
  r = await rel('holder', B);
  ok(r.s === 200 && r.j?.data?.released === true && r.j?.data?.previous_cluster_id === A, `holder release to B (${r.s})`);
  r = await call('GET', `/api/v1/${app}/users/${U1}/license`);
  ok(r.j?.data?.cluster_id === B, 'GET shows B after the move');

  r = await renew(KA2, A);
  ok(r.s === 409, `the old installation A is refused after the move (${r.s})`);
  r = await renew(KA2, B);
  ok(r.s === 200 && claim(r.j.data.license) === B, `B renews and gets a key bound to B (${r.s})`);

  r = await rel('holder', A);
  ok(r.s === 409 && r.j?.error === 'RELEASE_TOO_SOON', `a second holder move within 7 days is 409 RELEASE_TOO_SOON (${r.s} ${r.j?.error})`);
  r = await rel('operator', A);
  ok(r.s === 200 && r.j?.data?.released === true, `the operator may move it back at once (${r.s})`);
  r = await renew(KA2, A);
  ok(r.s === 200 && claim(r.j.data.license) === A, `A renews again after the operator move (${r.s})`);

  // Two installations racing to bind a fresh licence: exactly one wins.
  r = await call('POST', `/api/v1/${app}/users/${U2}/license`, { plan: 'pro', expiresAt: exp });
  ok(r.s === 201, `second licence issued (${r.s})`);
  const L2 = r.j?.data?.license;
  await sleep(13000);
  const [x, y] = await Promise.all([
    call('POST', '/api/v1/licenses/renew', { license: L2, cluster_id: A }, false),
    call('POST', '/api/v1/licenses/renew', { license: L2, cluster_id: B }, false),
  ]);
  const st = [x.s, y.s].sort();
  ok(st[0] === 200 && st[1] === 409, `concurrent first renewals: one 200, one 409 (${x.s}, ${y.s})`);

  console.log(`\nlicence binding e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('ERROR ' + e.stack); process.exit(2); });
