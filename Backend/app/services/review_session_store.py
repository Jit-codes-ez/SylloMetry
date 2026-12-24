from datetime import datetime, timezone
import json
import logging
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger("app.services.review_session_store")

# Define persistent storage location under Backend/data/review_staging.db
_BACKEND_DIR = Path(__file__).resolve().parent.parent.parent
_DATA_DIR = _BACKEND_DIR / "data"
_DB_PATH = _DATA_DIR / "review_staging.db"

SOURCE_INDUSTRY = "industry"
SOURCE_JOB_DESCRIPTION = "job_description"
SOURCE_ACADEMIC = "academic"
VALID_SOURCE_TYPES = (SOURCE_INDUSTRY, SOURCE_JOB_DESCRIPTION, SOURCE_ACADEMIC)
ACTIVE_JOB_STATUSES = ("in_progress", "running")
REVIEWABLE_JOB_STATUSES = ("completed", "completed_with_warnings")
JOB_LEASE_TTL_SECONDS = 45.0
JOB_HEARTBEAT_INTERVAL_SECONDS = 10.0

_worker_id_lock = threading.Lock()
_cached_worker_pid: Optional[int] = None
_cached_worker_id: Optional[str] = None


def get_worker_instance_id() -> str:
    """
    Returns a process-unique worker identifier, automatically regenerating if
    `os.getpid()` changes after a process fork.
    """
    global _cached_worker_pid, _cached_worker_id
    current_pid = os.getpid()
    with _worker_id_lock:
        if _cached_worker_id is None or _cached_worker_pid != current_pid:
            _cached_worker_pid = current_pid
            _cached_worker_id = f"{current_pid}-{uuid.uuid4().hex[:8]}"
        return _cached_worker_id

APPROVAL_PENDING_REVIEW = "pending_review"
APPROVAL_REVIEW_IN_PROGRESS = "review_in_progress"
APPROVAL_APPROVING = "approving"
APPROVAL_APPROVED = "approved"
APPROVAL_FAILED = "approval_failed"
VALID_APPROVAL_STATUSES = (
    APPROVAL_PENDING_REVIEW,
    APPROVAL_REVIEW_IN_PROGRESS,
    APPROVAL_APPROVING,
    APPROVAL_APPROVED,
    APPROVAL_FAILED,
)


def normalize_source_type(source_type: Optional[str]) -> str:
    """Validates and normalizes a staging source identifier."""
    norm = (source_type or SOURCE_INDUSTRY).strip().lower()
    if norm not in VALID_SOURCE_TYPES:
        raise ValueError(f"Unsupported extraction source_type '{source_type}'. Expected one of {VALID_SOURCE_TYPES}.")
    return norm


def make_source_key(document_id: int, source_type: Optional[str] = SOURCE_INDUSTRY) -> str:
    """Builds a source-scoped staging key such as 'industry:123' or 'job_description:123'."""
    norm_source = normalize_source_type(source_type)
    return f"{norm_source}:{int(document_id)}"


def _get_connection() -> sqlite3.Connection:
    """Returns a connection to the SQLite review staging database."""
    _DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(_DB_PATH), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    return conn


