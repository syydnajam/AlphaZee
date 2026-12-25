"""Versioned salted PBKDF2-SHA256 hashes; no plaintext credential defaults."""
import hashlib
import hmac
import secrets

import anyio
from starlette.concurrency import run_in_threadpool

ITERATIONS = 600_000
_AUTH_HASH_LIMITER = anyio.CapacityLimiter(3)


def hash_password(password: str, *, allow_short_local: bool = False, min_length: int | None = None) -> str:
    if allow_short_local:
        from app.config import settings
        if not settings.is_development:
            raise ValueError('Short passwords are permitted only for explicit local development provisioning.')
    minimum = min_length if min_length is not None else (6 if allow_short_local else 12)
    if not minimum <= len(password) <= 128:
        if allow_short_local:
            raise ValueError('Local development password must contain 6 to 128 characters.')
        raise ValueError(f'Password must contain {minimum} to 128 characters.')
    salt = secrets.token_hex(32)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), ITERATIONS).hex()
    return f'pbkdf2_sha256${ITERATIONS}${salt}${digest}'


def verify_password(password: str, encoded: str) -> bool:
    try:
        scheme, rounds, salt, expected = encoded.split('$')
        if scheme != 'pbkdf2_sha256' or int(rounds) != ITERATIONS or len(salt) != 64 or len(expected) != 64:
            return False
        if len(password) > 128:
            return False
        actual = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), int(rounds)).hex()
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


# Unknown usernames incur the same password work without a real credential.
DUMMY_HASH = f'pbkdf2_sha256${ITERATIONS}$' + '00' * 32 + '$' + '00' * 32


async def verify_password_bounded(password: str, encoded: str) -> bool:
    """Offload CPU-heavy PBKDF2 verification to the threadpool under a concurrency cap."""
    async with _AUTH_HASH_LIMITER:
        return await run_in_threadpool(verify_password, password, encoded)
