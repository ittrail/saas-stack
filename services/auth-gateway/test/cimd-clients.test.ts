/**
 * Which client metadata documents may sign in (docs/mcp.md, "Client ID
 * Metadata Documents").
 *
 * Keycloak creates a client row for every client_id URL it has not seen, on
 * the hosts its policy trusts, and matches hosts only. So the decision about
 * the exact URL is made here, on the request line as it came in, before
 * Keycloak sees it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MCP_CIMD_DEFAULT_CLIENT_IDS,
  checkAuthorizationRequest,
  cimdClientIdProblem,
  cimdClients,
  gatePassKey,
} from '../src/services/cimd-clients.js';

const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const on = cimdClients(true, []);

const get = (query: string, clients = on) =>
  checkAuthorizationRequest(clients, { method: 'GET', uri: `/realms/r/protocol/openid-connect/auth?${query}` }).verdict;
const enc = encodeURIComponent;

describe('the listed client metadata documents', () => {
  it('holds the vendors\' published documents, each of them a valid entry', () => {
    assert.ok(on.ids.has(CLAUDE_CODE));
    assert.ok(on.ids.has('https://claude.ai/oauth/mcp-oauth-client-metadata'));
    assert.ok(on.ids.has(CHATGPT));
    for (const id of MCP_CIMD_DEFAULT_CLIENT_IDS) assert.equal(cimdClientIdProblem(id), null, id);
    assert.deepEqual([...on.hosts].sort(), [
      'chatgpt.com', 'claude.ai', 'insiders.vscode.dev', 'opencode.ai', 'vscode.dev', 'zed.dev',
    ]);
  });

  it('knows the native clients that stop registering once the server offers documents', () => {
    const on = cimdClients(true, []);
    for (const id of [
      'https://chatgpt.com/oauth/codex/client.json',
      'https://zed.dev/oauth/client-metadata.json',
      'https://opencode.ai/oauth/opencode/client.json',
      'https://insiders.vscode.dev/oauth/client-metadata.json',
    ]) assert.ok(on.ids.has(id), id);
  });

  it('takes the operator\'s own on top', () => {
    const own = cimdClients(true, ['https://agent.example.com/oauth/client.json']);
    assert.ok(own.ids.has('https://agent.example.com/oauth/client.json'));
    assert.ok(own.ids.has(CHATGPT));
    assert.ok(own.hosts.includes('agent.example.com'));
  });

  it('refuses an entry Keycloak could never accept, or that would match more than one document', () => {
    for (const id of [
      'http://agent.example.com/client.json',
      'https://agent.example.com',
      'https://agent.example.com/',
      'https://agent.example.com/client.json?v=1',
      'https://agent.example.com/client.json#x',
      'https://user@agent.example.com/client.json',
      'https://agent.example.com:8443/client.json',
      'https://Agent.example.com/client.json',
      'https://agent.example.com/a/../client.json',
      'https://agent.example.com/a%2Fclient.json',
      'https://agent.example.com/*',
      'https://localhost/client.json',
      'https://10.0.0.1/client.json',
      'https://[::1]/client.json',
      'agent.example.com/client.json',
      'client.json',
      '',
    ]) {
      assert.notEqual(cimdClientIdProblem(id), null, id);
    }
  });
});

describe('an authorization request on its way to Keycloak', () => {
  it('a client that is no URL is let through', () => {
    assert.equal(get('client_id=example-app&response_type=code'), 'pass');
    assert.equal(get('client_id=5b0c9a1e-7c1f-4d8e-9a55-0c0ffee00001'), 'pass');
  });

  it('a listed document is recognised, encoded or not', () => {
    assert.equal(get(`client_id=${enc(CHATGPT)}&response_type=code`), 'listed');
    assert.equal(get(`response_type=code&client_id=${CHATGPT}`), 'listed');
  });

  // Two programs read the same query, and Keycloak's reader is the laxer one:
  // it drops an equals sign in front of a name, splits at a semicolon and
  // stops at a hash. So what does not look like a query any client writes is
  // not read at all.
  describe('has to be written the way clients write one', () => {
    const LISTED = enc(CHATGPT);
    const UNLISTED = enc('https://chatgpt.com/oauth/made-up/client.json');

    it('a client_id that only another reader would find is refused, listed or not', () => {
      for (const id of [LISTED, UNLISTED]) {
        for (const query of [
          `=client_id=${id}`,
          `==client_id=${id}`,
          `a=1&=client_id=${id}`,
          `client_id=example-app&=client_id=${id}`,
          `?client_id=${id}`,
          `a=1;client_id=${id}`,
          `client_id=example-app;client_id=${id}`,
          `a=1#&client_id=${id}`,
          `client_id=example-app#client_id=${id}`,
          `client%5Fid=${id}`,
          `%63lient_id=${id}`,
          `client_id%00=${id}`,
          `client_id%20=${id}`,
          `client_id+=${id}`,
          `+client_id=${id}`,
          `Client_ID=${id}`,
          `client_id=example-app&CLIENT_ID=${id}`,
          `client_id[]=${id}`,
          `client_id=example-app&&client_id=${id}`,
          `client_id=example-app&&=client_id=${id}`,
          `&;client_id=${id}`,
        ]) {
          assert.equal(get(query), 'malformed', query);
        }
      }
    });

    it('so is every other query of an unusual form', () => {
      for (const query of [
        '',
        'response_type=code',
        '&',
        'client_id=example-app&&client_id=account',
        'client_id=example-app&=x',
        'client_id=example-app&=',
        'client_id=example-app;state=x',
        'client_id=example-app#state=x',
        'client_id=example-app&state=100%',
        'client_id=example-app&state=%zz',
        'client_id=example-app&state=\u00e4',
        'client_id=example-app&state=a b',
        'client_id=example-app&state=a\tb',
        'client_id=account&client_id=account-console',
        'client_id=example-app&redirect_uri=https%3A%2F%2Fa.test%2F&redirect_uri=https%3A%2F%2Fb.test%2F',
        'client_id=example-app&prompt=none&Prompt=login',
      ]) {
        assert.equal(get(query), 'malformed', query);
      }
      assert.equal(checkAuthorizationRequest(on, { method: 'GET', uri: '/realms/r/protocol/openid-connect/auth' }).verdict, 'malformed');
    });

    // Links written by hand have them, and every reader skips them.
    it('an empty pair is nothing', () => {
      for (const [id, verdict] of [['example-app', 'pass'], [LISTED, 'listed'], [UNLISTED, 'refused']]) {
        for (const query of [`client_id=${id}&`, `&client_id=${id}`, `a=1&&client_id=${id}`, `client_id=${id}&&state=x`, `&&&client_id=${id}&&&`]) {
          assert.equal(get(query), verdict, query);
        }
      }
    });

    it('a second resource is no repetition (RFC 8707)', () => {
      assert.equal(get('client_id=example-app&resource=https%3A%2F%2Fa.test%2Fmcp&resource=https%3A%2F%2Fb.test%2Fmcp'), 'pass');
    });

    it('the requests browsers really bring fit', () => {
      const scopes = 'openid+profile+email+offline_access';
      for (const query of [
        // The account and the admin console (keycloak-js).
        `client_id=account-console&redirect_uri=${enc('https://auth.example.com/realms/r/account/#/security/signing-in')}&state=5f0c1b8e-1d1b-4d53-8f0e-0e0f5a0c6f11&response_mode=query&response_type=code&scope=openid&nonce=0a4d9d43-4a93-4d0e-9d0f-0c2c0d4d3b5a&code_challenge=5CNuuqVxIqvAn9Jp1zjYtLVYfaV0vvbDcYnEwQm4oI8&code_challenge_method=S256`,
        `client_id=security-admin-console&redirect_uri=${enc('https://auth.example.com/admin/master/console/')}&state=x&response_mode=query&response_type=code&scope=openid&nonce=y&prompt=none`,
        `client_id=account-console&redirect_uri=x&state=s&response_mode=query&response_type=code&scope=openid&kc_action=UPDATE_PASSWORD&kc_idp_hint=&max_age=0&claims=${enc('{"id_token":{"acr":{"values":["gold"],"essential":true}}}')}`,
        // A language link on one of Keycloak's own pages.
        'client_id=example-app&tab_id=Zc3uJ1mS0rA&client_data=eyJydSI6Imh0dHBzOi8vYXBwLmV4YW1wbGUuY29tL2NiIn0&execution=0f5c2c55-2f5e-4a0b-8a5c-0d3d3b2d3c11&kc_locale=pt-BR',
        // Relying parties: spaces as + and as %20, characters left raw.
        `response_type=code&client_id=example-app&redirect_uri=${enc('https://app.example.com/auth/callback?next=/a&b=c')}&scope=${scopes}&state=abc_-.~&nonce=n&code_challenge=c&code_challenge_method=S256&prompt=login&ui_locales=de%20en&login_hint=a%2Bb%40example.com&referrer=example-app`,
        'client_id=example-app&redirect_uri=https://app.example.com/cb?a=b&response_type=code&scope=openid%20profile&state=eyJhIjoxfQ==',
        'client_id=example-app&redirect_uri=x&response_type=code&scope=openid&response_mode=form_post&nonce=638.YWJj&state=CfDJ8_x&x-client-SKU=ID_NET9_0&x-client-ver=8.2.1.0',
        'client_id=example-app&redirect_uri=x&response_type=code&claims={"id_token":{"email":null}}&state',
        // An MCP connector.
        `response_type=code&client_id=5b0c9a1e-7c1f-4d8e-9a55-0c0ffee00001&redirect_uri=${enc('https://claude.ai/api/mcp/auth_callback')}&code_challenge=c&code_challenge_method=S256&state=s&scope=${enc('example:sites:read example:sites:write')}&resource=${enc('https://app.example.com/mcp')}`,
      ]) {
        assert.equal(get(query), 'pass', query);
      }
      const listed = checkAuthorizationRequest(on, {
        method: 'GET',
        uri: `/realms/r/protocol/openid-connect/auth?response_type=code&client_id=${LISTED}&redirect_uri=x&state=a%2Bb`,
      });
      assert.equal(listed.verdict, 'listed');
    });
  });

  it('every other path on a listed host is refused', () => {
    for (const id of [
      'https://chatgpt.com/oauth/made-up/client.json',
      `${CHATGPT}/`,
      `${CHATGPT}?x=1`,
      `${CHATGPT};x`,
      `${CHATGPT}#x`,
      'https://chatgpt.com/oauth/x/../client.json',
      'https://chatgpt.com/oauth%2Fclient.json',
      'https://chatgpt.com:443/oauth/client.json',
      'https://CHATGPT.com/oauth/client.json',
      'HTTPS://chatgpt.com/oauth/other.json',
      'https://user@chatgpt.com/oauth/client.json',
      ` ${CHATGPT}`,
    ]) {
      assert.equal(get(`client_id=${enc(id)}`), 'refused', id);
    }
  });

  it('a request that names its client more than once is refused', () => {
    assert.equal(get(`client_id=${enc(CHATGPT)}&client_id=${enc(CHATGPT)}`), 'malformed');
    assert.equal(get(`client_id=account&client_id=${enc('https://chatgpt.com/oauth/x.json')}`), 'malformed');
    // Keycloak stops reading parameters somewhere past a thousand; this does not.
    const many = Array.from({ length: 1100 }, (_, i) => `&a${i}`).join('');
    assert.equal(get(`client_id=${enc('https://chatgpt.com/oauth/x.json')}${many}&client_id=account`), 'malformed');
  });

  it('an operator\'s own client whose id is a URL on another host keeps signing in', () => {
    assert.equal(get(`client_id=${enc('https://intranet.example.com/')}`), 'pass');
    assert.equal(get(`client_id=${enc('urn:example:client')}`), 'pass');
    assert.equal(get(`client_id=${enc('http://intranet.example.com/')}`), 'pass');
  });

  it('a URL whose host cannot be read plainly is refused, not guessed at', () => {
    for (const id of ['https://intranet.example.com\\@chatgpt.com/x', 'https:chatgpt.com/x', 'https:///chatgpt.com/x', 'x https://chatgpt.com/x']) {
      assert.equal(get(`client_id=${enc(id)}`), 'refused', id);
    }
  });

  it('a posted form is read like the query, and a URL client never signs in by one', () => {
    const post = (query: string, body: string) =>
      checkAuthorizationRequest(on, { method: 'POST', uri: `/realms/r/protocol/openid-connect/auth${query}`, body, contentType: 'application/x-www-form-urlencoded' }).verdict;
    assert.equal(post('', 'client_id=example-app&response_type=code'), 'pass');
    assert.equal(post('', `client_id=${enc('https://chatgpt.com/oauth/x.json')}`), 'refused');
    assert.equal(post('', `client_id=${enc(CHATGPT)}`), 'refused');
    assert.equal(post(`?client_id=${enc(CHATGPT)}`, ''), 'refused');
    // Named in both places, or in neither.
    assert.equal(post('?client_id=example-app', `client_id=${enc(CHATGPT)}`), 'malformed');
    assert.equal(post('', 'response_type=code'), 'malformed');
    for (const id of [enc(CHATGPT), enc('https://chatgpt.com/oauth/x.json')]) {
      for (const body of [`=client_id=${id}`, `a=1&=client_id=${id}`, `client_id=example-app;client_id=${id}`, `client%5Fid=${id}`]) {
        assert.equal(post('', body), 'malformed', body);
      }
    }
  });

  // Keycloak decodes a form in the character set it names, so in another one
  // the same bytes can spell a client_id this check never saw.
  it('a posted form in any other shape or character set is refused unread', () => {
    const post = (contentType: string | undefined, body = 'client_id=example-app') =>
      checkAuthorizationRequest(on, { method: 'POST', uri: '/realms/r/protocol/openid-connect/auth', body, contentType }).verdict;
    for (const type of ['application/x-www-form-urlencoded', 'application/x-www-form-urlencoded; charset=UTF-8', 'Application/x-www-form-urlencoded;charset="utf-8"']) {
      assert.equal(post(type), 'pass', type);
    }
    for (const type of ['application/x-www-form-urlencoded; charset=IBM037', 'application/x-www-form-urlencoded; charset=utf-8; charset=IBM037', 'multipart/form-data; boundary=x', undefined]) {
      assert.equal(post(type), 'malformed', String(type));
    }
    assert.equal(
      checkAuthorizationRequest(on, { method: 'POST', uri: '/realms/r/protocol/openid-connect/auth?client_id=example-app', body: '' }).verdict,
      'pass',
      'nothing was posted',
    );
  });

  it('switched off, the listed documents are refused too', () => {
    const off = cimdClients(false, []);
    assert.equal(get(`client_id=${enc(CHATGPT)}`, off), 'refused');
    assert.equal(get(`client_id=${enc('https://chatgpt.com/oauth/x.json')}`, off), 'refused');
    assert.equal(get('client_id=example-app', off), 'pass');
  });
});

describe('the key of a consent gate pass', () => {
  it('is the same for the same parameters, in whatever order and spelling', () => {
    const a = new URLSearchParams(`client_id=${enc(CHATGPT)}&state=a+b&scope=x`);
    const b = new URLSearchParams(`scope=x&state=a%20b&client_id=${CHATGPT}`);
    assert.equal(gatePassKey('r', a), gatePassKey('r', b));
  });

  it('differs as soon as anything asked for does', () => {
    const base = new URLSearchParams(`client_id=${enc(CHATGPT)}&state=a&scope=x`);
    for (const other of ['state=b&scope=x', 'state=a&scope=x+y', 'state=a', 'state=a&scope=x&prompt=login', 'state=a&scope=x&scope=x']) {
      assert.notEqual(gatePassKey('r', base), gatePassKey('r', new URLSearchParams(`client_id=${enc(CHATGPT)}&${other}`)), other);
    }
    assert.notEqual(gatePassKey('r', base), gatePassKey('other', base));
  });
});
