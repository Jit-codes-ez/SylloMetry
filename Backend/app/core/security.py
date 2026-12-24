from datetime import datetime, timedelta, timezone
import logging
from typing import Any, Dict, Optional
import uuid
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import httpx
import jwt
from supabase_auth.errors import (
    AuthApiError,
    AuthError,
    AuthInvalidCredentialsError,
    AuthInvalidJwtError,
    AuthRetryableError,
    AuthSessionMissingError,
)

from app.core.config import settings
from app.core.supabase import get_supabase_admin_client, get_supabase_client
from app.schemas.signup import SafeUser
from app.schemas.admin import SafeAdmin

logger = logging.getLogger("app.core.security")

# HTTP Bearer scheme for Swagger UI and header extraction (auto_error=False to customize error messages)
bearer_scheme = HTTPBearer(auto_error=False)

ADMIN_JWT_ALGORITHM = "HS256"
ADMIN_JWT_ISSUER = "syllometry-admin"
ADMIN_JWT_AUDIENCE = "syllometry-admin-api"
ADMIN_JWT_TOKEN_TYPE = "admin_access"

_ADMIN_SECRET_PLACEHOLDERS = frozenset({
    "replace_with_a_generated_secret",
    "your-admin-jwt-secret",
    "changeme",
    "secret",
})


def _get_admin_jwt_secret() -> str:
    """
    Returns the configured ADMIN_JWT_SECRET or fails closed with HTTP 503.
    Never falls back to Supabase secrets or a hardcoded key.
    """
    secret = (settings.ADMIN_JWT_SECRET or "").strip()
    if (
        not secret
        or secret.lower() in _ADMIN_SECRET_PLACEHOLDERS
        or len(secret) < 32
    ):
        logger.error("Administrator JWT secret is missing or invalid.")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Administrator authentication is not configured cleanly. Please contact the system owner.",
        )

    supabase_secrets = {
        s for s in (
            (settings.SUPABASE_SERVICE_ROLE_KEY or "").strip(),
            settings.publishable_key.strip(),
        )
        if s
    }
    if secret in supabase_secrets:
        logger.error("ADMIN_JWT_SECRET must be separate from Supabase credentials.")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Administrator authentication configuration must be isolated from Supabase keys.",
        )

    return secret


def create_admin_access_token(
    admin_id: int,
    email: str,
    *,
    remember: bool = False,
) -> str:
    """Issues a dedicated backend-signed HS256 JWT for an authenticated administrator."""
    secret = _get_admin_jwt_secret()
    normalized_email = str(email).strip().lower()
    if not normalized_email or int(admin_id) <= 0:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Unable to issue administrator token for invalid identity.",
        )

    ttl_minutes = (
        settings.ADMIN_JWT_REMEMBER_EXPIRE_MINUTES
        if remember
        else settings.ADMIN_JWT_EXPIRE_MINUTES
    )
    now = datetime.now(timezone.utc)
    exp = now + timedelta(minutes=ttl_minutes)

    payload = {
        "sub": str(int(admin_id)),
        "admin_id": int(admin_id),
        "email": normalized_email,
        "role": "admin",
        "token_type": ADMIN_JWT_TOKEN_TYPE,
        "iss": ADMIN_JWT_ISSUER,
        "aud": ADMIN_JWT_AUDIENCE,
        "iat": int(now.timestamp()),
        "exp": int(exp.timestamp()),
        "jti": str(uuid.uuid4()),
    }
    return jwt.encode(payload, secret, algorithm=ADMIN_JWT_ALGORITHM)