def init_staging_db() -> None:
    """
    Initializes and idempotently migrates persistent tables for extraction jobs and review sessions.
    Ensures every record carries a source-aware `source_type` + `source_key` (`industry:{id}` or
    `job_description:{id}`) so overlapping numeric IDs across tables cannot collide.
    """
    with _get_connection() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS extraction_jobs (
                job_id TEXT PRIMARY KEY,
                document_id INTEGER NOT NULL,
                source_type TEXT NOT NULL DEFAULT 'industry',
                source_key TEXT,
                status TEXT NOT NULL,
                total_windows INTEGER NOT NULL DEFAULT 0,
                processed_windows INTEGER NOT NULL DEFAULT 0,
                failed_windows TEXT DEFAULT '[]',
                items_count INTEGER NOT NULL DEFAULT 0,
                current_step TEXT DEFAULT '',
                extraction_data TEXT DEFAULT '[]',
                summary_data TEXT DEFAULT '{}',
                error TEXT,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS review_sessions (
                session_id TEXT PRIMARY KEY,
                document_id INTEGER NOT NULL,
                source_type TEXT NOT NULL DEFAULT 'industry',
                source_key TEXT NOT NULL UNIQUE,
                job_id TEXT,
                admin_email TEXT,
                status TEXT NOT NULL DEFAULT 'in_review',
                session_data TEXT NOT NULL,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            );
            """
        )

        # Safely migrate pre-existing extraction_jobs missing source_type / source_key
        ej_cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(extraction_jobs)").fetchall()
        }
        if "source_type" not in ej_cols:
            conn.execute(
                "ALTER TABLE extraction_jobs ADD COLUMN source_type TEXT NOT NULL DEFAULT 'industry';"
            )
        if "source_key" not in ej_cols:
            conn.execute("ALTER TABLE extraction_jobs ADD COLUMN source_key TEXT;")
        if "owner_user_id" not in ej_cols:
            conn.execute("ALTER TABLE extraction_jobs ADD COLUMN owner_user_id TEXT;")

        conn.execute(
            """
            UPDATE extraction_jobs
            SET source_type = COALESCE(NULLIF(TRIM(source_type), ''), 'industry'),
                source_key = COALESCE(NULLIF(TRIM(source_type), ''), 'industry') || ':' || document_id
            WHERE source_key IS NULL OR TRIM(source_key) = '';
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_extraction_jobs_doc
            ON extraction_jobs (document_id, created_at DESC);
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_extraction_jobs_source_key
            ON extraction_jobs (source_key, created_at DESC);
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_extraction_jobs_source_owner
            ON extraction_jobs (source_key, owner_user_id, created_at DESC);
            """
        )

        # Safely migrate legacy review_sessions (which had UNIQUE(document_id) instead of UNIQUE(source_key))
        rs_cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(review_sessions)").fetchall()
        }
        if "source_key" not in rs_cols or "source_type" not in rs_cols:
            conn.executescript(
                """
                DROP TABLE IF EXISTS review_sessions__migrated;
                CREATE TABLE review_sessions__migrated (
                    session_id TEXT PRIMARY KEY,
                    document_id INTEGER NOT NULL,
                    source_type TEXT NOT NULL DEFAULT 'industry',
                    source_key TEXT NOT NULL UNIQUE,
                    job_id TEXT,
                    admin_email TEXT,
                    status TEXT NOT NULL DEFAULT 'in_review',
                    session_data TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                INSERT INTO review_sessions__migrated (
                    session_id, document_id, source_type, source_key,
                    job_id, admin_email, status, session_data, created_at, updated_at
                )
                SELECT
                    session_id,
                    document_id,
                    'industry',
                    'industry:' || document_id,
                    job_id,
                    admin_email,
                    status,
                    session_data,
                    created_at,
                    updated_at
                FROM review_sessions;
                DROP TABLE review_sessions;
                ALTER TABLE review_sessions__migrated RENAME TO review_sessions;
                """
            )

        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_review_sessions_doc
            ON review_sessions (document_id);
            """
        )
        conn.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_review_sessions_source_key
            ON review_sessions (source_key);
            """
        )
    if "reconcile_expired_active_jobs" in globals():
        reconcile_expired_active_jobs()
    logger.info("Initialized persistent review staging store at %s", _DB_PATH)


# Initialize schema on module import
init_staging_db()


# -----------------------------------------------------------------------------
# Extraction Job Persistence
# -----------------------------------------------------------------------------

def _row_to_job_dict(row: sqlite3.Row) -> Dict[str, Any]:
    keys = row.keys()
    return {
        "job_id": row["job_id"],
        "document_id": row["document_id"],
        "source_type": row["source_type"] or SOURCE_INDUSTRY,
        "source_key": row["source_key"] or make_source_key(row["document_id"], row["source_type"]),
        "owner_user_id": row["owner_user_id"] if "owner_user_id" in keys else None,
        "status": row["status"],
        "total_windows": row["total_windows"],
        "processed_windows": row["processed_windows"],
        "failed_windows": json.loads(row["failed_windows"] or "[]"),
        "items_count": row["items_count"],
        "current_step": row["current_step"],
        "extraction_data": json.loads(row["extraction_data"] or "[]"),
        "summary_data": json.loads(row["summary_data"] or "{}"),
        "error": row["error"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def save_extraction_job(
    job_id: str,
    document_id: int,
    status: str,
    total_windows: int = 0,
    processed_windows: int = 0,
    failed_windows: Optional[List[Dict[str, Any]]] = None,
    items_count: int = 0,
    current_step: str = "",
    extraction_data: Optional[List[Dict[str, Any]]] = None,
    summary_data: Optional[Dict[str, Any]] = None,
    error: Optional[str] = None,
    source_type: str = SOURCE_INDUSTRY,
    owner_user_id: Optional[str] = None,
    require_active: bool = False,
) -> bool:
    """
    Persists or updates a source- and owner-isolated extraction job record.
    Returns True if a row was inserted or updated, or False when blocked by an
    active/cancelled guard (such as attempting to finalize an already cancelled job).
    """
    now = time.time()
    norm_source = normalize_source_type(source_type)
    clean_owner = owner_user_id.strip() if isinstance(owner_user_id, str) and owner_user_id.strip() else None
    if norm_source == SOURCE_ACADEMIC and not clean_owner:
        raise ValueError("owner_user_id is required when storing academic extraction jobs.")

    source_key = make_source_key(document_id, norm_source)
    summary_payload = dict(summary_data or {})
    if status in ACTIVE_JOB_STATUSES:
        summary_payload.setdefault("worker_id", get_worker_instance_id())
        summary_payload.setdefault("heartbeat_at", now)
        summary_payload.setdefault("lease_expires_at", now + JOB_LEASE_TTL_SECONDS)
    failed_json = json.dumps(failed_windows or [])
    extraction_json = json.dumps(extraction_data or [])
    summary_json = json.dumps(summary_payload)

    if status == "cancelled" or require_active:
        conflict_where = " WHERE extraction_jobs.status IN ('in_progress', 'running')"
    else:
        conflict_where = " WHERE extraction_jobs.status != 'cancelled'"
    if clean_owner is not None:
        conflict_where += " AND (extraction_jobs.owner_user_id IS NULL OR extraction_jobs.owner_user_id = excluded.owner_user_id)"

    with _get_connection() as conn:
        before_changes = conn.total_changes
        conn.execute(
            f"""
            INSERT INTO extraction_jobs (
                job_id, document_id, source_type, source_key, owner_user_id, status,
                total_windows, processed_windows, failed_windows, items_count, current_step,
                extraction_data, summary_data, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_id) DO UPDATE SET
                owner_user_id = COALESCE(excluded.owner_user_id, extraction_jobs.owner_user_id),
                status = excluded.status,
                total_windows = excluded.total_windows,
                processed_windows = excluded.processed_windows,
                failed_windows = excluded.failed_windows,
                items_count = excluded.items_count,
                current_step = excluded.current_step,
                extraction_data = excluded.extraction_data,
                summary_data = excluded.summary_data,
                error = excluded.error,
                updated_at = excluded.updated_at{conflict_where}
            """,
            (
                job_id,
                document_id,
                norm_source,
                source_key,
                clean_owner,
                status,
                total_windows,
                processed_windows,
                failed_json,
                items_count,
                current_step,
                extraction_json,
                summary_json,
                error,
                now,
                now,
            ),
        )
        return (conn.total_changes - before_changes) > 0


def cancel_active_extraction_job(
    job_id: str,
    *,
    current_step: str,
    error: str,
    source_type: Optional[str] = None,
    owner_user_id: Optional[str] = None,
) -> bool:
    """
    Atomically transitions an extraction job in SQLite from an active state
    (`in_progress` or `running`) to `cancelled`. Returns True iff a row was updated.
    """
    norm_source = normalize_source_type(source_type) if source_type is not None else None
    clauses = ["job_id = ?", "status IN ('in_progress', 'running')"]
    params: List[Any] = [job_id]

    if norm_source is not None:
        clauses.append("source_type = ?")
        params.append(norm_source)

    if norm_source == SOURCE_ACADEMIC:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            raise ValueError("owner_user_id is required when cancelling academic extraction jobs.")
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())
    elif owner_user_id is not None:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            return False
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())

    now = time.time()
    sql = (
        "UPDATE extraction_jobs "
        "SET status = 'cancelled', current_step = ?, error = ?, updated_at = ? "
        f"WHERE {' AND '.join(clauses)}"
    )
    with _get_connection() as conn:
        before_changes = conn.total_changes
        conn.execute(sql, (current_step, error, now, *params))
        return (conn.total_changes - before_changes) > 0


def update_job_progress(job_id: str, done: int, total: int, step: str) -> None:
    """Updates progress counters in the persistent database while active."""
    now = time.time()
    with _get_connection() as conn:
        conn.execute(
            """
            UPDATE extraction_jobs
            SET processed_windows = ?, total_windows = ?, current_step = ?, updated_at = ?
            WHERE job_id = ? AND status IN ('in_progress', 'running')
            """,
            (done, total, step, now, job_id),
        )


def get_extraction_job(
    job_id: str,
    *,
    source_type: Optional[str] = None,
    owner_user_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Retrieves an extraction job by ID with optional source_type and owner_user_id isolation."""
    norm_source = normalize_source_type(source_type) if source_type is not None else None
    clauses = ["job_id = ?"]
    params: List[Any] = [job_id]

    if norm_source is not None:
        clauses.append("source_type = ?")
        params.append(norm_source)

    if norm_source == SOURCE_ACADEMIC:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            raise ValueError("owner_user_id is required when querying academic extraction jobs.")
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())
    elif owner_user_id is not None:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            return None
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())

    sql = f"SELECT * FROM extraction_jobs WHERE {' AND '.join(clauses)} LIMIT 1"
    with _get_connection() as conn:
        row = conn.execute(sql, tuple(params)).fetchone()
        if not row:
            return None
        return _row_to_job_dict(row)


