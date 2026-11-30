"""Every JOSE refusal must arrive as an `OidcError` with a usable `code`.

This is a regression test with a scar. Authlib 1.8 raises from TWO unrelated
error hierarchies — `authlib.jose.errors` for the JWS/JWT decode and
`joserfc.errors` for the OIDC claim validation — whose `JoseError` base classes
share no ancestor. Catching only the first let a rejected `nonce` escape as a raw
`joserfc.errors.InvalidClaimError`, straight past the caller's `except OidcError`
and into a 500. Caught in a real sign-in against the local stack.

So: the SDK owns the mapping, and the mapping is tested against BOTH hierarchies.
"""

from __future__ import annotations

import joserfc.errors as joserfc_errors
import pytest
from authlib.jose import errors as authlib_errors

from saas_stack_oidc.client import _translate
from saas_stack_oidc.errors import OIDC_ERROR_CODES, OidcError


@pytest.mark.parametrize(
    "exc,expected",
    [
        (joserfc_errors.InvalidClaimError("nonce"), "invalid_nonce"),
        (joserfc_errors.MissingClaimError("nonce"), "invalid_nonce"),
        (joserfc_errors.InvalidClaimError("iss"), "invalid_issuer"),
        (joserfc_errors.InvalidClaimError("aud"), "invalid_audience"),
        (joserfc_errors.MissingClaimError("azp"), "invalid_audience"),
        (joserfc_errors.ExpiredTokenError("exp"), "token_expired"),
        (joserfc_errors.InvalidClaimError("nbf"), "token_expired"),
        (joserfc_errors.BadSignatureError(), "invalid_signature"),
        (joserfc_errors.DecodeError(), "invalid_id_token"),
        (joserfc_errors.MissingClaimError("sub"), "invalid_id_token"),
        (authlib_errors.InvalidClaimError("nonce"), "invalid_nonce"),
        (authlib_errors.MissingClaimError("nonce"), "invalid_nonce"),
        (authlib_errors.InvalidClaimError("iss"), "invalid_issuer"),
        (authlib_errors.InvalidClaimError("aud"), "invalid_audience"),
        (authlib_errors.ExpiredTokenError(), "token_expired"),
        (authlib_errors.BadSignatureError("x"), "invalid_signature"),
        (authlib_errors.DecodeError(), "invalid_id_token"),
        (authlib_errors.UnsupportedAlgorithmError(), "unsupported_algorithm"),
    ],
)
def test_every_jose_refusal_maps_to_a_code(exc: Exception, expected: str) -> None:
    translated = _translate(exc)
    assert isinstance(translated, OidcError)
    assert translated.code == expected


def test_an_unrecognised_refusal_still_becomes_an_oidc_error() -> None:
    """The default must be a rejection, never a pass-through."""
    translated = _translate(joserfc_errors.JoseError("something new"))
    assert isinstance(translated, OidcError)
    assert translated.code in OIDC_ERROR_CODES


def test_the_two_hierarchies_really_are_unrelated() -> None:
    """If this ever fails, the workaround above can be simplified away."""
    assert not issubclass(joserfc_errors.JoseError, authlib_errors.JoseError)
    assert not issubclass(authlib_errors.JoseError, joserfc_errors.JoseError)


def test_both_hierarchies_are_caught() -> None:
    from saas_stack_oidc.client import _JOSE_ERRORS

    assert isinstance(joserfc_errors.BadSignatureError(), _JOSE_ERRORS)
    assert isinstance(authlib_errors.BadSignatureError("x"), _JOSE_ERRORS)


def test_a_missing_key_is_told_apart_from_a_bad_token() -> None:
    """Only "no key matches" is worth refetching the JWKS for."""
    from saas_stack_oidc.client import _is_key_lookup_failure

    assert _is_key_lookup_failure(ValueError("Invalid JSON Web Key Set"))
    assert _is_key_lookup_failure(joserfc_errors.MissingKeyError())
    assert not _is_key_lookup_failure(joserfc_errors.BadSignatureError())