def decode_admin_access_token(token: str) -> Dict[str, Any]:
    """
    Verifies a dedicated backend-signed administrator JWT.
    Explicitly validates the header algorithm (rejecting alg=none or mismatched algorithms),
    signature, expiration, issuer, audience, and required admin claims.
    """
    secret = _get_admin_jwt_secret()
    clean_token = (token or "").strip()
    if not clean_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Admin authentication token is missing.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        header = jwt.get_unverified_header(clean_token)
    except jwt.PyJWTError as exc:
        logger.warning("Malformed admin JWT header: %s", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator authentication token.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    if header.get("alg") != ADMIN_JWT_ALGORITHM:
        logger.warning("Rejected admin JWT with disallowed algorithm header: %s", header.get("alg"))
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator authentication token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        payload = jwt.decode(
            clean_token,
            secret,
            algorithms=[ADMIN_JWT_ALGORITHM],
            audience=ADMIN_JWT_AUDIENCE,
            issuer=ADMIN_JWT_ISSUER,
            options={
                "require": [
                    "sub",
                    "admin_id",
                    "email",
                    "role",
                    "token_type",
                    "iss",
                    "aud",
                    "iat",
                    "exp",
                    "jti",
                ],
                "verify_signature": True,
                "verify_exp": True,
                "verify_iat": True,
                "verify_iss": True,
                "verify_aud": True,
            },
        )
    except jwt.ExpiredSignatureError as exc:
        logger.warning("Expired admin JWT presented.")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Administrator session has expired. Please sign in again.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    except jwt.PyJWTError as exc:
        logger.warning("Admin JWT validation failed (%s).", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator authentication credentials.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    if (
        payload.get("role") != "admin"
        or payload.get("token_type") != ADMIN_JWT_TOKEN_TYPE
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator token claims.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        admin_id = int(payload["admin_id"])
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator identity claim.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    if admin_id <= 0 or str(payload.get("sub", "")).strip() != str(admin_id):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator subject claim.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    email = str(payload.get("email") or "").strip().lower()
    if not email:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid administrator email claim.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    payload["admin_id"] = admin_id
    payload["email"] = email
    return payload


def _reject_admin_token_on_user_route(token: str) -> None:
    """Explicitly prevents dedicated admin JWTs from authenticating ordinary-user routes."""
    try:
        unverified = jwt.decode(token, options={"verify_signature": False})
    except jwt.PyJWTError:
        return

    if isinstance(unverified, dict) and (
        unverified.get("token_type") == ADMIN_JWT_TOKEN_TYPE
        or unverified.get("iss") == ADMIN_JWT_ISSUER
        or unverified.get("aud") == ADMIN_JWT_AUDIENCE
    ):
        logger.warning("Rejected dedicated admin JWT on ordinary-user route.")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Administrator tokens cannot be used to access user endpoints.",
            headers={"WWW-Authenticate": "Bearer"},
        )

_TERMINAL_403_ERROR_CODES = frozenset({
    "session_not_found",
    "session_expired",
    "bad_jwt",
    "invalid_jwt",
    "user_not_found",
    "user_banned",
})

_TERMINAL_AUTH_MESSAGE_HINTS = (
    "session from session_id claim in jwt does not exist",
    "invalid jwt",
    "jwt expired",
    "token is expired",
    "signature is invalid",
    "user from sub claim in jwt does not exist",
    "session not found",
    "invalid token",
)


def _classify_supabase_auth_exception(exc: Exception, *, context: str = "user") -> HTTPException:
    """
    Distinguishes confirmed invalid/expired/revoked JWTs (HTTP 401) from transient
    upstream Supabase rate-limits, 5xx errors, or network/timeout failures (HTTP 503).
    """
    if isinstance(exc, (AuthInvalidJwtError, AuthSessionMissingError, AuthInvalidCredentialsError)):
        logger.warning("%s JWT invalid (%s): %s", context, type(exc).__name__, getattr(exc, "message", str(exc)))
        return HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session has expired or token is invalid. Please sign in again.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    if isinstance(exc, AuthRetryableError):
        logger.warning("Transient Supabase auth error during %s verification: %s", context, getattr(exc, "message", str(exc)))
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service is temporarily unavailable. Please try again shortly.",
        )

    if isinstance(exc, AuthApiError):
        err_status = getattr(exc, "status", None)
        err_code = str(getattr(exc, "code", "") or "").strip().lower()
        err_msg = str(getattr(exc, "message", "") or str(exc)).strip().lower()

        if err_status == 429 or "rate_limit" in err_code or "too many" in err_msg or "rate limit" in err_msg:
            logger.warning("Supabase rate-limited %s JWT verification (status=%s, code=%s).", context, err_status, err_code)
            return HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Authentication service is temporarily busy. Please try again shortly.",
            )

        if err_status is None or err_status == 0 or err_status >= 500:
            logger.warning("Supabase upstream %s during %s JWT verification (code=%s).", err_status, context, err_code)
            return HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Authentication service is temporarily unavailable. Please try again shortly.",
            )

        if err_status == 403:
            is_confirmed_invalid = (
                err_code in _TERMINAL_403_ERROR_CODES
                or any(hint in err_msg for hint in _TERMINAL_AUTH_MESSAGE_HINTS)
            )
            if is_confirmed_invalid:
                logger.warning("%s JWT rejected by Supabase (status=403, code=%s): %s", context, err_code, err_msg)
                return HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Session has expired or token is invalid. Please sign in again.",
                    headers={"WWW-Authenticate": "Bearer"},
                )
            logger.warning("Non-terminal 403 from Supabase during %s JWT verification (code=%s).", context, err_code)
            return HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Authentication service is temporarily unavailable. Please try again shortly.",
            )

        if err_status in (400, 401, 404, 422):
            logger.warning("%s JWT verification failed (status=%s, code=%s): %s", context, err_status, err_code, err_msg)
            return HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Session has expired or token is invalid. Please sign in again.",
                headers={"WWW-Authenticate": "Bearer"},
            )

        logger.warning("Unhandled AuthApiError status=%s during %s JWT verification.", err_status, context)
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service is temporarily unavailable. Please try again shortly.",
        )

    if isinstance(exc, (httpx.RequestError, TimeoutError, ConnectionError, OSError)):
        logger.warning("Network/timeout validating %s JWT: %s", context, type(exc).__name__)
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Unable to verify authentication due to a temporary connection issue. Please try again.",
        )

    if isinstance(exc, AuthError):
        logger.warning("Transient AuthError validating %s JWT (%s).", context, type(exc).__name__)
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service is temporarily unavailable. Please try again shortly.",
        )

    logger.error("Unexpected error validating %s JWT (%s): %s", context, type(exc).__name__, str(exc))
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Authentication service is temporarily unavailable. Please try again shortly.",
    )


