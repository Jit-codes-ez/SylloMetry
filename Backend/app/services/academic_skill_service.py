import hashlib
import logging
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from fastapi import HTTPException, status

from app.core.supabase import get_supabase_admin_client
from app.schemas.academic_documents import (
    AcademicApproveResponse,
    AcademicCanonicalMatchPreview,
    AcademicEvidenceItem,
    AcademicEvidenceListResponse,
    AcademicReviewItemDeleteResponse,
    AcademicReviewResponse,
    AcademicReviewSkillItem,
)
from app.services.academic_document_service import AcademicDocumentService
from app.services.review_session_store import (
    ACTIVE_JOB_STATUSES,
    APPROVAL_APPROVED,
    APPROVAL_APPROVING,
    APPROVAL_FAILED,
    APPROVAL_PENDING_REVIEW,
    APPROVAL_REVIEW_IN_PROGRESS,
    REVIEWABLE_JOB_STATUSES,
    SOURCE_ACADEMIC,
    get_latest_job_for_document,
)
from app.services.skill_extraction_service import (
    ALLOWED_SKILL_TYPES,
    get_academic_document_lock,
    get_job_record,
    remove_academic_staged_item_synced,
    update_academic_approval_state_synced,
)
from app.services.skill_saving_service import (
    CanonicalSkillIndex,
    _load_canonical_skills,
    match_canonical_skill,
)

logger = logging.getLogger("app.services.academic_skill_service")

# Exact 13 live columns on public.academic_skill_evidence (created_at is not present in live DB)
_ACADEMIC_EVIDENCE_COLUMNS = (
    "evidence_id, academic_document_id, user_id, skill_id, skill_name, skill_type, "
    "skill_category, section_name, evidence_text, raw_phrase, depth_cue, "
    "page_number, extraction_method"
)

VERIFIED_ACADEMIC_QUOTE_STATUSES = ("exact_page_match",)
_SAFE_APPROVAL_ERROR_MSG = "Unable to save approved skills right now. Please try again."
_SAFE_EVIDENCE_READ_ERROR_MSG = "Failed to load saved academic evidence."


def _clean_optional_str(val: Any, max_len: int) -> Optional[str]:
    """Normalizes empty/whitespace-only strings to None (SQL NULL) and caps length."""
    if val is None or not isinstance(val, str):
        return None
    cleaned = val.strip()
    if not cleaned:
        return None
    return cleaned[:max_len]


def _normalize_evidence_hash_text(text: str) -> str:
    """Matches PostgreSQL `regexp_replace(lower(btrim(evidence_text)), '\\s+', ' ', 'g')`."""
    return re.sub(r"\s+", " ", (text or "").strip().lower())


def _make_academic_dedup_key(
    academic_document_id: int,
    skill_name: str,
    page_number: int,
    section_name: Optional[str],
    evidence_text: str,
) -> Tuple[int, str, int, str, str]:
    """
    Computes the exact deterministic tuple matching `uq_ase_document_evidence_dedup`:
    (academic_document_id, lower(btrim(skill_name)), page_number,
     COALESCE(lower(btrim(section_name)), ''), md5(normalized evidence_text)).
    """
    norm_skill = (skill_name or "").strip().lower()
    norm_section = (section_name or "").strip().lower()
    ev_norm = _normalize_evidence_hash_text(evidence_text)
    ev_md5 = hashlib.md5(ev_norm.encode("utf-8")).hexdigest()
    return (int(academic_document_id), norm_skill, int(page_number), norm_section, ev_md5)


def _is_positive_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val >= 1


def _extract_pg_error_info(exc: Exception) -> Tuple[str, str]:
    """Extracts Postgres SQLSTATE code and normalized error text from PostgREST/runtime errors."""
    code = str(getattr(exc, "code", "") or "").strip().lower()
    parts = [
        str(exc),
        str(getattr(exc, "message", "") or ""),
        str(getattr(exc, "details", "") or ""),
        str(getattr(exc, "hint", "") or ""),
    ]
    combined = " ".join(p for p in parts if p).lower()
    return code, combined