def get_latest_job_for_document(
    document_id: int,
    source_type: str = SOURCE_INDUSTRY,
    *,
    owner_user_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Retrieves the most recent extraction job for a source-scoped document (`source_key`)."""
    norm_source = normalize_source_type(source_type)
    source_key = make_source_key(document_id, norm_source)

    clauses = ["source_key = ?"]
    params: List[Any] = [source_key]

    if norm_source == SOURCE_ACADEMIC:
        clean_owner = owner_user_id.strip() if isinstance(owner_user_id, str) else ""
        if not clean_owner:
            raise ValueError("owner_user_id is required when querying academic extraction jobs.")
        clauses.append("owner_user_id = ?")
        params.append(clean_owner)
    elif owner_user_id is not None:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            return None
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())

    sql = f"SELECT * FROM extraction_jobs WHERE {' AND '.join(clauses)} ORDER BY created_at DESC LIMIT 1"
    with _get_connection() as conn:
        row = conn.execute(sql, tuple(params)).fetchone()
        if not row:
            return None
        return _row_to_job_dict(row)


def get_latest_jobs_for_documents(
    document_ids: Sequence[int],
    source_type: str = SOURCE_ACADEMIC,
    *,
    owner_user_id: Optional[str] = None,
) -> Dict[int, Dict[str, Any]]:
    """
    Batch-fetches lightweight latest job metadata keyed by `document_id`
    without deserializing large `extraction_data` payloads.
    """
    clean_ids = sorted({int(d) for d in document_ids if isinstance(d, int) and not isinstance(d, bool) and d > 0})
    if not clean_ids:
        return {}

    norm_source = normalize_source_type(source_type)
    source_keys = [make_source_key(doc_id, norm_source) for doc_id in clean_ids]
    placeholders = ", ".join("?" for _ in source_keys)

    clauses = [f"source_key IN ({placeholders})"]
    params: List[Any] = list(source_keys)

    if norm_source == SOURCE_ACADEMIC:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            raise ValueError("owner_user_id is required when querying academic extraction jobs.")
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())
    elif owner_user_id is not None:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            return {}
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())

    sql = (
        "SELECT job_id, document_id, source_type, source_key, owner_user_id, status, "
        "total_windows, processed_windows, items_count, current_step, summary_data, "
        "error, created_at, updated_at "
        f"FROM extraction_jobs WHERE {' AND '.join(clauses)} "
        "ORDER BY created_at DESC"
    )
    latest_by_doc: Dict[int, Dict[str, Any]] = {}
    with _get_connection() as conn:
        for row in conn.execute(sql, tuple(params)).fetchall():
            doc_id = int(row["document_id"])
            if doc_id in latest_by_doc:
                continue
            latest_by_doc[doc_id] = {
                "job_id": row["job_id"],
                "document_id": doc_id,
                "source_type": row["source_type"] or norm_source,
                "source_key": row["source_key"] or make_source_key(doc_id, norm_source),
                "owner_user_id": row["owner_user_id"],
                "status": row["status"],
                "total_windows": row["total_windows"],
                "processed_windows": row["processed_windows"],
                "items_count": row["items_count"],
                "current_step": row["current_step"],
                "summary_data": json.loads(row["summary_data"] or "{}"),
                "error": row["error"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
            }
    return latest_by_doc


def list_completed_academic_timing_samples(limit: int = 150) -> List[Dict[str, Any]]:
    """
    Lightweight read-only query retrieving recent completed academic extraction job
    metadata and `summary_data` without deserializing `extraction_data`.
    """
    clean_limit = max(1, min(int(limit), 500))
    sql = (
        "SELECT job_id, document_id, source_type, status, total_windows, "
        "processed_windows, summary_data, created_at "
        "FROM extraction_jobs "
        "WHERE source_type = ? AND status = 'completed' "
        "ORDER BY created_at DESC "
        "LIMIT ?"
    )
    rows_out: List[Dict[str, Any]] = []
    with _get_connection() as conn:
        for row in conn.execute(sql, (SOURCE_ACADEMIC, clean_limit)).fetchall():
            rows_out.append({
                "job_id": row["job_id"],
                "document_id": int(row["document_id"]),
                "source_type": row["source_type"] or SOURCE_ACADEMIC,
                "status": row["status"],
                "total_windows": row["total_windows"],
                "processed_windows": row["processed_windows"],
                "summary_data": json.loads(row["summary_data"] or "{}"),
                "created_at": row["created_at"],
            })
    return rows_out


def remove_staged_academic_item(
    *,
    job_id: str,
    document_id: int,
    owner_user_id: str,
    temp_id: str,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Atomically removes a single temporary skill item identified by `temp_id` from an
    owner-scoped academic extraction job (`academic:{document_id}`) if still reviewable.
    Returns `(updated_job_dict, reason)` where reason is one of:
    'removed', 'job_not_found', 'job_not_reviewable', 'already_approved_or_approving', 'item_not_found'.
    """
    if not isinstance(owner_user_id, str) or not owner_user_id.strip():
        raise ValueError("owner_user_id is required when modifying academic extraction items.")
    clean_owner = owner_user_id.strip()
    clean_temp_id = (temp_id or "").strip()
    if not clean_temp_id:
        return None, "item_not_found"

    source_key = make_source_key(document_id, SOURCE_ACADEMIC)
    now = time.time()

    with _get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """
            SELECT * FROM extraction_jobs
            WHERE job_id = ? AND source_type = ? AND source_key = ? AND owner_user_id = ?
            LIMIT 1
            """,
            (job_id, SOURCE_ACADEMIC, source_key, clean_owner),
        ).fetchone()
        if not row:
            conn.rollback()
            return None, "job_not_found"

        if row["status"] not in REVIEWABLE_JOB_STATUSES:
            conn.rollback()
            return None, "job_not_reviewable"

        summary_data = json.loads(row["summary_data"] or "{}")
        curr_approval = summary_data.get("approval_status") or APPROVAL_PENDING_REVIEW
        if curr_approval in (APPROVAL_APPROVING, APPROVAL_APPROVED):
            conn.rollback()
            return None, "already_approved_or_approving"

        items = json.loads(row["extraction_data"] or "[]")
        filtered_items = [
            it for it in items
            if not (isinstance(it, dict) and str(it.get("temp_id") or "").strip() == clean_temp_id)
        ]
        if len(filtered_items) == len(items):
            conn.rollback()
            return None, "item_not_found"

        summary_data["approval_status"] = APPROVAL_REVIEW_IN_PROGRESS
        summary_data.pop("approval_error", None)

        conn.execute(
            """
            UPDATE extraction_jobs
            SET extraction_data = ?, items_count = ?, summary_data = ?, updated_at = ?
            WHERE job_id = ? AND source_type = ? AND source_key = ? AND owner_user_id = ?
            """,
            (
                json.dumps(filtered_items),
                len(filtered_items),
                json.dumps(summary_data),
                now,
                job_id,
                SOURCE_ACADEMIC,
                source_key,
                clean_owner,
            ),
        )
        updated_row = conn.execute(
            "SELECT * FROM extraction_jobs WHERE job_id = ? LIMIT 1",
            (job_id,),
        ).fetchone()
        conn.commit()
        return (_row_to_job_dict(updated_row) if updated_row else None), "removed"


