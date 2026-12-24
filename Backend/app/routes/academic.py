import logging
import uuid
from typing import Optional
from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, UploadFile, status
from starlette.concurrency import run_in_threadpool

from app.core.llm_models import DEFAULT_MODEL_KEY, validate_model_key
from app.core.security import get_current_user
from app.schemas.academic_documents import (
    AcademicAnalysisCancelResponse,
    AcademicAnalysisStartResponse,
    AcademicAnalysisStatusResponse,
    AcademicApproveResponse,
    AcademicDocumentDeleteResponse,
    AcademicDocumentListResponse,
    AcademicDocumentResponse,
    AcademicDocumentUploadResponse,
    AcademicEvidenceListResponse,
    AcademicReviewItemDeleteResponse,
    AcademicReviewResponse,
)
from app.schemas.knowledge_ingestion import IngestionResult
from app.schemas.signup import SafeUser
from app.services.academic_document_service import AcademicDocumentService
from app.services.academic_skill_service import AcademicSkillService
from app.services.knowledge_ingestion_service import KnowledgeIngestionService
from app.services.review_session_store import (
    APPROVAL_APPROVED,
    APPROVAL_APPROVING,
    APPROVAL_PENDING_REVIEW,
    REVIEWABLE_JOB_STATUSES,
    SOURCE_ACADEMIC,
    get_latest_job_for_document,
)
from app.services.skill_extraction_service import (
    ACADEMIC_STAGE_EXTRACTING,
    cancel_job_record,
    create_job_record,
    get_academic_document_lock,
    get_job_record,
    is_job_running_for_document,
    resolve_academic_stage_label,
    run_academic_analysis_job,
)

logger = logging.getLogger("app.routes.academic")

router = APIRouter(prefix="/api/academic", tags=["Academic Documents"])


def _validate_academic_doc_id(document_id: int) -> int:
    if isinstance(document_id, bool) or not isinstance(document_id, int) or document_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Academic document ID must be a positive integer.",
        )
    return document_id


def get_academic_document_service() -> AcademicDocumentService:
    """Dependency provider for AcademicDocumentService."""
    return AcademicDocumentService()


def get_knowledge_ingestion_service() -> KnowledgeIngestionService:
    """Dependency provider for KnowledgeIngestionService."""
    return KnowledgeIngestionService()


def get_academic_skill_service() -> AcademicSkillService:
    """Dependency provider for AcademicSkillService."""
    return AcademicSkillService()


@router.post(
    "/documents",
    response_model=AcademicDocumentUploadResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload Academic Syllabus PDF",
    description="Validates and stores an authenticated user's syllabus PDF in private Academic_Docs storage and registers metadata.",
)
async def upload_academic_document(
    file: UploadFile = File(..., description="Academic syllabus PDF document (max 5 MiB, max 80 pages)"),
    current_user: SafeUser = Depends(get_current_user),
    service: AcademicDocumentService = Depends(get_academic_document_service),
) -> AcademicDocumentUploadResponse:
    return await service.upload_academic_document(
        file=file,
        user_id=current_user.id,
    )


@router.get(
    "/documents",
    response_model=AcademicDocumentListResponse,
    status_code=status.HTTP_200_OK,
    summary="List User's Academic Documents",
    description="Returns academic syllabus documents owned by the authenticated user, ordered newest-first.",
)
async def list_academic_documents(
    limit: Optional[int] = Query(None, ge=1, description="Optional max number of documents to return"),
    offset: int = Query(0, ge=0, description="Pagination offset"),
    current_user: SafeUser = Depends(get_current_user),
    service: AcademicDocumentService = Depends(get_academic_document_service),
) -> AcademicDocumentListResponse:
    return service.list_academic_documents(
        user_id=current_user.id,
        limit=limit,
        offset=offset,
    )


@router.get(
    "/documents/{document_id}",
    response_model=AcademicDocumentResponse,
    status_code=status.HTTP_200_OK,
    summary="Get Academic Document Metadata",
    description="Retrieves metadata for a specific academic document owned by the authenticated user.",
)
async def get_academic_document(
    document_id: int,
    current_user: SafeUser = Depends(get_current_user),
    service: AcademicDocumentService = Depends(get_academic_document_service),
) -> AcademicDocumentResponse:
    return service.get_academic_document(
        document_id=document_id,
        user_id=current_user.id,
    )