def _is_duplicate_evidence_error(exc: Exception) -> bool:
    code, msg = _extract_pg_error_info(exc)
    return (
        code == "23505"
        or "23505" in msg
        or "duplicate key" in msg
        or "uq_ase_document_evidence_dedup" in msg
        or "already exists" in msg
    )


def _is_deleted_canonical_skill_fk_error(exc: Exception) -> bool:
    """
    Returns True only when a 23503 foreign-key violation specifically targets the
    canonical `skill_id -> public.skills(skill_id)` reference, never unrelated FKs.
    """
    code, combined = _extract_pg_error_info(exc)
    is_fk = code == "23503" or "23503" in combined or "foreign key" in combined
    if not is_fk:
        return False

    if re.search(
        r'(?:key\s*\(\s*(?:academic_document_id|user_id)\s*\)|'
        r'table\s+["\']?(?:public\.)?(?:academic_documents|auth\.users|users)["\']?|'
        r'constraint\s+["\']?[^"\']*(?:academic_document_id|user_id|fk_ase_document|fk_ase_user)[^"\']*["\']?)',
        combined,
    ):
        return False

    return bool(
        re.search(
            r'(?:key\s*\(\s*skill_id\s*\)|'
            r'table\s+["\']?(?:public\.)?skills["\']?|'
            r'constraint\s+["\']?(?:fk_ase_(?:canonical_)?skill|academic_skill_evidence_skill_id_f(?:key|k))["\']?)',
            combined,
        )
    )


def evaluate_academic_item(item: Dict[str, Any]) -> Tuple[bool, List[str], Optional[int]]:
    """
    Validates whether a temporary extracted academic item satisfies live
    `public.academic_skill_evidence` constraints and strict Stage 2B.1 eligibility:
    only `quote_validation_status == 'exact_page_match'` with a valid 1-based
    `verified_page_number` (no fallback to unverified `page_number`) is eligible.
    Returns `(is_eligible, warnings, verified_page_number)`.
    """
    warnings: List[str] = []
    existing_warnings = item.get("validation_warnings")
    if isinstance(existing_warnings, list):
        for w in existing_warnings:
            if isinstance(w, str) and w.strip() and w.strip() not in warnings:
                warnings.append(w.strip())

    raw_quote_status = item.get("quote_validation_status")
    quote_status = raw_quote_status.strip() if isinstance(raw_quote_status, str) else ""
    evidence_quote = (item.get("evidence_quote") or "").strip()
    skill_name = (item.get("skill_name") or "").strip()
    skill_type = (item.get("skill_type") or "").strip().lower()
    extraction_method = (item.get("extraction_method") or "").strip()

    raw_verified = item.get("verified_page_number")
    verified_page: Optional[int] = raw_verified if _is_positive_int(raw_verified) else None

    is_eligible = True

    if quote_status != "exact_page_match":
        is_eligible = False
        if quote_status == "page_mismatch":
            warnings.append(
                "Evidence quote matched a different page than reported and is excluded from approval."
            )
        elif quote_status in ("quote_not_found", "invalid_quote"):
            warnings.append(
                "Evidence quote could not be verified verbatim in the syllabus PDF and will not be saved."
            )
        elif not quote_status and raw_quote_status is None:
            warnings.append("Missing quote validation status; item is excluded from approval.")
        elif not quote_status:
            warnings.append("Missing or invalid quote validation status; item is excluded from approval.")
        else:
            warnings.append(
                f"Unsupported quote validation status '{quote_status}'; item is excluded from approval."
            )

    if not evidence_quote:
        is_eligible = False
        warnings.append("Missing supporting evidence quote.")

    if verified_page is None:
        is_eligible = False
        warnings.append("Missing valid 1-based verified page number.")

    if not skill_name or len(skill_name) > 255:
        is_eligible = False
        warnings.append("Invalid skill name.")

    if skill_type not in ALLOWED_SKILL_TYPES:
        is_eligible = False
        warnings.append(f"Unsupported skill type '{skill_type or 'unknown'}'.")

    if not extraction_method or len(extraction_method) > 100:
        is_eligible = False
        warnings.append("Missing extraction method metadata.")

    return is_eligible, warnings, verified_page


