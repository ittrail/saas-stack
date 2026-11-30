// Every route parameter is checked before a handler puts it into an admin-key
// call: one with a `/`, a `..` or a `?` in it once it is decoded never
// reaches a route.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { PARAM_RULES, guardRouteParams } = require('../route-params');

const PORTAL = path.join(__dirname, '..');

describe('the route parameter rules', () => {
  it('cover every parameter a portal route declares', () => {
    const declared = new Set();
    for (const file of fs.readdirSync(PORTAL).filter((f) => f.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(PORTAL, file), 'utf8');
      for (const m of src.matchAll(/\bapp\.(?:get|post|put|patch|delete|all|use)\(\s*(['`])([^'`]*)\1/g)) {
        for (const p of m[2].matchAll(/:([A-Za-z_]\w*)/g)) declared.add(`${p[1]} (${file})`);
      }
    }
    assert.ok(declared.size > 0, 'found the routes');
    const missing = [...declared].filter((d) => !Object.hasOwn(PARAM_RULES, d.split(' ')[0]));
    assert.deepEqual(missing, [], 'add a rule to route-params.js');
  });
});

// The callbacks guardRouteParams installs, by parameter name, from a fake app:
// Express is not installed outside the image, and what it does is documented
// — it calls them with the parameter already decoded, `%2F` as `/`.
function guards() {
  const installed = {};
  guardRouteParams({ param: (name, fn) => { installed[name] = fn; } }, () => 'refused');
  return (name, value) => {
    let passed = false;
    const answer = installed[name]({}, {}, () => { passed = true; }, value);
    return passed ? 'passed' : answer;
  };
}

describe('a route parameter', () => {
  it('reaches the route when it is what it says it is', () => {
    const check = guards();
    assert.equal(check('appId', 'demoapp'), 'passed');
    assert.equal(check('appId', 'test-app'), 'passed');
    assert.equal(check('userId', 'cde3889c-750e-4660-9198-b60f012dbb21'), 'passed');
    assert.equal(check('clientId', 'account-console'), 'passed');
    assert.equal(check('alias', 'microsoft'), 'passed');
    assert.equal(check('doc', 'terms'), 'passed');
  });

  it('is refused when, decoded, it would change the path of an internal call', () => {
    const check = guards();
    for (const [name, value] of [
      ['appId', '../../internal'], ['appId', 'a/b'], ['appId', '..'], ['appId', 'Demo App'], ['appId', '-x'],
      ['userId', '..'], ['userId', '.'], ['userId', 'u?x=1'], ['userId', 'u#x'], ['userId', 'u/../../admin'],
      ['userId', 'u%2Fx'], ['userId', ' u'], ['userId', ''],
      ['clientId', '../../health?x='], ['keyId', '..'], ['rootId', 'r/x'], ['orderId', 'o?'], ['realm', '..'],
    ]) {
      assert.equal(check(name, value), 'refused', `${name}=${value}`);
    }
  });
});