@router.delete(
    "/documents/{document_id}",
    response_model=AcademicDocumentDeleteResponse,
    status_code=status.HTTP_200_OK,
    summary="Delete Academic Document",
    description="Deletes an authenticated user's academic syllabus from private storage and database.",
)
async def delete_academic_document(
    document_id: int,
    current_user: SafeUser = Depends(get_current_user),
    service: AcademicDocumentService = Depends(get_academic_document_service),
) -> AcademicDocumentDeleteResponse:
    return service.delete_academic_document(
        document_id=document_id,
        user_id=current_user.id,
    )


@router.post(
    "/documents/{document_id}/ingest",
    response_model=IngestionResult,
    status_code=status.HTTP_200_OK,
    summary="Ingest Academic Syllabus Chunks",
    description="Extracts, chunks, embeds, and transactionally stores the authenticated user's syllabus chunks into public.academic_chunks.",
)
async def ingest_academic_document_endpoint(
    document_id: int,
    force: bool = Query(False, description="Force re-embedding and replacement even when chunk hashes match"),
    current_user: SafeUser = Depends(get_current_user),
    ingestion_service: KnowledgeIngestionService = Depends(get_knowledge_ingestion_service),
) -> IngestionResult:
    return await run_in_threadpool(
        ingestion_service.ingest_academic_document,
        document_id,
        current_user.id,
        force=force,
    )


@router.post(
    "/documents/{document_id}/analyze",
    response_model=AcademicAnalysisStartResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Start Academic Syllabus Skill Extraction",
    description=(
        "Verifies document ownership, registers an owner-scoped analysis job, and executes "
        "PDF extraction, academic chunk ingestion, and temporary LLM skill extraction in the background."
    ),
)
async def analyze_academic_document(
    document_id: int,
    background_tasks: BackgroundTasks,
    current_user: SafeUser = Depends(get_current_user),
    academic_service: AcademicDocumentService = Depends(get_academic_document_service),
) -> AcademicAnalysisStartResponse:
    _validate_academic_doc_id(document_id)

    def _start_analysis():
        # 1. Verify ownership in academic_documents before creating any job record
        doc_resp = academic_service.get_academic_document(
            document_id=document_id,
            user_id=current_user.id,
        )

        # 2. Resolve default extraction model configuration
        try:
            model_cfg = validate_model_key(DEFAULT_MODEL_KEY)
        except HTTPException:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Automated syllabus analysis is temporarily unavailable. Please try again later.",
            )

        # 3. Block re-analysis on already approved documents; check active job & register staged job atomically
        doc_lock = get_academic_document_lock(document_id)
        with doc_lock:
            if (
                doc_resp.document.is_analyzed
                or doc_resp.document.approved_skills_count > 0
                or doc_resp.document.approval_status in (APPROVAL_APPROVING, APPROVAL_APPROVED)
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Academic skills have already been approved for this syllabus document.",
                )

            latest_existing = get_latest_job_for_document(
                document_id=document_id,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=current_user.id,
            )
            if latest_existing:
                latest_approval = (latest_existing.get("summary_data") or {}).get("approval_status")
                if latest_approval in (APPROVAL_APPROVING, APPROVAL_APPROVED):
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Academic skills have already been approved for this syllabus document.",
                    )

            if is_job_running_for_document(
                document_id,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=current_user.id,
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="An analysis job is already in progress for this syllabus document.",
                )

            doc_page_count = getattr(doc_resp.document, "page_count", None)
            planned_windows = (
                (doc_page_count + 1) // 2
                if isinstance(doc_page_count, int) and doc_page_count > 0
                else None
            )
            initial_summary_data = {
                "pages_total": doc_page_count if isinstance(doc_page_count, int) and doc_page_count > 0 else None,
                "total_windows": planned_windows,
                "windows_total": planned_windows,
            }

            job_id = str(uuid.uuid4())
            try:
                create_job_record(
                    job_id=job_id,
                    document_id=document_id,
                    dry_run=False,
                    model_key=model_cfg.model_key,
                    model_id=model_cfg.model_id,
                    selected_model=model_cfg.display_name,
                    source_type=SOURCE_ACADEMIC,
                    owner_user_id=current_user.id,
                    initial_step=ACADEMIC_STAGE_EXTRACTING,
                    initial_summary_data=initial_summary_data,
                )
            except Exception as store_exc:
                logger.exception(
                    "Failed to persist initial academic analysis job for document %d: %s",
                    document_id,
                    str(store_exc),
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="Unable to start syllabus analysis right now. Please try again.",
                ) from store_exc

        return job_id, model_cfg

    job_id, model_cfg = await run_in_threadpool(_start_analysis)

    # 4. Schedule PDF extraction -> chunk ingestion -> LLM extraction in background
    background_tasks.add_task(
        run_academic_analysis_job,
        job_id=job_id,
        document_id=document_id,
        model_key=model_cfg.model_key,
        model_id=model_cfg.model_id,
        owner_user_id=current_user.id,
    )

    return AcademicAnalysisStartResponse(
        success=True,
        job_id=job_id,
        document_id=document_id,
        status="in_progress",
        stage=ACADEMIC_STAGE_EXTRACTING,
        message="Academic syllabus analysis started.",
    )