def update_academic_job_approval_state(
    *,
    job_id: str,
    document_id: int,
    owner_user_id: str,
    summary_patch: Dict[str, Any],
    allowed_current_approval_statuses: Optional[Tuple[str, ...]] = None,
    current_step: Optional[str] = None,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Atomically updates approval metadata inside `extraction_jobs.summary_data` for an
    owner-scoped completed academic extraction job (`academic:{document_id}`).
    Returns `(job_dict, outcome)` where outcome is 'updated', 'job_not_found',
    'job_not_reviewable', or 'conflict:<current_approval_status>'.
    """
    if not isinstance(owner_user_id, str) or not owner_user_id.strip():
        raise ValueError("owner_user_id is required when updating academic approval state.")
    clean_owner = owner_user_id.strip()
    source_key = make_source_key(document_id, SOURCE_ACADEMIC)
    now = time.time()

    with _get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """
            SELECT * FROM extraction_jobs
            WHERE job_id = ? AND source_type = ? AND source_key = ? AND owner_user_id = ?
            LIMIT 1
            """,
            (job_id, SOURCE_ACADEMIC, source_key, clean_owner),
        ).fetchone()
        if not row:
            conn.rollback()
            return None, "job_not_found"

        if row["status"] not in REVIEWABLE_JOB_STATUSES:
            conn.rollback()
            return _row_to_job_dict(row), "job_not_reviewable"

        summary_data = json.loads(row["summary_data"] or "{}")
        curr_approval = summary_data.get("approval_status") or APPROVAL_PENDING_REVIEW
        if (
            allowed_current_approval_statuses is not None
            and curr_approval not in allowed_current_approval_statuses
        ):
            conn.rollback()
            return _row_to_job_dict(row), f"conflict:{curr_approval}"

        for k, v in summary_patch.items():
            if v is None:
                summary_data.pop(k, None)
            else:
                summary_data[k] = v

        if current_step is not None:
            conn.execute(
                """
                UPDATE extraction_jobs
                SET summary_data = ?, current_step = ?, updated_at = ?
                WHERE job_id = ? AND source_type = ? AND source_key = ? AND owner_user_id = ?
                """,
                (
                    json.dumps(summary_data),
                    current_step,
                    now,
                    job_id,
                    SOURCE_ACADEMIC,
                    source_key,
                    clean_owner,
                ),
            )
        else:
            conn.execute(
                """
                UPDATE extraction_jobs
                SET summary_data = ?, updated_at = ?
                WHERE job_id = ? AND source_type = ? AND source_key = ? AND owner_user_id = ?
                """,
                (
                    json.dumps(summary_data),
                    now,
                    job_id,
                    SOURCE_ACADEMIC,
                    source_key,
                    clean_owner,
                ),
            )

        updated_row = conn.execute(
            "SELECT * FROM extraction_jobs WHERE job_id = ? LIMIT 1",
            (job_id,),
        ).fetchone()
        conn.commit()
        return (_row_to_job_dict(updated_row) if updated_row else None), "updated"


def renew_active_job_leases(
    job_ids: Sequence[str],
    *,
    worker_id: Optional[str] = None,
    lease_ttl_seconds: float = JOB_LEASE_TTL_SECONDS,
) -> int:
    """
    Renews lease timestamps in `summary_data` for actively executing jobs owned by the
    requesting worker (or unowned active rows) without modifying `updated_at`, terminal
    jobs, or another live worker's ownership.
    """
    clean_ids = sorted({str(jid).strip() for jid in job_ids if isinstance(jid, str) and jid.strip()})
    if not clean_ids:
        return 0

    effective_worker_id = (
        worker_id.strip()
        if isinstance(worker_id, str) and worker_id.strip()
        else get_worker_instance_id()
    )
    now = time.time()
    lease_until = now + max(1.0, float(lease_ttl_seconds))
    updated_count = 0
    with _get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        for jid in clean_ids:
            row = conn.execute(
                "SELECT summary_data FROM extraction_jobs WHERE job_id = ? AND status IN ('in_progress', 'running') LIMIT 1",
                (jid,),
            ).fetchone()
            if not row:
                continue
            summary_data = json.loads(row["summary_data"] or "{}")
            existing_owner = summary_data.get("worker_id")
            if (
                isinstance(existing_owner, str)
                and existing_owner.strip()
                and existing_owner.strip() != effective_worker_id
            ):
                logger.warning(
                    "Skipped lease renewal for job %s: owned by worker '%s', not '%s'.",
                    jid,
                    existing_owner,
                    effective_worker_id,
                )
                continue
            summary_data["worker_id"] = (
                existing_owner.strip()
                if isinstance(existing_owner, str) and existing_owner.strip()
                else effective_worker_id
            )
            summary_data["heartbeat_at"] = now
            summary_data["lease_expires_at"] = lease_until
            conn.execute(
                """
                UPDATE extraction_jobs
                SET summary_data = ?
                WHERE job_id = ? AND status IN ('in_progress', 'running')
                """,
                (json.dumps(summary_data), jid),
            )
            updated_count += 1
        conn.commit()
    return updated_count


def reconcile_expired_active_jobs(
    *,
    exclude_job_ids: Sequence[str] = (),
    now: Optional[float] = None,
    stale_legacy_seconds: float = JOB_LEASE_TTL_SECONDS,
) -> List[str]:
    """
    Transitions active SQLite jobs whose worker lease has expired (e.g. due to process crash
    or server restart) into `failed`, preserving all recorded timing telemetry and leaving
    `extraction_completed_at` as None. Live jobs with valid leases and `exclude_job_ids`
    are left untouched.
    """
    check_now = float(now) if now is not None else time.time()
    excluded = {str(jid).strip() for jid in exclude_job_ids if isinstance(jid, str) and jid.strip()}
    reconciled_ids: List[str] = []

    with _get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT job_id, source_type, summary_data, updated_at FROM extraction_jobs WHERE status IN ('in_progress', 'running')"
        ).fetchall()

        for row in rows:
            jid = str(row["job_id"])
            if jid in excluded:
                continue

            summary_data = json.loads(row["summary_data"] or "{}")
            lease_exp = summary_data.get("lease_expires_at")
            if isinstance(lease_exp, (int, float)) and not isinstance(lease_exp, bool):
                is_expired = float(lease_exp) < check_now
            else:
                # Fallback for legacy pre-lease rows that lack lease_expires_at
                is_expired = (float(row["updated_at"]) + float(stale_legacy_seconds)) < check_now

            if not is_expired:
                continue

            source_type = normalize_source_type(row["source_type"] or SOURCE_INDUSTRY)
            summary_data["extraction_completed_at"] = None
            summary_data["stale_reconciled_at"] = datetime.fromtimestamp(check_now, tz=timezone.utc).isoformat()
            err_msg = (
                "Syllabus analysis was interrupted before completion. Please try again."
                if source_type == SOURCE_ACADEMIC
                else "Extraction job was interrupted because its worker lease expired."
            )
            step_label = "Analysis interrupted" if source_type == SOURCE_ACADEMIC else "Extraction interrupted."

            conn.execute(
                """
                UPDATE extraction_jobs
                SET status = 'failed', current_step = ?, error = ?, summary_data = ?, updated_at = ?
                WHERE job_id = ? AND status IN ('in_progress', 'running')
                """,
                (
                    step_label,
                    err_msg,
                    json.dumps(summary_data),
                    check_now,
                    jid,
                ),
            )
            reconciled_ids.append(jid)

        conn.commit()
    return reconciled_ids


def get_active_job_ids(*, exclude_job_ids: Sequence[str] = ()) -> set:
    """
    Reconciles expired active leases and returns distinct currently live job_ids across
    all source types.
    """
    reconcile_expired_active_jobs(exclude_job_ids=exclude_job_ids)
    with _get_connection() as conn:
        rows = conn.execute(
            "SELECT job_id FROM extraction_jobs WHERE status IN ('in_progress', 'running')"
        ).fetchall()
        return {str(row["job_id"]) for row in rows if row["job_id"]}


# Reconcile any pre-existing expired leases once store helpers are loaded
reconcile_expired_active_jobs()


def merge_extraction_job_summary(
    job_id: str,
    summary_patch: Dict[str, Any],
    *,
    allowed_statuses: Sequence[str] = ACTIVE_JOB_STATUSES,
    total_windows: Optional[int] = None,
    processed_windows: Optional[int] = None,
    touch_updated_at: bool = True,
    worker_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Atomically merges `summary_patch` into `extraction_jobs.summary_data` when the job's
    current status matches `allowed_statuses`. Enforces worker ownership on active jobs:
    a caller cannot modify `summary_data` or extend the lease of an active job owned by
    another worker. Preserves unrelated timing and approval metadata.
    Returns the updated job dict, or None if not found, status mismatched, or owned by
    another worker.
    """
    clean_statuses = tuple(s for s in allowed_statuses if isinstance(s, str) and s.strip())
    if not clean_statuses or not summary_patch:
        return None

    effective_worker_id = (
        worker_id.strip()
        if isinstance(worker_id, str) and worker_id.strip()
        else get_worker_instance_id()
    )
    placeholders = ", ".join("?" for _ in clean_statuses)
    with _get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            f"SELECT * FROM extraction_jobs WHERE job_id = ? AND status IN ({placeholders}) LIMIT 1",
            (job_id, *clean_statuses),
        ).fetchone()
        if not row:
            conn.rollback()
            return None

        summary_data = json.loads(row["summary_data"] or "{}")
        existing_owner_raw = summary_data.get("worker_id")
        clean_existing_owner = (
            existing_owner_raw.strip()
            if isinstance(existing_owner_raw, str) and existing_owner_raw.strip()
            else None
        )

        # Enforce ownership on active jobs: never mutate or extend lease for another worker's job.
        if row["status"] in ACTIVE_JOB_STATUSES:
            if clean_existing_owner is not None and clean_existing_owner != effective_worker_id:
                conn.rollback()
                logger.warning(
                    "Skipped checkpoint merge/lease extension for active job %s: owned by worker '%s', not '%s'.",
                    job_id,
                    clean_existing_owner,
                    effective_worker_id,
                )
                return None

        for k, v in summary_patch.items():
            # Never allow callers to silently transfer ownership or overwrite lease timestamps via patch
            if k in ("worker_id", "heartbeat_at", "lease_expires_at"):
                continue
            summary_data[k] = v

        # Extend active job leases on successful checkpoints using the same claiming rules as renewal
        if row["status"] in ACTIVE_JOB_STATUSES:
            hb_now = time.time()
            summary_data["worker_id"] = clean_existing_owner if clean_existing_owner is not None else effective_worker_id
            summary_data["heartbeat_at"] = hb_now
            summary_data["lease_expires_at"] = hb_now + JOB_LEASE_TTL_SECONDS

        next_total = row["total_windows"] if total_windows is None else int(total_windows)
        next_done = row["processed_windows"] if processed_windows is None else int(processed_windows)
        next_updated = time.time() if touch_updated_at else row["updated_at"]

        conn.execute(
            """
            UPDATE extraction_jobs
            SET summary_data = ?, total_windows = ?, processed_windows = ?, updated_at = ?
            WHERE job_id = ? AND status IN (""" + placeholders + """)
            """,
            (
                json.dumps(summary_data),
                next_total,
                next_done,
                next_updated,
                job_id,
                *clean_statuses,
            ),
        )
        updated_row = conn.execute(
            "SELECT * FROM extraction_jobs WHERE job_id = ? LIMIT 1",
            (job_id,),
        ).fetchone()
        conn.commit()
        return _row_to_job_dict(updated_row) if updated_row else None


