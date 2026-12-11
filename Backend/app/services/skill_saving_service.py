import copy
import logging
import re
import threading
from typing import Any, Dict, List, Optional, Set, Tuple
from fastapi import HTTPException, status

from app.core.supabase import get_supabase_admin_client
from app.schemas.admin import SafeAdmin
from app.schemas.job_descriptions import (
    CanonicalSkillCandidate,
    CanonicalSkillMatchResult,
    JobDescriptionSkillDecisionItem,
    SaveJobDescriptionSkillsRequest,
    SaveJobDescriptionSkillsResponse,
)
from app.schemas.skill_extraction import (
    ReviewSkillItem,
    SaveSkillsResponse,
)
from app.services.review_session_store import (
    SOURCE_JOB_DESCRIPTION,
    get_extraction_job,
    get_latest_job_for_document,
)
from app.services.skill_extraction_service import (
    ALLOWED_SKILL_TYPES,
    clean_skill_aliases,
)

logger = logging.getLogger("app.services.skill_saving")

DEFAULT_EXTRACTION_METHOD = "llm/gemini-3.5-flash-lite/v2"
COMPLETED_JOB_STATUSES = ("completed", "completed_with_warnings", "done")
VERIFIED_QUOTE_STATUSES = ("exact_page_match", "page_mismatch")

# Process-local per-JD save locks to serialize overlapping requests for the same JD
# within a single backend worker process. Cross-process locking in multi-worker deployments
# would require a DB advisory lock or dedicated DB constraint outside Phase 2A scope.
_jd_save_locks_guard = threading.Lock()
_jd_save_locks: Dict[int, threading.Lock] = {}


def _get_jd_save_lock(job_description_id: int) -> threading.Lock:
    with _jd_save_locks_guard:
        lock = _jd_save_locks.get(job_description_id)
        if lock is None:
            lock = threading.Lock()
            _jd_save_locks[job_description_id] = lock
        return lock


def normalize_skill_name(name: str) -> str:
    """Normalizes skill name for safe, case-insensitive comparison."""
    if not name:
        return ""
    return " ".join(name.strip().split()).lower()


def normalize_skill_variant(name: str) -> str:
    """
    Conservative formatting-variant normalizer for Tier 2 canonical matching.
    Unifies benign spacing around hyphens/underscores/slashes, letter-adjacent dots,
    and '.js'/'-js'/' js' JS-framework suffix spacing (e.g. 'Node.js' vs 'NodeJS' vs 'Node js',
    'Denial-of-Service' vs 'Denial of Service', 'CI/CD' vs 'CI / CD')
    without stripping '+', '#', version digits, or distinct technology tokens.
    """
    if not name:
        return ""
    text = " ".join(name.strip().split()).lower()
    text = re.sub(r"(?<=[a-z0-9])\.(?=[a-z])", "", text)
    text = re.sub(r"[-_/]+", " ", text)
    text = re.sub(r"(?<=[a-z0-9])\s+(?=js\b)", "", text)
    text = " ".join(text.split())
    return text


def _normalize_evidence_text(text: str) -> str:
    """Normalizes evidence text whitespace for within-JD duplicate detection."""
    if not text:
        return ""
    return " ".join(text.strip().split()).lower()


def _load_canonical_skills(admin_client: Any) -> List[Dict[str, Any]]:
    """
    Loads all rows from public.skills with range pagination to avoid PostgREST's
    default 1,000-row response cap while staying compatible with minimal mock clients.
    """
    all_rows: List[Dict[str, Any]] = []
    seen_ids: Set[int] = set()
    page_size = 1000
    offset = 0

    while True:
        query = admin_client.table("skills").select(
            "skill_id, skill_name, skill_category, skill_type, description, aliases"
        )
        if hasattr(query, "order"):
            query = query.order("skill_id")
        if hasattr(query, "range"):
            query = query.range(offset, offset + page_size - 1)
            res = query.execute()
            batch = res.data or []
            added = 0
            for row in batch:
                sid = row.get("skill_id")
                if sid is not None:
                    if sid in seen_ids:
                        continue
                    seen_ids.add(sid)
                all_rows.append(row)
                added += 1
            if len(batch) < page_size or added == 0:
                break
            offset += page_size
        else:
            res = query.execute()
            all_rows.extend(res.data or [])
            break

    return all_rows


class CanonicalSkillIndex:
    """In-memory deterministic lookup index over the shared canonical skills table."""

    def __init__(self, rows: List[Dict[str, Any]]):
        self.skills_by_id: Dict[int, Dict[str, Any]] = {}
        self.exact_name_map: Dict[str, List[Dict[str, Any]]] = {}
        self.variant_name_map: Dict[str, List[Dict[str, Any]]] = {}
        self.alias_exact_map: Dict[str, List[Dict[str, Any]]] = {}
        self.alias_variant_map: Dict[str, List[Dict[str, Any]]] = {}
        for row in rows:
            self.add_skill_row(row)

    def add_skill_row(self, row: Dict[str, Any]) -> None:
        sid = row.get("skill_id")
        if sid is None:
            return
        self.skills_by_id[sid] = row
        s_name = row.get("skill_name") or ""
        norm_name = normalize_skill_name(s_name)
        var_name = normalize_skill_variant(s_name)
        if norm_name:
            self.exact_name_map.setdefault(norm_name, []).append(row)
        if var_name:
            self.variant_name_map.setdefault(var_name, []).append(row)
        self._index_aliases_for_row(row)

    def refresh_aliases_for_row(self, row: Dict[str, Any]) -> None:
        sid = row.get("skill_id")
        if sid is None:
            return
        for alias_map in (self.alias_exact_map, self.alias_variant_map):
            for key in list(alias_map.keys()):
                filtered = [r for r in alias_map[key] if r.get("skill_id") != sid]
                if filtered:
                    alias_map[key] = filtered
                else:
                    del alias_map[key]
        self.skills_by_id[sid] = row
        self._index_aliases_for_row(row)

    def _index_aliases_for_row(self, row: Dict[str, Any]) -> None:
        for alias in clean_skill_aliases(row.get("aliases") or [], row.get("skill_name") or ""):
            a_norm = normalize_skill_name(alias)
            a_var = normalize_skill_variant(alias)
            if a_norm:
                self.alias_exact_map.setdefault(a_norm, []).append(row)
            if a_var:
                self.alias_variant_map.setdefault(a_var, []).append(row)


