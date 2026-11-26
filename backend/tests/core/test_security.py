import uuid
from datetime import datetime, timedelta, timezone

import jwt
import pytest

from app.core.config import get_settings
from app.core.security import (
    InvalidTokenError,
    create_access_token,
    decode_access_token,
    generate_refresh_token,
    hash_password,
    hash_refresh_token,
    refresh_token_matches,
    verify_password,
)


def _sign(claims: dict[str, object], key: str | None = None) -> str:
    settings = get_settings()
    return jwt.encode(claims, key or settings.JWT_SECRET_KEY.get_secret_value(), algorithm=settings.JWT_ALGORITHM)


def _valid_claims(**overrides: object) -> dict[str, object]:
    now = datetime.now(timezone.utc)
    claims: dict[str, object] = {
        "sub": str(uuid.uuid4()),
        "type": "access",
        "iss": get_settings().JWT_ISSUER,
        "iat": now,
        "exp": now + timedelta(minutes=5),
        "jti": uuid.uuid4().hex,
    }
    claims.update(overrides)
    return claims


class TestPasswordHashing:
    def test_hash_is_argon2id_and_not_the_password(self) -> None:
        password_hash = hash_password("correct horse battery staple")

        assert password_hash.startswith("$argon2id$")
        assert "correct horse" not in password_hash

    def test_same_password_gets_a_fresh_salt(self) -> None:
        assert hash_password("same-password") != hash_password("same-password")

    def test_verify_accepts_right_and_rejects_wrong_password(self) -> None:
        password_hash = hash_password("right-password")

        assert verify_password(password_hash, "right-password") is True
        assert verify_password(password_hash, "wrong-password") is False

    def test_verify_returns_false_for_a_malformed_hash(self) -> None:
        assert verify_password("not-a-hash", "anything") is False


class TestAccessToken:
    def test_round_trip_returns_the_user_id(self) -> None:
        user_id = uuid.uuid4()
        token = create_access_token(user_id)

        assert decode_access_token(token.token) == user_id
        assert token.expires_in == 15 * 60

    def test_contains_expected_claims(self) -> None:
        token = create_access_token(uuid.uuid4()).token
        claims = jwt.decode(token, options={"verify_signature": False})

        assert set(claims) == {"sub", "type", "iss", "iat", "exp", "jti"}
        assert claims["type"] == "access"
        assert claims["exp"] - claims["iat"] == 15 * 60

    def test_expired_token_is_rejected(self) -> None:
        token = create_access_token(uuid.uuid4(), expires_delta=timedelta(seconds=-1)).token

        with pytest.raises(InvalidTokenError):
            decode_access_token(token)

    def test_wrong_signature_is_rejected(self) -> None:
        token = _sign(_valid_claims(), key="another-key-that-is-at-least-32-characters")

        with pytest.raises(InvalidTokenError):
            decode_access_token(token)

    @pytest.mark.parametrize("token_type", ["refresh", "id", ""])
    def test_wrong_token_type_is_rejected(self, token_type: str) -> None:
        with pytest.raises(InvalidTokenError):
            decode_access_token(_sign(_valid_claims(type=token_type)))

    @pytest.mark.parametrize("missing", ["sub", "type", "iss", "iat", "exp", "jti"])
    def test_missing_required_claim_is_rejected(self, missing: str) -> None:
        claims = _valid_claims()
        del claims[missing]

        with pytest.raises(InvalidTokenError):
            decode_access_token(_sign(claims))

    def test_wrong_issuer_is_rejected(self) -> None:
        with pytest.raises(InvalidTokenError):
            decode_access_token(_sign(_valid_claims(iss="someone-else")))

    def test_non_uuid_subject_is_rejected(self) -> None:
        with pytest.raises(InvalidTokenError):
            decode_access_token(_sign(_valid_claims(sub="42")))

    def test_unsigned_alg_none_token_is_rejected(self) -> None:
        token = jwt.encode(_valid_claims(), key=None, algorithm="none")

        with pytest.raises(InvalidTokenError):
            decode_access_token(token)

    @pytest.mark.parametrize("token", ["", "garbage", "a.b.c", "Bearer x"])
    def test_malformed_token_is_rejected(self, token: str) -> None:
        with pytest.raises(InvalidTokenError):
            decode_access_token(token)


class TestRefreshToken:
    def test_tokens_are_random_and_long(self) -> None:
        tokens = {generate_refresh_token() for _ in range(100)}

        assert len(tokens) == 100
        assert all(len(token) >= 43 for token in tokens)  # 32 bytes, base64url-encoded

    def test_hash_is_sha256_hex_and_deterministic(self) -> None:
        token = generate_refresh_token()

        assert hash_refresh_token(token) == hash_refresh_token(token)
        assert len(hash_refresh_token(token)) == 64
        assert token not in hash_refresh_token(token)

    def test_matches_only_its_own_hash(self) -> None:
        token = generate_refresh_token()

        assert refresh_token_matches(token, hash_refresh_token(token)) is True
        assert refresh_token_matches(generate_refresh_token(), hash_refresh_token(token)) is False