@router.get(
    "/documents/{document_id}/analysis-status",
    response_model=AcademicAnalysisStatusResponse,
    status_code=status.HTTP_200_OK,
    summary="Get Academic Syllabus Analysis Status",
    description="Returns safe status and stage information for the authenticated user's latest academic extraction job.",
)
async def get_academic_analysis_status(
    document_id: int,
    current_user: SafeUser = Depends(get_current_user),
    academic_service: AcademicDocumentService = Depends(get_academic_document_service),
) -> AcademicAnalysisStatusResponse:
    _validate_academic_doc_id(document_id)

    def _load_status() -> AcademicAnalysisStatusResponse:
        doc_resp = academic_service.get_academic_document(
            document_id=document_id,
            user_id=current_user.id,
        )
        latest_job = get_latest_job_for_document(
            document_id=document_id,
            source_type=SOURCE_ACADEMIC,
            owner_user_id=current_user.id,
        )
        if not latest_job:
            return AcademicAnalysisStatusResponse(
                success=True,
                document_id=document_id,
                job_id=None,
                status="not_started",
                stage="Not started",
                items_count=0,
                is_partial=False,
                error=None,
                estimate=None,
            )

        from app.services.academic_eta_service import estimate_academic_job
        from app.services.skill_extraction_service import get_job_record as _get_job_rec

        live_job = _get_job_rec(
            latest_job["job_id"],
            source_type=SOURCE_ACADEMIC,
            owner_user_id=current_user.id,
        )
        effective_job = live_job or latest_job
        job_status = effective_job.get("status") or "in_progress"
        raw_step = (
            (live_job.get("progress") or {}).get("current_step")
            if live_job
            else latest_job.get("current_step")
        )
        stage = resolve_academic_stage_label(job_status, raw_step)
        items_count = len((live_job or {}).get("extracted_skills") or []) if live_job else int(latest_job.get("items_count") or 0)
        is_partial = job_status == "completed_with_warnings"
        error_msg = effective_job.get("error") if job_status in ("failed", "cancelled") else None
        summary_data = effective_job.get("summary_data") or {}
        approval_status = summary_data.get("approval_status")
        if approval_status is None and job_status in REVIEWABLE_JOB_STATUSES:
            approval_status = APPROVAL_PENDING_REVIEW

        estimate = None
        try:
            estimate = estimate_academic_job(
                effective_job,
                document_page_count=getattr(doc_resp.document, "page_count", None),
            )
        except Exception as eta_exc:
            logger.warning(
                "ETA estimation failed safely for academic document %d job %s: %s",
                document_id,
                latest_job["job_id"],
                eta_exc,
            )

        return AcademicAnalysisStatusResponse(
            success=True,
            document_id=document_id,
            job_id=latest_job["job_id"],
            status=job_status,
            stage=stage,
            items_count=items_count,
            is_partial=is_partial,
            error=error_msg,
            approval_status=approval_status,
            is_approved=bool(approval_status == APPROVAL_APPROVED),
            estimate=estimate,
        )

    return await run_in_threadpool(_load_status)


