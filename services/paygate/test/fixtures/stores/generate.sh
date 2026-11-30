#!/usr/bin/env bash
# THROWAWAY test chain for test/stores-apple.test.ts — never trusted anywhere.
#
# Shaped like Apple's StoreKit signing chain: a P-384 root, a P-384
# intermediate carrying Apple's intermediate marker OID 1.2.840.113635.100.6.2.1,
# and a P-256 leaf carrying the receipt-signing marker OID
# 1.2.840.113635.100.6.11.1. The "-no-oid" variants are the same keys without
# the marker; other-root.pem is an unrelated root (its key is discarded).
#
# Regenerate (Git Bash or any POSIX shell with openssl 3.x on PATH):
#   cd services/paygate/test/fixtures/stores && bash generate.sh
# The tests take their clock from the leaf's own validity (notBefore + 30
# days), so a fresh chain works without touching them.
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash would rewrite "/CN=..." into a Windows path
cd "$(dirname "$0")"
tmp=$(mktemp -d ./.gen.XXXXXX)   # relative: a native openssl cannot open /tmp paths
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/ext.cnf" <<'EOF'
[v3_root]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash

[v3_int]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
1.2.840.113635.100.6.2.1=ASN1:NULL

[v3_int_nooid]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid

[v3_leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
1.2.840.113635.100.6.11.1=ASN1:NULL

[v3_leaf_nooid]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
EOF

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$tmp/root.key"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$tmp/other-root.key"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$tmp/intermediate.key"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out leaf.key

openssl req -x509 -new -key "$tmp/root.key" -sha384 -days 7300 -set_serial 1 \
  -subj "/CN=TEST ONLY Store Root/O=saas-stack tests/C=AT" \
  -config "$tmp/ext.cnf" -extensions v3_root -out root.pem
openssl req -x509 -new -key "$tmp/other-root.key" -sha384 -days 7300 -set_serial 2 \
  -subj "/CN=TEST ONLY Other Root/O=saas-stack tests/C=AT" \
  -config "$tmp/ext.cnf" -extensions v3_root -out other-root.pem

openssl req -new -key "$tmp/intermediate.key" -subj "/CN=TEST ONLY Store Intermediate/O=saas-stack tests/C=AT" -out "$tmp/int.csr"
openssl x509 -req -in "$tmp/int.csr" -CA root.pem -CAkey "$tmp/root.key" -sha384 -days 7300 -set_serial 10 \
  -extfile "$tmp/ext.cnf" -extensions v3_int -out intermediate.pem
openssl x509 -req -in "$tmp/int.csr" -CA root.pem -CAkey "$tmp/root.key" -sha384 -days 7300 -set_serial 11 \
  -extfile "$tmp/ext.cnf" -extensions v3_int_nooid -out intermediate-no-oid.pem

openssl req -new -key leaf.key -subj "/CN=TEST ONLY Store Signing Leaf/O=saas-stack tests/C=AT" -out "$tmp/leaf.csr"
openssl x509 -req -in "$tmp/leaf.csr" -CA intermediate.pem -CAkey "$tmp/intermediate.key" -sha256 -days 3650 -set_serial 20 \
  -extfile "$tmp/ext.cnf" -extensions v3_leaf -out leaf.pem
openssl x509 -req -in "$tmp/leaf.csr" -CA intermediate.pem -CAkey "$tmp/intermediate.key" -sha256 -days 3650 -set_serial 21 \
  -extfile "$tmp/ext.cnf" -extensions v3_leaf_nooid -out leaf-no-oid.pem
# The intermediate-no-oid has the same key and name as intermediate.pem, so
# leaf.pem chains to it by signature too — the only difference is the marker.

echo "generated: root.pem other-root.pem intermediate.pem intermediate-no-oid.pem leaf.pem leaf-no-oid.pem leaf.key"