def _verify_token_with_supabase(client: Any, token: str, *, context: str) -> Any:
    """Validates a Bearer JWT via Supabase `auth.get_user(token)` with strict error classification."""
    try:
        user_response = client.auth.get_user(token)
    except Exception as exc:
        raise _classify_supabase_auth_exception(exc, context=context) from exc

    auth_user = getattr(user_response, "user", None) or user_response
    if not auth_user or not getattr(auth_user, "id", None):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired authentication credentials.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return auth_user


async def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> SafeUser:
    """
    FastAPI dependency for authenticating requests using a Supabase JWT.

    1. Extracts Bearer token from the HTTP Authorization header.
    2. Validates the signature, session, and expiration against Supabase Auth (returning 503 on upstream/network errors).
    3. Retrieves user profile from the database (`public.users`), returning 503 on DB failure or 401 if absent.
    """
    if not credentials or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication token is missing. Please provide a valid Bearer token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    auth_user = None
    _reject_admin_token_on_user_route(credentials.credentials.strip())
    token = credentials.credentials.strip()
    client = get_supabase_client()
    admin_client = get_supabase_admin_client()
    target_client = admin_client or client

    auth_user = _verify_token_with_supabase(client, token, context="user")
    user_id = str(auth_user.id)
    email = str(getattr(auth_user, "email", "")).strip().lower()

    # Fetch profile from public.users; never convert DB outages into 401 missing-user responses
    profile = None
    try:
        res = target_client.table("users").select("*").eq("id", user_id).limit(1).execute()
        if res.data and len(res.data) > 0:
            profile = res.data[0]
        elif email:
            res_email = target_client.table("users").select("*").ilike("email", email).limit(1).execute()
            if res_email.data and len(res_email.data) > 0:
                profile = res_email.data[0]
    except Exception as db_exc:
        logger.error("Database lookup failed in public.users for %s: %s", user_id, str(db_exc))
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="User profile verification is temporarily unavailable. Please try again shortly.",
        ) from db_exc

    if not profile:
        logger.warning("User %s (%s) has token but does not exist in public.users", user_id, email)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Account does not exist in SylloMetry database. Please sign up first.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user_metadata = getattr(auth_user, "user_metadata", {}) or {}
    full_name = (
        (profile.get("full_name") if profile else None)
        or user_metadata.get("full_name")
        or user_metadata.get("name")
        or (email.split("@")[0].title() if email else "User")
    )

    registration_by = (
        (profile.get("registration_by") if profile else None)
        or ("Google" if getattr(auth_user, "app_metadata", {}).get("provider") == "google" else "Email")
    )

    created_at_val = getattr(auth_user, "created_at", None)
    created_at_str = (
        created_at_val.isoformat()
        if hasattr(created_at_val, "isoformat")
        else str(created_at_val) if created_at_val else None
    )

    return SafeUser(
        id=user_id,
        email=email,
        full_name=full_name,
        registration_by=registration_by,
        created_at=created_at_str,
        email_confirmed=bool(getattr(auth_user, "email_confirmed_at", True)),
    )