def get_running_job_for_source(
    document_id: int,
    source_type: str = SOURCE_INDUSTRY,
    *,
    owner_user_id: Optional[str] = None,
    exclude_job_ids: Sequence[str] = (),
) -> Optional[Dict[str, Any]]:
    """Checks persistent SQLite jobs for an active extraction matching `(source_type, document_id)`."""
    reconcile_expired_active_jobs(exclude_job_ids=exclude_job_ids)
    norm_source = normalize_source_type(source_type)
    source_key = make_source_key(document_id, norm_source)

    clauses = ["source_key = ?", "status IN ('in_progress', 'running')"]
    params: List[Any] = [source_key]

    if norm_source == SOURCE_ACADEMIC:
        clean_owner = owner_user_id.strip() if isinstance(owner_user_id, str) else ""
        if not clean_owner:
            raise ValueError("owner_user_id is required when checking running academic extraction jobs.")
        clauses.append("owner_user_id = ?")
        params.append(clean_owner)
    elif owner_user_id is not None:
        if not isinstance(owner_user_id, str) or not owner_user_id.strip():
            return None
        clauses.append("owner_user_id = ?")
        params.append(owner_user_id.strip())

    sql = f"SELECT * FROM extraction_jobs WHERE {' AND '.join(clauses)} ORDER BY created_at DESC LIMIT 1"
    with _get_connection() as conn:
        row = conn.execute(sql, tuple(params)).fetchone()
        if not row:
            return None
        return _row_to_job_dict(row)


