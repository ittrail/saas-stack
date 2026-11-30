// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

// Runtime state, populated during bootstrap.
//
// This is a module rather than a `let` in server.js because CommonJS exports
// bind by value: `const { CLIENT_SECRET } = require('./config')` would capture
// the empty string at require time and never see bootstrap's assignment, so
// token refresh and the OAuth callback would fail with no error to point at.
let clientSecret = '';

function getClientSecret() {
  return clientSecret;
}

function setClientSecret(value) {
  clientSecret = value;
}

module.exports = { getClientSecret, setClientSecret };