def _resolve_canonical_preview(
    item: Dict[str, Any],
    index: Optional[CanonicalSkillIndex],
) -> Optional[AcademicCanonicalMatchPreview]:
    """Computes read-only canonical match preview using existing CanonicalSkillIndex."""
    if index is None:
        return None
    skill_name = (item.get("skill_name") or "").strip()
    aliases = item.get("aliases") if isinstance(item.get("aliases"), list) else []
    res = match_canonical_skill(skill_name, aliases, index)
    if res.match_status in ("exact", "variant", "alias") and res.matched_skill_id is not None:
        return AcademicCanonicalMatchPreview(
            match_status=res.match_status,
            matched_skill_id=int(res.matched_skill_id),
            matched_skill_name=res.matched_skill_name,
            matched_via=res.matched_via,
            candidate_count=len(res.match_candidates),
        )
    return AcademicCanonicalMatchPreview(
        match_status=res.match_status,
        matched_skill_id=None,
        matched_skill_name=None,
        matched_via=res.matched_via,
        candidate_count=len(res.match_candidates),
    )


class AcademicSkillService:
    """
    Stage 2B.1 user-facing service for reviewing temporary extracted academic skills,
    removing unwanted items, approving & persisting verified evidence into
    `public.academic_skill_evidence`, and querying approved evidence.
    Never modifies canonical `public.skills`.
    """

    def __init__(self, admin_client: Optional[Any] = None):
        self._explicit_client = admin_client
        self.academic_doc_service = AcademicDocumentService()

    def _get_admin_client(self) -> Any:
        client = self._explicit_client or get_supabase_admin_client()
        if not client:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Database service is unavailable.",
            )
        return client

    def _load_existing_evidence_rows(
        self,
        admin_client: Any,
        document_id: int,
        user_id: str,
        *,
        columns: str = "evidence_id, skill_id, skill_name, page_number, section_name, evidence_text",
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> Tuple[List[Dict[str, Any]], int]:
        """Reads permanent evidence strictly scoped by `(academic_document_id, user_id)`."""
        safe_offset = max(0, offset)
        if limit is not None:
            res = (
                admin_client.table("academic_skill_evidence")
                .select(columns, count="exact")
                .eq("academic_document_id", document_id)
                .eq("user_id", user_id)
                .order("page_number", desc=False)
                .order("evidence_id", desc=False)
                .range(safe_offset, safe_offset + limit - 1)
                .execute()
            )
            rows = list(res.data or [])
            total = res.count if isinstance(getattr(res, "count", None), int) else len(rows)
            return rows, total

        batch_size = 1000
        rows: List[Dict[str, Any]] = []
        total: Optional[int] = None
        curr = safe_offset
        while True:
            res = (
                admin_client.table("academic_skill_evidence")
                .select(columns, count="exact")
                .eq("academic_document_id", document_id)
                .eq("user_id", user_id)
                .order("page_number", desc=False)
                .order("evidence_id", desc=False)
                .range(curr, curr + batch_size - 1)
                .execute()
            )
            if total is None and isinstance(getattr(res, "count", None), int):
                total = res.count
            batch = list(res.data or [])
            rows.extend(batch)
            if len(batch) < batch_size:
                break
            curr += len(batch)
        if total is None:
            total = len(rows) if safe_offset == 0 else safe_offset + len(rows)
        return rows, total

    @staticmethod
    def get_approved_evidence_counts_for_user(
        admin_client: Any,
        document_ids: Sequence[int],
        user_id: str,
    ) -> Dict[int, int]:
        """Returns exact saved `academic_skill_evidence` row counts keyed by document_id for one owner."""
        clean_ids = sorted({int(d) for d in document_ids if _is_positive_int(d)})
        if not clean_ids or not admin_client:
            return {}

        counts: Dict[int, int] = {}
        batch_size = 1000
        offset = 0
        while True:
            query = (
                admin_client.table("academic_skill_evidence")
                .select("academic_document_id")
                .eq("user_id", user_id)
            )
            if len(clean_ids) == 1:
                query = query.eq("academic_document_id", clean_ids[0])
            elif hasattr(query, "in_"):
                query = query.in_("academic_document_id", clean_ids)

            if hasattr(query, "order"):
                query = query.order("evidence_id", desc=False)
            if hasattr(query, "range"):
                query = query.range(offset, offset + batch_size - 1)

            res = query.execute()
            batch = list(res.data or [])
            for row in batch:
                doc_id = row.get("academic_document_id")
                if isinstance(doc_id, int) and doc_id in clean_ids:
                    counts[doc_id] = counts.get(doc_id, 0) + 1
            if not hasattr(query, "range") or len(batch) < batch_size:
                break
            offset += len(batch)
        return counts

    def _require_owned_doc_and_latest_job(
        self,
        document_id: int,
        user_id: str,
    ) -> Tuple[Any, Dict[str, Any]]:
        """Verifies ownership in `academic_documents` and loads the user's latest staged academic job."""
        owner_id = self.academic_doc_service._validate_user_uuid(user_id)
        doc_resp = self.academic_doc_service.get_academic_document(document_id=document_id, user_id=owner_id)
        doc_item = doc_resp.document

        latest = get_latest_job_for_document(
            document_id=doc_item.document_id,
            source_type=SOURCE_ACADEMIC,
            owner_user_id=owner_id,
        )
        if not latest:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="No syllabus analysis results found for this document.",
            )

        live_job = get_job_record(
            latest["job_id"],
            source_type=SOURCE_ACADEMIC,
            owner_user_id=owner_id,
        ) or latest
        return doc_item, live_job

    def get_review_data(
        self,
        document_id: int,
        user_id: str,
    ) -> AcademicReviewResponse:
        """Returns staged temporary skills enriched with read-only canonical matches and eligibility flags."""
        owner_id = self.academic_doc_service._validate_user_uuid(user_id)
        doc_item, job = self._require_owned_doc_and_latest_job(document_id, owner_id)

        job_status = job.get("status") or ""
        if job_status in ACTIVE_JOB_STATUSES:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Syllabus analysis is still in progress. Please wait until extraction completes.",
            )
        if job_status not in REVIEWABLE_JOB_STATUSES:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Syllabus analysis did not complete successfully and cannot be reviewed.",
            )

        summary_data = job.get("summary_data") or {}
        approval_status = summary_data.get("approval_status") or job.get("approval_status") or APPROVAL_PENDING_REVIEW
        raw_items = list(job.get("extracted_skills") or job.get("extraction_data") or [])

        # Read-only canonical index lookup
        admin_client = self._get_admin_client()
        canonical_index: Optional[CanonicalSkillIndex] = None
        try:
            canonical_rows = _load_canonical_skills(admin_client)
            canonical_index = CanonicalSkillIndex(canonical_rows)
        except Exception as exc:
            logger.warning("Failed to load canonical index for academic review preview: %s", str(exc))

        review_items: List[AcademicReviewSkillItem] = []
        eligible_count = 0
        excluded_count = 0

        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            is_eligible, warnings, verified_page = evaluate_academic_item(raw)
            if is_eligible:
                eligible_count += 1
            else:
                excluded_count += 1

            effective_page = verified_page if verified_page is not None else (
                int(raw["page_number"]) if _is_positive_int(raw.get("page_number")) else 0
            )
            canonical_preview = _resolve_canonical_preview(raw, canonical_index)

            review_items.append(
                AcademicReviewSkillItem(
                    temp_id=str(raw.get("temp_id") or ""),
                    skill_name=(raw.get("skill_name") or "").strip(),
                    skill_type=(raw.get("skill_type") or "").strip().lower(),
                    skill_category=_clean_optional_str(raw.get("skill_category"), 150),
                    description=_clean_optional_str(raw.get("description"), 500),
                    section_name=_clean_optional_str(raw.get("section_name"), 255),
                    evidence_quote=(raw.get("evidence_quote") or "").strip(),
                    raw_phrase=_clean_optional_str(raw.get("raw_phrase"), 255),
                    depth_cue=_clean_optional_str(raw.get("depth_cue"), 50),
                    page_number=effective_page,
                    verified_page_number=verified_page,
                    quote_validation_status=(raw.get("quote_validation_status") or "").strip(),
                    confidence_score=float(raw.get("confidence_score") or raw.get("confidence") or 0.0),
                    extraction_method=(raw.get("extraction_method") or "").strip(),
                    is_eligible=is_eligible,
                    validation_warnings=warnings,
                    canonical_match=canonical_preview,
                )
            )

        can_approve = (
            eligible_count > 0
            and approval_status in (APPROVAL_PENDING_REVIEW, APPROVAL_REVIEW_IN_PROGRESS, APPROVAL_FAILED)
        )

        return AcademicReviewResponse(
            success=True,
            job_id=job["job_id"],
            document_id=doc_item.document_id,
            document_name=doc_item.document_name,
            extraction_status=job_status,
            approval_status=approval_status,
            items_count=len(review_items),
            eligible_items_count=eligible_count,
            excluded_invalid_items_count=excluded_count,
            can_approve=can_approve,
            approval_error=summary_data.get("approval_error"),
            approved_at=summary_data.get("approved_at"),
            items=review_items,
        )

    def remove_review_item(
        self,
        document_id: int,
        user_id: str,
        temp_id: str,
    ) -> AcademicReviewItemDeleteResponse:
        """Removes a single temporary extracted skill item from the owner's staged SQLite job."""
        owner_id = self.academic_doc_service._validate_user_uuid(user_id)
        doc_resp = self.academic_doc_service.get_academic_document(document_id=document_id, user_id=owner_id)
        doc_id = doc_resp.document.document_id

        doc_lock = get_academic_document_lock(doc_id)
        with doc_lock:
            latest = get_latest_job_for_document(
                document_id=doc_id,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=owner_id,
            )
            if not latest:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="No syllabus analysis results found for this document.",
                )

            updated_job, reason = remove_academic_staged_item_synced(
                job_id=latest["job_id"],
                document_id=doc_id,
                owner_user_id=owner_id,
                temp_id=temp_id,
            )

        if reason == "job_not_found":
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="No syllabus analysis results found for this document.",
            )
        if reason == "job_not_reviewable":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Syllabus analysis must finish before review items can be modified.",
            )
        if reason == "already_approved_or_approving":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Skills cannot be modified while approval is in progress or after approval is completed.",
            )
        if reason == "item_not_found" or not updated_job:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Extracted skill item was not found.",
            )

        remaining = list(updated_job.get("extracted_skills") or updated_job.get("extraction_data") or [])
        eligible_cnt = sum(1 for it in remaining if isinstance(it, dict) and evaluate_academic_item(it)[0])
        excluded_cnt = len(remaining) - eligible_cnt
        summary_data = updated_job.get("summary_data") or {}

        return AcademicReviewItemDeleteResponse(
            success=True,
            message="Extracted skill removed from review list.",
            job_id=updated_job["job_id"],
            document_id=doc_id,
            removed_temp_id=temp_id.strip(),
            items_count=len(remaining),
            eligible_items_count=eligible_cnt,
            excluded_invalid_items_count=excluded_cnt,
            approval_status=summary_data.get("approval_status") or APPROVAL_REVIEW_IN_PROGRESS,
        )

    def approve_review_items(
        self,
        document_id: int,
        user_id: str,
    ) -> AcademicApproveResponse:
        """
        Atomically claims approval state, runs read-only canonical matching, deduplicates
        against existing permanent evidence and within the batch, inserts eligible rows
        into `public.academic_skill_evidence`, and records final approval state cleanly.
        """
        owner_id = self.academic_doc_service._validate_user_uuid(user_id)
        doc_resp = self.academic_doc_service.get_academic_document(document_id=document_id, user_id=owner_id)
        doc_id = doc_resp.document.document_id
        admin_client = self._get_admin_client()

        # Phase 1: Claim 'approving' state atomically under Lock Order: doc_lock -> _jobs_lock
        doc_lock = get_academic_document_lock(doc_id)
        with doc_lock:
            latest = get_latest_job_for_document(
                document_id=doc_id,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=owner_id,
            )
            if not latest:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="No syllabus analysis results found for this document.",
                )

            job_id = latest["job_id"]
            live_job = get_job_record(
                job_id,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=owner_id,
            ) or latest

            extraction_status = live_job.get("status") or ""
            if extraction_status in ACTIVE_JOB_STATUSES:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Syllabus analysis is still in progress and cannot be approved yet.",
                )
            if extraction_status not in REVIEWABLE_JOB_STATUSES:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Syllabus analysis did not complete successfully and cannot be approved.",
                )

            summary_data = live_job.get("summary_data") or {}
            prior_approval_status = (
                summary_data.get("approval_status")
                or live_job.get("approval_status")
                or APPROVAL_PENDING_REVIEW
            )
            if prior_approval_status == APPROVAL_APPROVED:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Academic skills for this document have already been approved.",
                )
            if prior_approval_status == APPROVAL_APPROVING:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Approval is already in progress for this document.",
                )

            claimed_job, outcome = update_academic_approval_state_synced(
                job_id=job_id,
                document_id=doc_id,
                owner_user_id=owner_id,
                summary_patch={
                    "approval_status": APPROVAL_APPROVING,
                    "approval_error": None,
                },
                allowed_current_approval_statuses=(
                    APPROVAL_PENDING_REVIEW,
                    APPROVAL_REVIEW_IN_PROGRESS,
                    APPROVAL_FAILED,
                ),
            )
            if outcome == "job_not_found":
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="No syllabus analysis results found for this document.",
                )
            if outcome == "job_not_reviewable":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Syllabus analysis did not complete successfully and cannot be approved.",
                )
            if outcome.startswith("conflict:") or not claimed_job:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Approval cannot proceed because another approval state change already occurred.",
                )

            snapshot_items = list(claimed_job.get("extracted_skills") or claimed_job.get("extraction_data") or [])

        def _restore_non_failed_approval_state(target_status: str) -> None:
            with doc_lock:
                update_academic_approval_state_synced(
                    job_id=job_id,
                    document_id=doc_id,
                    owner_user_id=owner_id,
                    summary_patch={
                        "approval_status": target_status,
                        "approval_error": None,
                    },
                    allowed_current_approval_statuses=(APPROVAL_APPROVING,),
                )

        def _mark_approval_failed() -> None:
            with doc_lock:
                update_academic_approval_state_synced(
                    job_id=job_id,
                    document_id=doc_id,
                    owner_user_id=owner_id,
                    summary_patch={
                        "approval_status": APPROVAL_FAILED,
                        "approval_error": _SAFE_APPROVAL_ERROR_MSG,
                    },
                    allowed_current_approval_statuses=(APPROVAL_APPROVING,),
                )

        # Phase 2: External DB reconciliation, read-only canonical matching & per-row inserts (NO locks held)
        try:
            existing_rows, _existing_total = self._load_existing_evidence_rows(
                admin_client,
                doc_id,
                owner_id,
            )

            # Block approval if document already holds permanent approved evidence (unless retrying APPROVAL_FAILED)
            if existing_rows and prior_approval_status != APPROVAL_FAILED:
                _restore_non_failed_approval_state(prior_approval_status)
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Academic skills have already been approved for this document.",
                )

            eligible_entries: List[Tuple[Dict[str, Any], int]] = []
            excluded_invalid_items = 0
            for raw in snapshot_items:
                if not isinstance(raw, dict):
                    excluded_invalid_items += 1
                    continue
                is_ok, _warnings, verified_page = evaluate_academic_item(raw)
                if not is_ok or verified_page is None:
                    excluded_invalid_items += 1
                    continue
                eligible_entries.append((raw, verified_page))

            if not eligible_entries:
                _restore_non_failed_approval_state(prior_approval_status)
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="No valid, quote-verified skills remain to approve.",
                )

            # Read-only load of shared canonical skills table (no mutations)
            canonical_rows = _load_canonical_skills(admin_client)
            canonical_index = CanonicalSkillIndex(canonical_rows)

            seen_keys: Set[Tuple[int, str, int, str, str]] = set()
            for row in existing_rows:
                r_page = row.get("page_number")
                r_skill = (row.get("skill_name") or "").strip()
                r_ev = (row.get("evidence_text") or "").strip()
                if _is_positive_int(r_page) and r_skill and r_ev:
                    seen_keys.add(
                        _make_academic_dedup_key(
                            doc_id,
                            r_skill,
                            r_page,
                            row.get("section_name"),
                            r_ev,
                        )
                    )

            to_insert: List[Tuple[Dict[str, Any], bool, Tuple[int, str, int, str, str]]] = []
            duplicates_skipped = 0

            for raw, verified_page in eligible_entries:
                raw_skill_name = (raw.get("skill_name") or "").strip()[:255]
                aliases = raw.get("aliases") if isinstance(raw.get("aliases"), list) else []
                match_res = match_canonical_skill(raw_skill_name, aliases, canonical_index)

                is_linked = False
                resolved_skill_id: Optional[int] = None
                final_skill_name = raw_skill_name

                if (
                    match_res.match_status in ("exact", "variant", "alias")
                    and match_res.matched_skill_id is not None
                    and match_res.matched_skill_id in canonical_index.skills_by_id
                ):
                    resolved_skill_id = int(match_res.matched_skill_id)
                    canonical_name = (match_res.matched_skill_name or raw_skill_name).strip()[:255]
                    if canonical_name:
                        final_skill_name = canonical_name
                    is_linked = True

                section_name = _clean_optional_str(raw.get("section_name"), 255)
                evidence_text = (raw.get("evidence_quote") or "").strip()
                skill_category = _clean_optional_str(raw.get("skill_category"), 150)
                raw_phrase = _clean_optional_str(raw.get("raw_phrase"), 255)
                depth_cue = _clean_optional_str(raw.get("depth_cue"), 50)
                skill_type = (raw.get("skill_type") or "").strip().lower()
                extraction_method = (raw.get("extraction_method") or "").strip()[:100]

                dedup_key = _make_academic_dedup_key(
                    doc_id,
                    final_skill_name,
                    verified_page,
                    section_name,
                    evidence_text,
                )
                if dedup_key in seen_keys:
                    duplicates_skipped += 1
                    continue
                seen_keys.add(dedup_key)

                # Strict 12 writable columns matching live 13-col public.academic_skill_evidence (no created_at)
                payload = {
                    "academic_document_id": doc_id,
                    "user_id": owner_id,
                    "skill_id": resolved_skill_id,
                    "skill_name": final_skill_name,
                    "skill_type": skill_type,
                    "skill_category": skill_category,
                    "section_name": section_name,
                    "evidence_text": evidence_text,
                    "raw_phrase": raw_phrase,
                    "depth_cue": depth_cue,
                    "page_number": verified_page,
                    "extraction_method": extraction_method,
                }
                to_insert.append((payload, is_linked, dedup_key))

            evidence_inserted = 0
            canonical_linked_count = 0
            unlinked_count = 0

            for payload, is_linked, _key in to_insert:
                try:
                    admin_client.table("academic_skill_evidence").insert(payload).execute()
                    evidence_inserted += 1
                    if is_linked:
                        canonical_linked_count += 1
                    else:
                        unlinked_count += 1
                except Exception as ins_err:
                    if _is_duplicate_evidence_error(ins_err):
                        duplicates_skipped += 1
                        continue
                    if payload.get("skill_id") is not None and _is_deleted_canonical_skill_fk_error(ins_err):
                        logger.warning(
                            "Canonical skill_id=%s no longer exists during academic approval (doc=%d); "
                            "retrying evidence insert with skill_id=NULL.",
                            payload["skill_id"],
                            doc_id,
                        )
                        fallback_payload = dict(payload)
                        fallback_payload["skill_id"] = None
                        try:
                            admin_client.table("academic_skill_evidence").insert(fallback_payload).execute()
                            evidence_inserted += 1
                            unlinked_count += 1
                            continue
                        except Exception as retry_err:
                            if _is_duplicate_evidence_error(retry_err):
                                duplicates_skipped += 1
                                continue
                            raise retry_err
                    raise

            total_saved_evidence = len(existing_rows) + evidence_inserted

        except HTTPException:
            raise
        except Exception as db_exc:
            logger.exception(
                "Academic skill approval failed for document %d (user %s, job %s): %s",
                doc_id,
                owner_id,
                job_id,
                str(db_exc),
            )
            try:
                _mark_approval_failed()
            except Exception:
                logger.exception("Failed to record approval_failed state for job %s.", job_id)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=_SAFE_APPROVAL_ERROR_MSG,
            ) from db_exc

        # Phase 3: Commit final 'approved' metadata atomically under doc_lock -> _jobs_lock
        approved_at = datetime.now(timezone.utc).isoformat()
        with doc_lock:
            try:
                _final_job, commit_outcome = update_academic_approval_state_synced(
                    job_id=job_id,
                    document_id=doc_id,
                    owner_user_id=owner_id,
                    summary_patch={
                        "approval_status": APPROVAL_APPROVED,
                        "approved_at": approved_at,
                        "evidence_inserted": evidence_inserted,
                        "duplicates_skipped": duplicates_skipped,
                        "excluded_invalid_items": excluded_invalid_items,
                        "canonical_linked_count": canonical_linked_count,
                        "unlinked_count": unlinked_count,
                        "total_saved_evidence": total_saved_evidence,
                        "approval_error": None,
                    },
                    allowed_current_approval_statuses=(APPROVAL_APPROVING,),
                    current_step="Approved",
                )
            except Exception as sql_exc:
                logger.exception("Failed to persist final approved metadata for job %s: %s", job_id, str(sql_exc))
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=_SAFE_APPROVAL_ERROR_MSG,
                ) from sql_exc

            if commit_outcome != "updated":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Approval state changed unexpectedly before completion.",
                )

        logger.info(
            "AUDIT: User id=%s approved academic document %d (job=%s): inserted=%d skipped=%d excluded=%d linked=%d unlinked=%d",
            owner_id,
            doc_id,
            job_id,
            evidence_inserted,
            duplicates_skipped,
            excluded_invalid_items,
            canonical_linked_count,
            unlinked_count,
        )

        return AcademicApproveResponse(
            success=True,
            message="Academic skills approved and saved successfully.",
            job_id=job_id,
            document_id=doc_id,
            extraction_status=extraction_status,
            approval_status=APPROVAL_APPROVED,
            approved_at=approved_at,
            evidence_inserted=evidence_inserted,
            duplicates_skipped=duplicates_skipped,
            excluded_invalid_items=excluded_invalid_items,
            canonical_linked_count=canonical_linked_count,
            unlinked_count=unlinked_count,
            total_saved_evidence=total_saved_evidence,
        )

    def get_document_evidence(
        self,
        document_id: int,
        user_id: str,
        *,
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> AcademicEvidenceListResponse:
        """Retrieves permanently saved academic skill evidence strictly for the document owner."""
        owner_id = self.academic_doc_service._validate_user_uuid(user_id)
        doc_resp = self.academic_doc_service.get_academic_document(document_id=document_id, user_id=owner_id)
        doc_item = doc_resp.document
        admin_client = self._get_admin_client()

        try:
            rows, total = self._load_existing_evidence_rows(
                admin_client,
                doc_item.document_id,
                owner_id,
                columns=_ACADEMIC_EVIDENCE_COLUMNS,
                limit=limit,
                offset=offset,
            )
        except Exception as exc:
            logger.exception(
                "Error fetching permanent academic evidence for doc %d (user %s): %s",
                doc_item.document_id,
                owner_id,
                str(exc),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=_SAFE_EVIDENCE_READ_ERROR_MSG,
            ) from exc

        items = [AcademicEvidenceItem(**row) for row in rows]
        return AcademicEvidenceListResponse(
            success=True,
            document_id=doc_item.document_id,
            document_name=doc_item.document_name,
            evidence=items,
            total_count=total,
            limit=limit,
            offset=max(0, offset),
        )