# -----------------------------------------------------------------------------
# Review Session Persistence
# -----------------------------------------------------------------------------

def save_review_session(
    session_id: str,
    document_id: int,
    session_data: Dict[str, Any],
    admin_email: Optional[str] = None,
    job_id: Optional[str] = None,
    status: str = "in_review",
    source_type: str = SOURCE_INDUSTRY,
) -> None:
    """Inserts or updates a complete persistent review session isolated by `source_key`."""
    now = time.time()
    norm_source = normalize_source_type(source_type)
    source_key = make_source_key(document_id, norm_source)
    session_json = json.dumps(session_data)

    with _get_connection() as conn:
        conn.execute(
            """
            INSERT INTO review_sessions (
                session_id, document_id, source_type, source_key,
                job_id, admin_email, status, session_data, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(source_key) DO UPDATE SET
                session_id = excluded.session_id,
                job_id = COALESCE(excluded.job_id, review_sessions.job_id),
                admin_email = COALESCE(excluded.admin_email, review_sessions.admin_email),
                status = excluded.status,
                session_data = excluded.session_data,
                updated_at = excluded.updated_at
            """,
            (
                session_id,
                document_id,
                norm_source,
                source_key,
                job_id,
                admin_email,
                status,
                session_json,
                now,
                now,
            ),
        )