def _dedup_skill_rows(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    by_id: Dict[int, Dict[str, Any]] = {}
    for row in rows:
        sid = row.get("skill_id")
        if sid is not None and sid not in by_id:
            by_id[sid] = row
    return [by_id[sid] for sid in sorted(by_id.keys())]


def _to_candidate(row: Dict[str, Any], matched_via: Optional[str]) -> CanonicalSkillCandidate:
    return CanonicalSkillCandidate(
        skill_id=row["skill_id"],
        skill_name=row["skill_name"],
        skill_category=row.get("skill_category"),
        skill_type=row.get("skill_type"),
        matched_via=matched_via,
    )


def _find_extracted_alias_matches(
    extracted_aliases: List[str],
    skill_name: str,
    index: CanonicalSkillIndex,
) -> Tuple[List[CanonicalSkillCandidate], List[str]]:
    """
    Inspects extracted aliases against canonical skill names and canonical aliases.
    Returns (deduplicated candidates across all aliases, aliases that matched a canonical entry).
    """
    candidates_by_id: Dict[int, CanonicalSkillCandidate] = {}
    matched_aliases: List[str] = []

    for alias in clean_skill_aliases(extracted_aliases, skill_name):
        a_norm = normalize_skill_name(alias)
        a_var = normalize_skill_variant(alias)
        rows = (
            index.exact_name_map.get(a_norm, [])
            or index.variant_name_map.get(a_var, [])
            or index.alias_exact_map.get(a_norm, [])
            or index.alias_variant_map.get(a_var, [])
        )
        deduped = _dedup_skill_rows(rows)
        if deduped:
            matched_aliases.append(alias)
            for row in deduped:
                sid = row["skill_id"]
                if sid not in candidates_by_id:
                    candidates_by_id[sid] = _to_candidate(row, "extracted_alias")

    return [candidates_by_id[sid] for sid in sorted(candidates_by_id.keys())], matched_aliases


def match_canonical_skill(
    skill_name: str,
    extracted_aliases: Optional[List[str]],
    index: CanonicalSkillIndex,
) -> CanonicalSkillMatchResult:
    """
    Read-only 3-tier deterministic canonical skill matcher:
      Tier 1: Exact normalized canonical skill_name
      Tier 2: Conservative formatting variant against canonical skill_name
      Tier 3: Canonical skills.aliases (exact then conservative variant)
    Ambiguity across multiple canonical skills is never auto-resolved.
    """
    norm_name = normalize_skill_name(skill_name)
    var_name = normalize_skill_variant(skill_name)
    cleaned_ext_aliases = clean_skill_aliases(extracted_aliases or [], skill_name or "")

    ext_candidates, ext_matched_aliases = _find_extracted_alias_matches(
        cleaned_ext_aliases, skill_name or "", index
    )

    def _alias_conflicts_for(primary_id: int) -> Tuple[bool, List[str], List[CanonicalSkillCandidate]]:
        conflict_cands = [c for c in ext_candidates if c.skill_id != primary_id]
        if not conflict_cands:
            return False, [], []
        conflict_ids = {c.skill_id for c in conflict_cands}
        conflicting_names: List[str] = []
        for alias in cleaned_ext_aliases:
            a_norm = normalize_skill_name(alias)
            a_var = normalize_skill_variant(alias)
            rows = (
                index.exact_name_map.get(a_norm, [])
                or index.variant_name_map.get(a_var, [])
                or index.alias_exact_map.get(a_norm, [])
                or index.alias_variant_map.get(a_var, [])
            )
            if any(r.get("skill_id") in conflict_ids for r in rows):
                conflicting_names.append(alias)
        return True, conflicting_names, conflict_cands

    # Tier 1: Exact normalized canonical skill_name
    if norm_name:
        exact_rows = _dedup_skill_rows(index.exact_name_map.get(norm_name, []))
        if len(exact_rows) == 1:
            row = exact_rows[0]
            has_conflict, conflicting_aliases, conflict_cands = _alias_conflicts_for(row["skill_id"])
            cands = [_to_candidate(row, "exact_canonical_name")] + conflict_cands
            return CanonicalSkillMatchResult(
                match_status="exact",
                matched_skill_id=row["skill_id"],
                matched_skill_name=row["skill_name"],
                match_candidates=cands,
                matched_via="exact_canonical_name",
                alias_conflict=has_conflict,
                conflicting_aliases=conflicting_aliases,
            )
        if len(exact_rows) > 1:
            return CanonicalSkillMatchResult(
                match_status="ambiguous",
                matched_skill_id=None,
                matched_skill_name=None,
                match_candidates=[_to_candidate(r, "exact_canonical_name") for r in exact_rows],
                matched_via="exact_canonical_name",
                alias_conflict=False,
                conflicting_aliases=[],
            )

    # Tier 2: Conservative formatting variant against canonical skill_name
    if var_name:
        variant_rows = _dedup_skill_rows(index.variant_name_map.get(var_name, []))
        if len(variant_rows) == 1:
            row = variant_rows[0]
            has_conflict, conflicting_aliases, conflict_cands = _alias_conflicts_for(row["skill_id"])
            cands = [_to_candidate(row, "variant_canonical_name")] + conflict_cands
            return CanonicalSkillMatchResult(
                match_status="variant",
                matched_skill_id=row["skill_id"],
                matched_skill_name=row["skill_name"],
                match_candidates=cands,
                matched_via="variant_canonical_name",
                alias_conflict=has_conflict,
                conflicting_aliases=conflicting_aliases,
            )
        if len(variant_rows) > 1:
            return CanonicalSkillMatchResult(
                match_status="ambiguous",
                matched_skill_id=None,
                matched_skill_name=None,
                match_candidates=[_to_candidate(r, "variant_canonical_name") for r in variant_rows],
                matched_via="variant_canonical_name",
                alias_conflict=False,
                conflicting_aliases=[],
            )

    # Tier 3: Canonical skills.aliases (exact match first, then conservative variant)
    alias_rows: List[Dict[str, Any]] = []
    if norm_name:
        alias_rows = _dedup_skill_rows(index.alias_exact_map.get(norm_name, []))
    if not alias_rows and var_name:
        alias_rows = _dedup_skill_rows(index.alias_variant_map.get(var_name, []))

    if len(alias_rows) == 1:
        row = alias_rows[0]
        has_conflict, conflicting_aliases, conflict_cands = _alias_conflicts_for(row["skill_id"])
        cands = [_to_candidate(row, "canonical_alias")] + conflict_cands
        return CanonicalSkillMatchResult(
            match_status="alias",
            matched_skill_id=row["skill_id"],
            matched_skill_name=row["skill_name"],
            match_candidates=cands,
            matched_via="canonical_alias",
            alias_conflict=has_conflict,
            conflicting_aliases=conflicting_aliases,
        )
    if len(alias_rows) > 1:
        return CanonicalSkillMatchResult(
            match_status="ambiguous",
            matched_skill_id=None,
            matched_skill_name=None,
            match_candidates=[_to_candidate(r, "canonical_alias") for r in alias_rows],
            matched_via="canonical_alias",
            alias_conflict=False,
            conflicting_aliases=[],
        )

    # Supplementary check: extracted aliases only (primary skill_name had no Tier 1-3 match)
    # Primary skill_name itself did not match any canonical name or canonical alias, so keep
    # matched_skill_id=None and surface supplementary candidates/conflicts without auto-aliasing.
    if len(ext_candidates) == 1:
        return CanonicalSkillMatchResult(
            match_status="new",
            matched_skill_id=None,
            matched_skill_name=None,
            match_candidates=ext_candidates,
            matched_via="extracted_alias",
            alias_conflict=True,
            conflicting_aliases=ext_matched_aliases,
        )
    if len(ext_candidates) > 1:
        return CanonicalSkillMatchResult(
            match_status="ambiguous",
            matched_skill_id=None,
            matched_skill_name=None,
            match_candidates=ext_candidates,
            matched_via="extracted_alias",
            alias_conflict=True,
            conflicting_aliases=ext_matched_aliases,
        )

    return CanonicalSkillMatchResult(
        match_status="new",
        matched_skill_id=None,
        matched_skill_name=None,
        match_candidates=[],
        matched_via=None,
        alias_conflict=False,
        conflicting_aliases=[],
    )


def enrich_jd_job_with_canonical_matches(
    job: Optional[Dict[str, Any]],
    admin_client: Optional[Any] = None,
) -> Optional[Dict[str, Any]]:
    """
    Non-mutating enrichment for JD extraction jobs returned in polling/review endpoints.
    Attaches read-only CanonicalSkillMatchResult hints under 'canonical_match' per item.
    Leaves non-JD jobs untouched.
    """
    if not job or job.get("source_type") != SOURCE_JOB_DESCRIPTION:
        return job

    items_key = None
    if isinstance(job.get("extracted_skills"), list):
        items_key = "extracted_skills"
    elif isinstance(job.get("extraction_data"), list):
        items_key = "extraction_data"

    if not items_key or not job.get(items_key):
        return job

    enriched = copy.deepcopy(job)
    try:
        client = admin_client or get_supabase_admin_client()
        canonical_rows = _load_canonical_skills(client)
        index = CanonicalSkillIndex(canonical_rows)
    except Exception as exc:
        logger.warning(
            "Unable to load canonical skills for JD review match hints (job_id=%s): %s",
            job.get("job_id"),
            str(exc),
        )
        return enriched

    for item in enriched[items_key]:
        if not isinstance(item, dict):
            continue
        match_res = match_canonical_skill(
            skill_name=item.get("skill_name") or "",
            extracted_aliases=item.get("aliases") or [],
            index=index,
        )
        item["canonical_match"] = match_res.model_dump()

    return enriched


class SkillSavingService:
    """
    Part 5: Transactional Skill and Evidence Persistence Service.
    - Saves administrator-reviewed skills into public.skills.
    - Saves supporting evidence into public.skill_evidence.
    - Reuses existing canonical skills by case-insensitive name match.
    - Merges valid new aliases without duplicates.
    - Prevents duplicate evidence using unique constraint (skill_id, document_id, md5(evidence_text)).
    - Guarantees atomicity via compensation rollback and optional PostgreSQL RPC.
    - Strictly avoids persisting confidence_score or validation_status.
    """

    def save_document_skills(
        self,
        document_id: int,
        skills: List[ReviewSkillItem],
        current_admin: SafeAdmin,
    ) -> SaveSkillsResponse:
        """
        Validates and transactionally persists administrator-reviewed skills and evidence.
        """
        admin_client = get_supabase_admin_client()
        if not admin_client:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Database service unavailable.",
            )

        # 1. Verify that the document exists
        doc_res = (
            admin_client.table("industry_documents")
            .select("document_id, document_name")
            .eq("document_id", document_id)
            .limit(1)
            .execute()
        )
        if not doc_res.data:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Industry document with ID {document_id} not found.",
            )

        # 2. Strict backend validation of all submitted skills and evidence
        if not skills:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="At least one skill must be provided to save.",
            )

        validated_items: List[Dict[str, Any]] = []
        for idx, item in enumerate(skills):
            row_num = idx + 1
            s_name = (item.skill_name or "").strip()
            if not s_name:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Item {row_num}: Skill name is required.",
                )
            if len(s_name) > 255:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Item {row_num}: Skill name '{s_name[:30]}...' exceeds maximum length of 255 characters.",
                )

            s_type = (item.skill_type or "").strip().lower()
            if s_type not in ALLOWED_SKILL_TYPES:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Item {row_num}: Invalid skill type '{s_type}'. Allowed types: {sorted(ALLOWED_SKILL_TYPES)}.",
                )

            evidence_text = (item.evidence_quote or "").strip()
            if not evidence_text:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Item {row_num} ('{s_name}'): Supporting evidence quote is required.",
                )

            page_num = item.verified_page_number or item.page_number
            if page_num is not None and page_num <= 0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Item {row_num} ('{s_name}'): Page number must be positive.",
                )

            s_category = (item.skill_category or "").strip()[:150] or None
            description = (item.description or "").strip() or None
            depth_cue = (item.depth_cue or "").strip().lower()[:50] or None
            raw_phrase = (item.raw_phrase or "").strip()[:255] or None
            section_name = (item.section_name or "").strip()[:255] or None
            cleaned_aliases = clean_skill_aliases(item.aliases or [], s_name)

            validated_items.append({
                "temp_id": item.temp_id,
                "skill_name": s_name,
                "skill_type": s_type,
                "skill_category": s_category,
                "description": description,
                "depth_cue": depth_cue,
                "raw_phrase": raw_phrase,
                "section_name": section_name,
                "evidence_text": evidence_text,
                "page_number": page_num,
                "aliases": cleaned_aliases,
                "extraction_method": (getattr(item, "extraction_method", None) or "").strip()[:100] or DEFAULT_EXTRACTION_METHOD,
            })

        # 3. First, try atomic PostgreSQL RPC if configured in Supabase
        rpc_payload = {
            "document_id": document_id,
            "skills": validated_items,
        }
        try:
            rpc_res = admin_client.rpc("save_document_skills", {"p_payload": rpc_payload}).execute()
            if rpc_res.data and isinstance(rpc_res.data, dict) and rpc_res.data.get("success"):
                data = rpc_res.data
                logger.info(
                    "AUDIT: Admin id=%s email=%s saved skills for doc %d via Supabase RPC. Created: %d, Reused: %d, Evidence: %d",
                    current_admin.id,
                    current_admin.email,
                    document_id,
                    data.get("new_skills_created", 0),
                    data.get("reused_skills_count", 0),
                    data.get("evidence_inserted", 0),
                )
                return SaveSkillsResponse(
                    success=True,
                    message="Skills and evidence successfully saved to database.",
                    document_id=document_id,
                    new_skills_created=data.get("new_skills_created", 0),
                    reused_skills_count=data.get("reused_skills_count", 0),
                    evidence_inserted=data.get("evidence_inserted", 0),
                    duplicates_skipped=data.get("duplicates_skipped", 0),
                )
        except Exception as rpc_err:
            logger.info("Supabase RPC save_document_skills not active or bypassed (%s). Proceeding with transactional compensation execution.", str(rpc_err))

        # 4. Managed Transaction with strict Compensation Rollback
        newly_created_skill_ids: List[int] = []
        newly_inserted_evidence_ids: List[int] = []
        original_aliases_by_id: Dict[int, List[str]] = {}

        new_skills_count = 0
        reused_skills_count = 0
        evidence_inserted = 0
        duplicates_skipped = 0

        temp_to_real_skill_id: Dict[str, int] = {}

        try:
            # Step A: Load existing canonical skills from database for exact case-insensitive matching
            existing_db_res = (
                admin_client.table("skills")
                .select("skill_id, skill_name, skill_category, skill_type, description, aliases")
                .execute()
            )
            existing_by_lower: Dict[str, Dict[str, Any]] = {}
            for row in existing_db_res.data or []:
                norm = normalize_skill_name(row["skill_name"])
                existing_by_lower[norm] = row

            # Step B: Resolve each skill (reuse existing or insert new)
            for item in validated_items:
                temp_id = item["temp_id"]
                s_name = item["skill_name"]
                norm_name = normalize_skill_name(s_name)

                if norm_name in existing_by_lower:
                    # Reuse existing canonical skill
                    skill_row = existing_by_lower[norm_name]
                    real_id = skill_row["skill_id"]
                    temp_to_real_skill_id[temp_id] = real_id
                    reused_skills_count += 1

                    # Merge aliases safely without duplicates
                    existing_aliases = skill_row.get("aliases") or []
                    existing_alias_set = {a.strip().lower() for a in existing_aliases if a and a.strip()}
                    merged_aliases = list(existing_aliases)
                    aliases_updated = False

                    for alias in item["aliases"]:
                        a_clean = alias.strip()
                        if a_clean.lower() not in existing_alias_set and a_clean.lower() != norm_name:
                            merged_aliases.append(a_clean)
                            existing_alias_set.add(a_clean.lower())
                            aliases_updated = True

                    if aliases_updated:
                        if real_id not in original_aliases_by_id:
                            original_aliases_by_id[real_id] = list(existing_aliases)
                        admin_client.table("skills").update({"aliases": merged_aliases}).eq("skill_id", real_id).execute()
                        skill_row["aliases"] = merged_aliases

                    # Update non-empty description or category only if existing is empty
                    field_updates: Dict[str, Any] = {}
                    if not skill_row.get("description") and item["description"]:
                        field_updates["description"] = item["description"]
                        skill_row["description"] = item["description"]
                    if not skill_row.get("skill_category") and item["skill_category"]:
                        field_updates["skill_category"] = item["skill_category"]
                        skill_row["skill_category"] = item["skill_category"]

                    if field_updates:
                        admin_client.table("skills").update(field_updates).eq("skill_id", real_id).execute()

                else:
                    # Insert new canonical skill
                    skill_insert_data = {
                        "skill_name": s_name,
                        "skill_type": item["skill_type"],
                        "skill_category": item["skill_category"],
                        "description": item["description"],
                        "aliases": item["aliases"],
                    }

                    try:
                        ins_res = admin_client.table("skills").insert(skill_insert_data).execute()
                        if not ins_res.data:
                            raise RuntimeError(f"Database rejected skill insertion for '{s_name}'.")

                        new_skill_record = ins_res.data[0]
                        real_id = new_skill_record["skill_id"]
                        newly_created_skill_ids.append(real_id)
                        temp_to_real_skill_id[temp_id] = real_id
                        new_skills_count += 1
                        existing_by_lower[norm_name] = new_skill_record

                    except Exception as ins_err:
                        err_str = str(ins_err).lower()
                        # Handle race condition / concurrent insertion via unique constraint
                        if "23505" in err_str or "skills_name_uq" in err_str or "already exists" in err_str:
                            existing_q = (
                                admin_client.table("skills")
                                .select("skill_id, skill_name, aliases")
                                .ilike("skill_name", s_name)
                                .limit(1)
                                .execute()
                            )
                            if existing_q.data:
                                real_id = existing_q.data[0]["skill_id"]
                                temp_to_real_skill_id[temp_id] = real_id
                                reused_skills_count += 1
                                existing_by_lower[norm_name] = existing_q.data[0]
                            else:
                                raise
                        else:
                            raise

            # Step C: Insert supporting evidence rows linked to document_id and resolved skill_id
            for item in validated_items:
                temp_id = item["temp_id"]
                real_skill_id = temp_to_real_skill_id.get(temp_id)
                if not real_skill_id:
                    continue

                item_ext_method = item.get("extraction_method") or DEFAULT_EXTRACTION_METHOD
                evidence_payload = {
                    "skill_id": real_skill_id,
                    "document_id": document_id,
                    "section_name": item["section_name"],
                    "evidence_text": item["evidence_text"],
                    "page_number": item["page_number"],
                    "extraction_method": item_ext_method,
                    "raw_phrase": item["raw_phrase"],
                    "depth_cue": item["depth_cue"],
                }

                try:
                    ins_ev_res = admin_client.table("skill_evidence").insert(evidence_payload).execute()
                    if ins_ev_res.data:
                        ev_id = ins_ev_res.data[0].get("evidence_id")
                        if ev_id:
                            newly_inserted_evidence_ids.append(ev_id)
                        evidence_inserted += 1

                except Exception as ev_err:
                    err_str = str(ev_err).lower()
                    if (
                        "23505" in err_str
                        or "duplicate key" in err_str
                        or "skill_evidence_dedup" in err_str
                        or "already exists" in err_str
                    ):
                        # Gracefully skip duplicate evidence to ensure idempotency upon retry
                        logger.info(
                            "Duplicate evidence skipped for skill %d on document %d",
                            real_skill_id,
                            document_id,
                        )
                        duplicates_skipped += 1
                    else:
                        raise

            logger.info(
                "AUDIT: Admin id=%s email=%s successfully saved %d skills (%d new, %d reused) and %d evidence rows (%d duplicates skipped) for document %d",
                current_admin.id,
                current_admin.email,
                len(validated_items),
                new_skills_count,
                reused_skills_count,
                evidence_inserted,
                duplicates_skipped,
                document_id,
            )

            return SaveSkillsResponse(
                success=True,
                message="Skills and evidence successfully saved to database.",
                document_id=document_id,
                new_skills_created=new_skills_count,
                reused_skills_count=reused_skills_count,
                evidence_inserted=evidence_inserted,
                duplicates_skipped=duplicates_skipped,
            )

        except Exception as main_err:
            logger.error(
                "Save skills transaction failed for document %d: %s. Executing atomic compensation rollback.",
                document_id,
                str(main_err),
            )

            # Rollback newly inserted evidence
            if newly_inserted_evidence_ids:
                try:
                    for ev_id in newly_inserted_evidence_ids:
                        admin_client.table("skill_evidence").delete().eq("evidence_id", ev_id).execute()
                    logger.info("Rolled back %d newly inserted evidence rows.", len(newly_inserted_evidence_ids))
                except Exception as rb_ev_err:
                    logger.error("Failed to rollback evidence rows: %s", str(rb_ev_err))

            # Rollback newly created skills
            if newly_created_skill_ids:
                try:
                    for s_id in newly_created_skill_ids:
                        admin_client.table("skills").delete().eq("skill_id", s_id).execute()
                    logger.info("Rolled back %d newly created skill rows.", len(newly_created_skill_ids))
                except Exception as rb_sk_err:
                    logger.error("Failed to rollback skill rows: %s", str(rb_sk_err))

            # Revert any modified aliases on existing skills
            for s_id, orig_aliases in original_aliases_by_id.items():
                try:
                    admin_client.table("skills").update({"aliases": orig_aliases}).eq("skill_id", s_id).execute()
                    logger.info("Reverted aliases for skill %d.", s_id)
                except Exception as rb_al_err:
                    logger.error("Failed to revert aliases for skill %d: %s", s_id, str(rb_al_err))

            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Database transaction failed and was rolled back: {str(main_err)}",
            )

    @staticmethod
    def _is_alias_safe_for_skill(
        alias_norm: str,
        alias_var: str,
        target_skill_id: Optional[int],
        target_skill_name_norm: str,
        index: CanonicalSkillIndex,
    ) -> bool:
        """
        Ensures an alias does not match the skill's own canonical name, another canonical
        skill's canonical name, or an alias already owned by a different canonical skill.
        """
        if not alias_norm or alias_norm == target_skill_name_norm:
            return False

        for row in index.exact_name_map.get(alias_norm, []) + index.variant_name_map.get(alias_var, []):
            if row.get("skill_id") != target_skill_id:
                return False

        for row in index.alias_exact_map.get(alias_norm, []):
            if row.get("skill_id") != target_skill_id:
                return False

        return True

    def save_job_description_skills(
        self,
        job_description_id: int,
        payload: SaveJobDescriptionSkillsRequest,
        current_admin: SafeAdmin,
        admin_client: Optional[Any] = None,
    ) -> SaveJobDescriptionSkillsResponse:
        """
        Validates explicit per-item admin approval decisions against staged JD extraction
        results, resolves or safely creates canonical skills in public.skills, and persists
        verified evidence rows into public.job_description_skill_evidence atomically.
        """
        if not isinstance(job_description_id, int) or job_description_id <= 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="job_description_id must be a positive integer.",
            )

        if not payload.items:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="At least one reviewed skill decision item must be provided.",
            )

        seen_temp_ids: Set[str] = set()
        for decision_item in payload.items:
            tid = (decision_item.temp_id or "").strip()
            if not tid:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Each decision item must include a non-empty temp_id.",
                )
            if tid in seen_temp_ids:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Duplicate temp_id '{tid}' in submission. Submit exactly one decision per staged item.",
                )
            seen_temp_ids.add(tid)

        client = admin_client or get_supabase_admin_client()
        jd_lock = _get_jd_save_lock(job_description_id)

        with jd_lock:
            # 1. Verify JD existence in public.job_descriptions
            jd_res = (
                client.table("job_descriptions")
                .select("job_description_id, employer_name, job_title")
                .eq("job_description_id", job_description_id)
                .limit(1)
                .execute()
            )
            if not jd_res.data:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Job description with ID {job_description_id} not found.",
                )

            # 2. Resolve and verify staged JD extraction job(s) from SQLite staging
            job_cache: Dict[str, Dict[str, Any]] = {}

            def _load_verified_jd_job(requested_job_id: Optional[str]) -> Dict[str, Any]:
                if requested_job_id:
                    if requested_job_id in job_cache:
                        return job_cache[requested_job_id]
                    rec = get_extraction_job(requested_job_id)
                    if not rec:
                        raise HTTPException(
                            status_code=status.HTTP_404_NOT_FOUND,
                            detail=f"Extraction job '{requested_job_id}' not found.",
                        )
                else:
                    cache_key = "__LATEST__"
                    if cache_key in job_cache:
                        return job_cache[cache_key]
                    rec = get_latest_job_for_document(
                        job_description_id,
                        source_type=SOURCE_JOB_DESCRIPTION,
                    )
                    if not rec:
                        raise HTTPException(
                            status_code=status.HTTP_404_NOT_FOUND,
                            detail=f"No staged extraction job found for job description {job_description_id}.",
                        )
                    job_cache[cache_key] = rec

                if rec.get("source_type") != SOURCE_JOB_DESCRIPTION or rec.get("document_id") != job_description_id:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Extraction job '{rec.get('job_id')}' does not belong to job description "
                            f"{job_description_id}."
                        ),
                    )
                if rec.get("status") not in COMPLETED_JOB_STATUSES:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Extraction job '{rec.get('job_id')}' has status '{rec.get('status')}' "
                            "and cannot be approved for saving."
                        ),
                    )
                if rec.get("job_id"):
                    job_cache[rec["job_id"]] = rec
                return rec

            # Build per-job staged lookup and validate every decision against authentic staged evidence
            staged_map_by_job: Dict[str, Dict[str, Dict[str, Any]]] = {}
            resolved_actions: List[Dict[str, Any]] = []
            excluded_count = 0

            for decision_item in payload.items:
                effective_job_id = decision_item.job_id or payload.job_id
                job_rec = _load_verified_jd_job(effective_job_id)
                actual_job_id = job_rec.get("job_id") or "__LATEST__"
                if actual_job_id not in staged_map_by_job:
                    raw_items = job_rec.get("extraction_data") or job_rec.get("extracted_skills") or []
                    staged_map_by_job[actual_job_id] = {
                        str(entry.get("temp_id")): entry
                        for entry in raw_items
                        if isinstance(entry, dict) and entry.get("temp_id")
                    }

                staged_item = staged_map_by_job[actual_job_id].get(decision_item.temp_id)
                if not staged_item:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Staged skill item '{decision_item.temp_id}' was not found in extraction job "
                            f"'{job_rec.get('job_id')}' for job description {job_description_id}."
                        ),
                    )

                if decision_item.decision == "exclude":
                    excluded_count += 1
                    continue

                if staged_item.get("needs_review") is True:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Staged item '{decision_item.temp_id}' is flagged needs_review=true and cannot be saved "
                            "to canonical evidence."
                        ),
                    )

                quote_status = staged_item.get("quote_validation_status")
                if quote_status not in VERIFIED_QUOTE_STATUSES:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Staged item '{decision_item.temp_id}' failed quote validation "
                            f"(status='{quote_status}') and cannot be saved."
                        ),
                    )

                raw_phrase = (staged_item.get("raw_phrase") or "").strip()
                if not raw_phrase:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Staged item '{decision_item.temp_id}' has an empty raw_phrase and cannot be saved."
                        ),
                    )

                evidence_text = (staged_item.get("evidence_quote") or "").strip()
                if not evidence_text:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Staged item '{decision_item.temp_id}' has an empty evidence_quote and cannot be saved."
                        ),
                    )

                if decision_item.section_name is not None:
                    section_name: Optional[str] = decision_item.section_name.strip() or None
                else:
                    section_name = (staged_item.get("section_name") or "").strip() or None
                if section_name is not None and len(section_name) > 255:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"section_name for '{decision_item.temp_id}' exceeds 255 characters.",
                    )

                extraction_method = (
                    staged_item.get("extraction_method")
                    or job_rec.get("extraction_method")
                    or DEFAULT_EXTRACTION_METHOD
                ).strip()[:100]

                if decision_item.decision == "use_existing":
                    if not decision_item.selected_skill_id:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=(
                                f"Item '{decision_item.temp_id}' uses decision='use_existing' "
                                "and requires a valid selected_skill_id."
                            ),
                        )
                elif decision_item.decision == "create_new":
                    c_name = (decision_item.skill_name or "").strip()
                    c_type = (decision_item.skill_type or "").strip().lower()
                    c_cat = (decision_item.skill_category or "").strip()
                    c_desc = (decision_item.description or "").strip()
                    if not c_name:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Item '{decision_item.temp_id}' (create_new) requires a non-empty skill_name.",
                        )
                    if c_type not in ALLOWED_SKILL_TYPES:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=(
                                f"Item '{decision_item.temp_id}' has invalid skill_type '{decision_item.skill_type}'. "
                                f"Allowed types: {sorted(ALLOWED_SKILL_TYPES)}."
                            ),
                        )
                    if not c_cat:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Item '{decision_item.temp_id}' (create_new) requires a non-empty skill_category.",
                        )
                    if not c_desc:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Item '{decision_item.temp_id}' (create_new) requires a non-empty description.",
                        )

                resolved_actions.append(
                    {
                        "decision_item": decision_item,
                        "section_name": section_name,
                        "evidence_text": evidence_text,
                        "raw_phrase": raw_phrase,
                        "extraction_method": extraction_method,
                    }
                )

            if not resolved_actions:
                return SaveJobDescriptionSkillsResponse(
                    success=True,
                    message="All submitted items were excluded. No database changes were made.",
                    job_description_id=job_description_id,
                    evidence_inserted=0,
                    reused_skills_count=0,
                    new_skills_created=0,
                    duplicates_skipped=0,
                    excluded_count=excluded_count,
                    warnings=[],
                )

            # 3. Load canonical skill index and existing JD evidence for deduplication
            canonical_rows = _load_canonical_skills(client)
            index = CanonicalSkillIndex(canonical_rows)
            pre_existing_skill_ids: Set[int] = set(index.skills_by_id.keys())

            existing_ev_res = (
                client.table("job_description_skill_evidence")
                .select("evidence_id, skill_id, evidence_text")
                .eq("job_description_id", job_description_id)
                .execute()
            )
            existing_ev_keys: Set[Tuple[int, str]] = set()
            for ev_row in existing_ev_res.data or []:
                ev_sid = ev_row.get("skill_id")
                ev_txt = ev_row.get("evidence_text") or ""
                if ev_sid is not None and ev_txt:
                    existing_ev_keys.add((ev_sid, _normalize_evidence_text(ev_txt)))

            # Transaction tracking for atomic compensation rollback
            newly_inserted_evidence_ids: List[int] = []
            newly_created_skill_ids: List[int] = []
            newly_created_by_norm: Dict[str, Dict[str, Any]] = {}
            original_aliases_by_id: Dict[int, Any] = {}
            original_fields_by_id: Dict[int, Dict[str, Any]] = {}
            reused_existing_ids: Set[int] = set()
            warnings: List[str] = []

            evidence_inserted = 0
            duplicates_skipped = 0
            new_skills_count = 0

            try:
                for entry in resolved_actions:
                    d_item: JobDescriptionSkillDecisionItem = entry["decision_item"]
                    approved_aliases = clean_skill_aliases(d_item.aliases or [], d_item.skill_name or "")

                    if d_item.decision == "use_existing":
                        target_id = int(d_item.selected_skill_id)
                        skill_row = index.skills_by_id.get(target_id)
                        if not skill_row:
                            raise HTTPException(
                                status_code=status.HTTP_404_NOT_FOUND,
                                detail=f"Selected canonical skill_id {target_id} does not exist.",
                            )

                        resolved_skill_id = target_id
                        if target_id in pre_existing_skill_ids:
                            reused_existing_ids.add(target_id)

                        # Conservative non-conflicting alias merge; never overwrite existing skill metadata
                        existing_aliases = list(skill_row.get("aliases") or [])
                        existing_alias_norms = {
                            normalize_skill_name(a) for a in existing_aliases if a and normalize_skill_name(a)
                        }
                        target_name_norm = normalize_skill_name(skill_row.get("skill_name") or "")
                        merged_aliases = list(existing_aliases)
                        aliases_changed = False

                        for alias in approved_aliases:
                            a_clean = alias.strip()
                            a_norm = normalize_skill_name(a_clean)
                            a_var = normalize_skill_variant(a_clean)
                            if not a_norm or a_norm in existing_alias_norms:
                                continue
                            if self._is_alias_safe_for_skill(a_norm, a_var, target_id, target_name_norm, index):
                                merged_aliases.append(a_clean)
                                existing_alias_norms.add(a_norm)
                                aliases_changed = True
                            else:
                                warnings.append(
                                    f"Skipped conflicting alias '{a_clean}' for existing skill "
                                    f"'{skill_row.get('skill_name')}' (id={target_id})."
                                )

                        if aliases_changed:
                            if target_id not in original_aliases_by_id:
                                original_aliases_by_id[target_id] = list(existing_aliases)
                            client.table("skills").update({"aliases": merged_aliases}).eq("skill_id", target_id).execute()
                            skill_row["aliases"] = merged_aliases
                            index.refresh_aliases_for_row(skill_row)

                        # Fill blank description / category ONLY if currently missing in DB
                        field_updates: Dict[str, Any] = {}
                        orig_backup: Dict[str, Any] = {}
                        if not (skill_row.get("description") or "").strip() and (d_item.description or "").strip():
                            orig_backup["description"] = skill_row.get("description")
                            field_updates["description"] = d_item.description.strip()
                        if not (skill_row.get("skill_category") or "").strip() and (d_item.skill_category or "").strip():
                            orig_backup["skill_category"] = skill_row.get("skill_category")
                            field_updates["skill_category"] = d_item.skill_category.strip()

                        if field_updates:
                            if target_id not in original_fields_by_id:
                                original_fields_by_id[target_id] = orig_backup
                            client.table("skills").update(field_updates).eq("skill_id", target_id).execute()
                            skill_row.update(field_updates)

                    else:
                        # decision == "create_new"
                        c_name = d_item.skill_name.strip()
                        c_norm = normalize_skill_name(c_name)
                        c_type = d_item.skill_type.strip().lower()
                        c_cat = d_item.skill_category.strip()
                        c_desc = d_item.description.strip()

                        # If same brand-new canonical skill was already created in this batch, reuse it
                        if c_norm in newly_created_by_norm:
                            batch_row = newly_created_by_norm[c_norm]
                            if (batch_row.get("skill_type") or "").lower() != c_type:
                                raise HTTPException(
                                    status_code=status.HTTP_400_BAD_REQUEST,
                                    detail=(
                                        f"Conflicting skill_type values submitted in batch for new skill "
                                        f"'{c_name}': '{batch_row.get('skill_type')}' vs '{c_type}'."
                                    ),
                                )
                            resolved_skill_id = batch_row["skill_id"]
                        else:
                            canonical_check = match_canonical_skill(c_name, None, index)
                            if canonical_check.match_status in ("exact", "variant", "alias", "ambiguous"):
                                raise HTTPException(
                                    status_code=status.HTTP_409_CONFLICT,
                                    detail=(
                                        f"Cannot create new canonical skill '{c_name}': deterministic check found "
                                        f"'{canonical_check.match_status}' match in canonical skills. "
                                        "Select 'use_existing' with an explicit selected_skill_id instead."
                                    ),
                                )

                            safe_new_aliases: List[str] = []
                            seen_new_alias_norms: Set[str] = set()
                            for alias in approved_aliases:
                                a_clean = alias.strip()
                                a_norm = normalize_skill_name(a_clean)
                                a_var = normalize_skill_variant(a_clean)
                                if not a_norm or a_norm in seen_new_alias_norms:
                                    continue
                                if self._is_alias_safe_for_skill(a_norm, a_var, None, c_norm, index):
                                    safe_new_aliases.append(a_clean)
                                    seen_new_alias_norms.add(a_norm)
                                else:
                                    warnings.append(
                                        f"Dropped conflicting alias '{a_clean}' while creating new skill '{c_name}'."
                                    )

                            skill_insert_payload = {
                                "skill_name": c_name,
                                "skill_type": c_type,
                                "skill_category": c_cat,
                                "description": c_desc,
                                "aliases": safe_new_aliases,
                            }

                            try:
                                ins_skill_res = client.table("skills").insert(skill_insert_payload).execute()
                            except Exception as ins_err:
                                err_str = str(ins_err).lower()
                                if "23505" in err_str or "skills_name_uq" in err_str or "already exists" in err_str:
                                    raise HTTPException(
                                        status_code=status.HTTP_409_CONFLICT,
                                        detail=(
                                            f"Canonical skill '{c_name}' already exists concurrently. "
                                            "Refresh matches and select 'use_existing'."
                                        ),
                                    ) from ins_err
                                raise

                            if not ins_skill_res.data:
                                raise RuntimeError(f"Database rejected insertion of canonical skill '{c_name}'.")

                            new_skill_row = ins_skill_res.data[0]
                            resolved_skill_id = new_skill_row["skill_id"]
                            newly_created_skill_ids.append(resolved_skill_id)
                            newly_created_by_norm[c_norm] = new_skill_row
                            index.add_skill_row(new_skill_row)
                            new_skills_count += 1

                    # Deduplicate JD evidence within the same JD by (job_description_id, skill_id, normalized evidence_text)
                    ev_norm_key = (resolved_skill_id, _normalize_evidence_text(entry["evidence_text"]))
                    if ev_norm_key in existing_ev_keys:
                        duplicates_skipped += 1
                        continue

                    # Strict 7-column schema insert (evidence_id generated by PostgreSQL)
                    jd_evidence_payload = {
                        "job_description_id": job_description_id,
                        "skill_id": resolved_skill_id,
                        "section_name": entry["section_name"],
                        "evidence_text": entry["evidence_text"],
                        "raw_phrase": entry["raw_phrase"],
                        "extraction_method": entry["extraction_method"],
                    }

                    try:
                        ins_ev_res = client.table("job_description_skill_evidence").insert(jd_evidence_payload).execute()
                        if ins_ev_res.data:
                            ev_id = ins_ev_res.data[0].get("evidence_id")
                            if ev_id is not None:
                                newly_inserted_evidence_ids.append(ev_id)
                        existing_ev_keys.add(ev_norm_key)
                        evidence_inserted += 1
                    except Exception as ev_err:
                        err_str = str(ev_err).lower()
                        if (
                            "23505" in err_str
                            or "duplicate key" in err_str
                            or "already exists" in err_str
                        ):
                            duplicates_skipped += 1
                            existing_ev_keys.add(ev_norm_key)
                        else:
                            raise

                logger.info(
                    "AUDIT: Admin id=%s email=%s saved JD skills for jd_id=%d "
                    "(new_skills=%d, reused_skills=%d, evidence_inserted=%d, duplicates_skipped=%d, excluded=%d)",
                    current_admin.id,
                    current_admin.email,
                    job_description_id,
                    new_skills_count,
                    len(reused_existing_ids),
                    evidence_inserted,
                    duplicates_skipped,
                    excluded_count,
                )

                return SaveJobDescriptionSkillsResponse(
                    success=True,
                    message="Job description skills and evidence saved successfully.",
                    job_description_id=job_description_id,
                    evidence_inserted=evidence_inserted,
                    reused_skills_count=len(reused_existing_ids),
                    new_skills_created=new_skills_count,
                    duplicates_skipped=duplicates_skipped,
                    excluded_count=excluded_count,
                    warnings=warnings,
                )

            except Exception as main_err:
                logger.error(
                    "JD save transaction failed for job_description_id=%d: %s. "
                    "Executing atomic compensation rollback.",
                    job_description_id,
                    str(main_err),
                )
                rollback_errors: List[str] = []

                # 1. Delete newly inserted JD evidence FIRST (required due to ON DELETE RESTRICT on skills FK)
                for ev_id in newly_inserted_evidence_ids:
                    try:
                        client.table("job_description_skill_evidence").delete().eq("evidence_id", ev_id).execute()
                    except Exception as rb_ev_err:
                        rollback_errors.append(f"evidence_id={ev_id}: {str(rb_ev_err)}")

                # 2. Delete newly created canonical skills SECOND
                for s_id in newly_created_skill_ids:
                    try:
                        client.table("skills").delete().eq("skill_id", s_id).execute()
                    except Exception as rb_sk_err:
                        rollback_errors.append(f"skill_id={s_id}: {str(rb_sk_err)}")

                # 3. Revert modified aliases and filled blank metadata on existing skills
                for s_id, orig_aliases in original_aliases_by_id.items():
                    try:
                        client.table("skills").update({"aliases": orig_aliases}).eq("skill_id", s_id).execute()
                    except Exception as rb_al_err:
                        rollback_errors.append(f"aliases skill_id={s_id}: {str(rb_al_err)}")

                for s_id, orig_fields in original_fields_by_id.items():
                    try:
                        client.table("skills").update(orig_fields).eq("skill_id", s_id).execute()
                    except Exception as rb_fld_err:
                        rollback_errors.append(f"fields skill_id={s_id}: {str(rb_fld_err)}")

                if rollback_errors:
                    logger.critical(
                        "CRITICAL: JD compensation rollback failed for jd_id=%d errors=%s",
                        job_description_id,
                        "; ".join(rollback_errors),
                    )
                    raise HTTPException(
                        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                        detail=(
                            f"Job description save failed ({str(main_err)}) and compensation rollback "
                            f"encountered errors: {'; '.join(rollback_errors)}"
                        ),
                    ) from main_err

                if isinstance(main_err, HTTPException):
                    raise main_err

                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=f"Job description skill save transaction failed and was rolled back: {str(main_err)}",
                ) from main_err