async def get_optional_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> Optional[SafeUser]:
    """
    FastAPI dependency that returns the authenticated SafeUser if a valid Bearer token
    is provided, or None if no token or an invalid token is provided.
    Useful for routes with public access but customized behavior for signed-in users.
    """
    if not credentials or not credentials.credentials:
        return None

    try:
        return await get_current_user(credentials)
    except HTTPException:
        return None


async def get_current_admin(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> SafeAdmin:
    """
    FastAPI dependency for authenticating administrator requests using a dedicated
    backend-signed HS256 JWT verified independently of Supabase Auth sessions.
    1. Extracts Bearer token from header.
    2. Verifies signature, explicit algorithm (HS256), expiration, issuer, audience, and admin claims.
    3. Confirms matching active administrator exists in public.admin (401 if absent/deleted, 503 on DB outage).
    """
    if not credentials or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Admin authentication token is missing.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = credentials.credentials.strip()
    claims = decode_admin_access_token(token)

    client = get_supabase_client()
    admin_client = get_supabase_admin_client()
    target_client = admin_client or client

    admin_rec = None
    try:
        res = (
            target_client.table("admin")
            .select("id, email")
            .eq("id", claims["admin_id"])
            .ilike("email", claims["email"])
            .limit(1)
            .execute()
        )
        if res.data and len(res.data) > 0:
            admin_rec = res.data[0]
    except Exception as db_exc:
        logger.error("Database lookup failed in public.admin for %s: %s", claims["email"], str(db_exc))
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Admin verification service is temporarily unavailable. Please try again shortly.",
        ) from db_exc

    if not admin_rec:
        logger.warning("Rejected admin token for missing/deleted admin ID=%s (%s)", claims["admin_id"], claims["email"])
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Administrator account is no longer active or credentials are invalid.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    verified_email = str(admin_rec["email"]).strip().lower()
    return SafeAdmin(
        id=admin_rec["id"],
        email=admin_rec["email"],
        role="admin",
        full_name=verified_email.split("@")[0].title(),
    )