def get_review_session_by_document(
    document_id: int,
    source_type: str = SOURCE_INDUSTRY,
) -> Optional[Dict[str, Any]]:
    """Retrieves a review session scoped by `(source_type, document_id)`."""
    source_key = make_source_key(document_id, source_type)
    with _get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM review_sessions WHERE source_key = ?",
            (source_key,),
        ).fetchone()
        if not row:
            return None
        data = json.loads(row["session_data"])
        data["session_id"] = row["session_id"]
        data["document_id"] = row["document_id"]
        data["source_type"] = row["source_type"] or SOURCE_INDUSTRY
        data["source_key"] = row["source_key"]
        data["status"] = row["status"]
        data["admin_email"] = row["admin_email"]
        data["created_at"] = row["created_at"]
        data["updated_at"] = row["updated_at"]
        return data


def get_review_session_by_id(session_id: str) -> Optional[Dict[str, Any]]:
    """Retrieves a review session by session UUID."""
    with _get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM review_sessions WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if not row:
            return None
        data = json.loads(row["session_data"])
        data["session_id"] = row["session_id"]
        data["document_id"] = row["document_id"]
        data["status"] = row["status"]
        data["admin_email"] = row["admin_email"]
        data["created_at"] = row["created_at"]
        data["updated_at"] = row["updated_at"]
        return data


def update_review_session_data(
    session_id: str,
    session_data: Dict[str, Any],
    status: Optional[str] = None,
) -> None:
    """Updates the internal session data and optionally its status."""
    now = time.time()
    session_json = json.dumps(session_data)

    with _get_connection() as conn:
        if status:
            conn.execute(
                """
                UPDATE review_sessions
                SET session_data = ?, status = ?, updated_at = ?
                WHERE session_id = ?
                """,
                (session_json, status, now, session_id),
            )
        else:
            conn.execute(
                """
                UPDATE review_sessions
                SET session_data = ?, updated_at = ?
                WHERE session_id = ?
                """,
                (session_json, now, session_id),
            )