@router.post(
    "/analysis-jobs/{job_id}/cancel",
    response_model=AcademicAnalysisCancelResponse,
    status_code=status.HTTP_200_OK,
    summary="Cancel Academic Syllabus Analysis Job",
    description="Cancels an in-progress academic extraction job owned by the authenticated user.",
)
async def cancel_academic_analysis_job(
    job_id: str,
    current_user: SafeUser = Depends(get_current_user),
) -> AcademicAnalysisCancelResponse:
    def _cancel() -> AcademicAnalysisCancelResponse:
        existing = get_job_record(
            job_id,
            source_type=SOURCE_ACADEMIC,
            owner_user_id=current_user.id,
        )
        if not existing:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Academic analysis job not found.",
            )

        curr_status = existing.get("status")
        if curr_status == "cancelled":
            return AcademicAnalysisCancelResponse(
                success=True,
                job_id=job_id,
                document_id=existing["document_id"],
                status="cancelled",
                stage="Analysis cancelled",
                message="Academic syllabus analysis is already cancelled.",
            )

        if curr_status not in ("in_progress", "running"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Academic syllabus analysis has already finished and cannot be cancelled.",
            )

        try:
            cancelled = cancel_job_record(
                job_id,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=current_user.id,
            )
        except Exception as store_exc:
            logger.exception("Failed to persist cancellation for academic job %s: %s", job_id, str(store_exc))
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Unable to cancel syllabus analysis right now. Please try again.",
            ) from store_exc

        if not cancelled:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Academic analysis job not found.",
            )

        actual_status = cancelled.get("status")
        if actual_status != "cancelled":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Academic syllabus analysis has already finished and cannot be cancelled.",
            )

        return AcademicAnalysisCancelResponse(
            success=True,
            job_id=job_id,
            document_id=cancelled["document_id"],
            status="cancelled",
            stage="Analysis cancelled",
            message="Academic syllabus analysis was cancelled.",
        )

    return await run_in_threadpool(_cancel)


@router.get(
    "/documents/{document_id}/review",
    response_model=AcademicReviewResponse,
    status_code=status.HTTP_200_OK,
    summary="Retrieve Extracted Academic Skills for Review",
    description=(
        "Returns staged temporary skills from the authenticated user's latest completed "
        "academic extraction job with read-only canonical match previews and eligibility flags."
    ),
)
async def get_academic_review(
    document_id: int,
    current_user: SafeUser = Depends(get_current_user),
    skill_service: AcademicSkillService = Depends(get_academic_skill_service),
) -> AcademicReviewResponse:
    _validate_academic_doc_id(document_id)
    return await run_in_threadpool(
        skill_service.get_review_data,
        document_id,
        current_user.id,
    )


@router.delete(
    "/documents/{document_id}/review/items/{temp_id}",
    response_model=AcademicReviewItemDeleteResponse,
    status_code=status.HTTP_200_OK,
    summary="Remove a Temporary Extracted Academic Skill",
    description=(
        "Removes a single incorrect temporary skill identified by temp_id from the "
        "authenticated user's reviewable academic extraction job."
    ),
)
async def remove_academic_review_item(
    document_id: int,
    temp_id: str,
    current_user: SafeUser = Depends(get_current_user),
    skill_service: AcademicSkillService = Depends(get_academic_skill_service),
) -> AcademicReviewItemDeleteResponse:
    _validate_academic_doc_id(document_id)
    return await run_in_threadpool(
        skill_service.remove_review_item,
        document_id,
        current_user.id,
        temp_id,
    )


@router.post(
    "/documents/{document_id}/approve",
    response_model=AcademicApproveResponse,
    status_code=status.HTTP_200_OK,
    summary="Approve and Save Extracted Academic Skills",
    description=(
        "Approves all remaining valid, quote-verified temporary skills for the authenticated user's "
        "syllabus, links canonical skills read-only without mutating public.skills, deduplicates evidence, "
        "and persists approved rows into public.academic_skill_evidence."
    ),
)
async def approve_academic_skills(
    document_id: int,
    current_user: SafeUser = Depends(get_current_user),
    skill_service: AcademicSkillService = Depends(get_academic_skill_service),
) -> AcademicApproveResponse:
    _validate_academic_doc_id(document_id)
    return await run_in_threadpool(
        skill_service.approve_review_items,
        document_id,
        current_user.id,
    )


@router.get(
    "/documents/{document_id}/evidence",
    response_model=AcademicEvidenceListResponse,
    status_code=status.HTTP_200_OK,
    summary="List Saved Permanent Academic Evidence",
    description=(
        "Retrieves permanently saved skill evidence rows from public.academic_skill_evidence "
        "strictly scoped to the authenticated owner and requested academic document."
    ),
)
async def get_academic_document_evidence(
    document_id: int,
    limit: Optional[int] = Query(None, ge=1, description="Optional max number of evidence items to return"),
    offset: int = Query(0, ge=0, description="Pagination offset"),
    current_user: SafeUser = Depends(get_current_user),
    skill_service: AcademicSkillService = Depends(get_academic_skill_service),
) -> AcademicEvidenceListResponse:
    _validate_academic_doc_id(document_id)
    return await run_in_threadpool(
        skill_service.get_document_evidence,
        document_id,
        current_user.id,
        limit=limit,
        offset=offset,
    )
