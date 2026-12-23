import logging
import re
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from fastapi import HTTPException, UploadFile, status

from app.core.config import settings
from app.core.supabase import get_supabase_admin_client
from app.schemas.academic_documents import (
    AcademicDocumentDeleteResponse,
    AcademicDocumentItem,
    AcademicDocumentListResponse,
    AcademicDocumentResponse,
    AcademicDocumentUploadResponse,
)
from app.services.industry_storage_service import (
    IndustryStorageService,
    MAX_FILE_SIZE_BYTES,
    PDF_MAGIC_NUMBER,
)
from app.services.pdf_extraction_service import extract_pages_from_bytes
from app.services.review_session_store import (
    APPROVAL_APPROVED,
    APPROVAL_PENDING_REVIEW,
    REVIEWABLE_JOB_STATUSES,
    SOURCE_ACADEMIC,
    get_latest_jobs_for_documents,
)

logger = logging.getLogger("app.services.academic_document")

ALLOWED_PDF_MIME_TYPES = (
    "application/pdf",
    "application/x-pdf",
    "binary/octet-stream",
)


class AcademicDocumentService:
    """
    Manages private Supabase Storage (`Academic_Docs`) and PostgreSQL (`public.academic_documents`)
    operations for authenticated users' academic syllabus PDFs.

    Enforces strict user ownership on every read, delete, and extraction call, and reuses
    the shared PyMuPDF byte-extraction engine (`extract_pages_from_bytes`).
    """

    def __init__(self):
        self.bucket_name = settings.SUPABASE_ACADEMIC_BUCKET

    def _get_admin_client(self):
        admin_client = get_supabase_admin_client()
        if not admin_client:
            logger.error("Supabase admin client unavailable for academic document operations.")
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Document storage service is temporarily unavailable.",
            )
        return admin_client

    @staticmethod
    def _validate_user_uuid(user_id: str) -> str:
        """Validates and normalizes the authenticated user's UUID."""
        try:
            return str(uuid.UUID(str(user_id).strip()))
        except Exception:
            logger.warning("Rejected invalid user UUID in AcademicDocumentService: %s", user_id)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid user authentication context.",
            )

    @staticmethod
    def _normalize_original_filename(raw_filename: Optional[str]) -> str:
        """Validates .pdf extension and preserves original display name within 255 chars."""
        clean_name = (raw_filename or "syllabus.pdf").strip()
        if not clean_name.lower().endswith(".pdf"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid file format. Only PDF files (.pdf) are allowed.",
            )

        clean_base = Path(clean_name).name
        clean_stem = re.sub(r"(?i)(\.pdf)+$", "", clean_base).strip()
        if not clean_stem:
            clean_stem = "syllabus"

        max_stem = 255 - 4
        if len(clean_stem) > max_stem:
            clean_stem = clean_stem[:max_stem].rstrip("._- ") or "syllabus"
        return f"{clean_stem}.pdf"

    @staticmethod
    def _to_item(
        row: Dict[str, Any],
        *,
        latest_job: Optional[Dict[str, Any]] = None,
        approved_evidence_count: int = 0,
    ) -> AcademicDocumentItem:
        extraction_status = latest_job.get("status") if latest_job else "not_started"
        summary_data = (latest_job.get("summary_data") or {}) if latest_job else {}
        approval_status = summary_data.get("approval_status")
        if approval_status is None and extraction_status in REVIEWABLE_JOB_STATUSES:
            approval_status = APPROVAL_PENDING_REVIEW

        safe_count = max(0, int(approved_evidence_count or 0))
        is_analyzed = bool(approval_status == APPROVAL_APPROVED and safe_count > 0)

        if is_analyzed:
            analysis_status = "completed"
        elif extraction_status in REVIEWABLE_JOB_STATUSES:
            analysis_status = (
                APPROVAL_PENDING_REVIEW
                if approval_status == APPROVAL_APPROVED
                else (approval_status or APPROVAL_PENDING_REVIEW)
            )
        else:
            analysis_status = extraction_status

        return AcademicDocumentItem(
            document_id=int(row["document_id"]),
            user_id=str(row["user_id"]),
            document_name=str(row["document_name"]),
            storage_path=str(row["storage_path"]),
            file_size_bytes=int(row["file_size_bytes"]),
            mime_type=str(row.get("mime_type") or "application/pdf"),
            page_count=row.get("page_count"),
            created_at=row.get("created_at"),
            extraction_status=extraction_status,
            approval_status=approval_status,
            analysis_status=analysis_status,
            is_analyzed=is_analyzed,
            approved_skills_count=safe_count,
        )

    @staticmethod
    def _load_status_enrichment(
        admin_client: Any,
        rows: List[Dict[str, Any]],
        owner_id: str,
    ) -> tuple[Dict[int, Dict[str, Any]], Dict[int, int]]:
        """Loads latest owner-scoped SQLite job status and permanent evidence counts safely."""
        doc_ids = [int(r["document_id"]) for r in rows if r.get("document_id") is not None]
        if not doc_ids:
            return {}, {}

        latest_jobs: Dict[int, Dict[str, Any]] = {}
        try:
            latest_jobs = get_latest_jobs_for_documents(
                doc_ids,
                source_type=SOURCE_ACADEMIC,
                owner_user_id=owner_id,
            )
        except Exception as job_err:
            logger.warning("Could not load latest SQLite jobs for document enrichment: %s", str(job_err))

        evidence_counts: Dict[int, int] = {}
        try:
            from app.services.academic_skill_service import AcademicSkillService

            evidence_counts = AcademicSkillService.get_approved_evidence_counts_for_user(
                admin_client,
                doc_ids,
                owner_id,
            )
        except Exception as ev_err:
            logger.warning("Could not load permanent academic_skill_evidence counts: %s", str(ev_err))

        return latest_jobs, evidence_counts

    def _fetch_owned_row(self, admin_client, document_id: int, user_id: str) -> Dict[str, Any]:
        """Queries academic_documents strictly scoped by both document_id and user_id."""
        try:
            res = (
                admin_client.table("academic_documents")
                .select("*")
                .eq("document_id", document_id)
                .eq("user_id", user_id)
                .limit(1)
                .execute()
            )
        except Exception as e:
            logger.error(
                "Database error fetching academic document %d for user %s: %s",
                document_id,
                user_id,
                str(e),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve academic document metadata.",
            )

        if not res.data:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Academic document not found.",
            )
        return res.data[0]

    async def upload_academic_document(
        self,
        file: UploadFile,
        user_id: str,
    ) -> AcademicDocumentUploadResponse:
        """
        Reads UploadFile bytes and delegates to `upload_academic_pdf_bytes`.
        """
        file_bytes = await file.read()
        return self.upload_academic_pdf_bytes(
            file_bytes=file_bytes,
            raw_filename=file.filename,
            content_type=file.content_type,
            user_id=user_id,
        )

    def upload_academic_pdf_bytes(
        self,
        file_bytes: bytes,
        raw_filename: Optional[str],
        content_type: Optional[str],
        user_id: str,
    ) -> AcademicDocumentUploadResponse:
        """
        Validates, extracts page count via shared PyMuPDF engine, uploads PDF bytes
        to private `Academic_Docs` bucket, and registers metadata in `academic_documents`.
        Rolls back the Storage object if database insertion fails.
        """
        owner_id = self._validate_user_uuid(user_id)

        # 1. File extension validation
        original_filename = self._normalize_original_filename(raw_filename)

        # 2. MIME type validation
        norm_content_type = (content_type or "").strip().lower()
        if norm_content_type and norm_content_type not in ALLOWED_PDF_MIME_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid MIME type. Expected 'application/pdf'.",
            )

        # 3. File size validation (0 < size <= 5 MiB)
        file_size = len(file_bytes) if file_bytes else 0
        if file_size == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="The uploaded PDF file is empty (0 bytes).",
            )

        if file_size > MAX_FILE_SIZE_BYTES:
            size_mb = file_size / (1024 * 1024)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"File size ({size_mb:.2f} MB) exceeds the maximum allowed limit of 5 MB.",
            )

        # 4. Magic header validation
        if not file_bytes.startswith(PDF_MAGIC_NUMBER):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid PDF content. The file does not start with the '%PDF-' header.",
            )

        # 5. Validate PDF integrity, <= 80 pages, and extractable text BEFORE uploading
        extracted_pages = extract_pages_from_bytes(
            file_bytes,
            source_label=f"academic upload ({original_filename})",
        )
        page_count = len(extracted_pages)

        # 6. Build collision-resistant user-scoped storage path
        sanitized_filename = IndustryStorageService.sanitize_filename(original_filename)
        storage_path = f"{owner_id}/{uuid.uuid4().hex}_{sanitized_filename}"

        admin_client = self._get_admin_client()
        storage = admin_client.storage.from_(self.bucket_name)

        # 7. Upload PDF bytes to Academic_Docs (overwrite disabled)
        try:
            storage.upload(
                path=storage_path,
                file=file_bytes,
                file_options={"content-type": "application/pdf", "upsert": "false"},
            )
        except Exception as e:
            err_str = str(e)
            logger.error(
                "Supabase storage upload error in bucket '%s' for user %s path '%s': %s",
                self.bucket_name,
                owner_id,
                storage_path,
                err_str,
            )
            if "duplicate" in err_str.lower() or "already exists" in err_str.lower():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="A document with this storage path already exists.",
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to store academic syllabus PDF. Please try again.",
            )

        # 8. Insert metadata into public.academic_documents (complete extracted text is NOT saved)
        doc_record = {
            "user_id": owner_id,
            "document_name": original_filename,
            "storage_path": storage_path,
            "file_size_bytes": file_size,
            "mime_type": "application/pdf",
            "page_count": page_count,
        }

        try:
            insert_res = admin_client.table("academic_documents").insert(doc_record).execute()
            if not insert_res.data:
                raise RuntimeError("Database insert returned empty result set.")
            created_row = insert_res.data[0]
        except Exception as db_err:
            logger.error(
                "Failed to insert academic_documents row for user %s path '%s': %s",
                owner_id,
                storage_path,
                str(db_err),
            )
            # Roll back uploaded storage object
            try:
                storage.remove([storage_path])
                logger.info(
                    "Rolled back orphaned academic storage object '%s' after DB insert failure.",
                    storage_path,
                )
            except Exception as cleanup_err:
                logger.critical(
                    "ORPHANED_ACADEMIC_STORAGE_OBJECT: Failed to remove '%s' after DB insert error: %s",
                    storage_path,
                    str(cleanup_err),
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to register uploaded academic syllabus.",
            )

        logger.info(
            "AUDIT: User id=%s action=academic_upload document_id=%s path=%s size=%d pages=%d",
            owner_id,
            created_row["document_id"],
            storage_path,
            file_size,
            page_count,
        )

        return AcademicDocumentUploadResponse(
            success=True,
            message=f"Academic syllabus '{original_filename}' uploaded successfully.",
            document=self._to_item(created_row),
        )

    def list_academic_documents(
        self,
        user_id: str,
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> AcademicDocumentListResponse:
        """
        Lists academic documents belonging strictly to the authenticated user,
        ordered newest-first, supporting optional limit/offset with accurate total_count.
        """
        owner_id = self._validate_user_uuid(user_id)
        admin_client = self._get_admin_client()
        safe_offset = max(0, offset)

        try:
            if limit is not None:
                res = (
                    admin_client.table("academic_documents")
                    .select("*", count="exact")
                    .eq("user_id", owner_id)
                    .order("created_at", desc=True)
                    .order("document_id", desc=True)
                    .range(safe_offset, safe_offset + limit - 1)
                    .execute()
                )
                rows = res.data or []
                total_count = res.count if isinstance(getattr(res, "count", None), int) else len(rows)
            else:
                batch_size = 1000
                rows = []
                total_count = None
                curr_offset = safe_offset

                while True:
                    res = (
                        admin_client.table("academic_documents")
                        .select("*", count="exact")
                        .eq("user_id", owner_id)
                        .order("created_at", desc=True)
                        .order("document_id", desc=True)
                        .range(curr_offset, curr_offset + batch_size - 1)
                        .execute()
                    )
                    if total_count is None and isinstance(getattr(res, "count", None), int):
                        total_count = res.count
                    batch = res.data or []
                    rows.extend(batch)
                    if len(batch) < batch_size:
                        break
                    curr_offset += len(batch)

                if total_count is None:
                    total_count = len(rows) if safe_offset == 0 else safe_offset + len(rows)
        except Exception as e:
            logger.error("Error listing academic documents for user %s: %s", owner_id, str(e))
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve academic documents.",
            )

        latest_jobs, evidence_counts = self._load_status_enrichment(admin_client, rows, owner_id)
        return AcademicDocumentListResponse(
            success=True,
            documents=[
                self._to_item(
                    r,
                    latest_job=latest_jobs.get(int(r["document_id"])),
                    approved_evidence_count=evidence_counts.get(int(r["document_id"]), 0),
                )
                for r in rows
            ],
            total_count=total_count,
            limit=limit,
            offset=safe_offset,
        )

    def get_academic_document(
        self,
        document_id: int,
        user_id: str,
    ) -> AcademicDocumentResponse:
        """Retrieves metadata for a single academic document owned by the user."""
        owner_id = self._validate_user_uuid(user_id)
        admin_client = self._get_admin_client()
        row = self._fetch_owned_row(admin_client, document_id, owner_id)
        latest_jobs, evidence_counts = self._load_status_enrichment(admin_client, [row], owner_id)
        doc_id = int(row["document_id"])
        return AcademicDocumentResponse(
            success=True,
            document=self._to_item(
                row,
                latest_job=latest_jobs.get(doc_id),
                approved_evidence_count=evidence_counts.get(doc_id, 0),
            ),
        )

    def delete_academic_document(
        self,
        document_id: int,
        user_id: str,
    ) -> AcademicDocumentDeleteResponse:
        """
        Deletes a user-owned academic document:
        1. Verifies ownership (returns 404 if missing or owned by another user).
        2. Deletes object from Academic_Docs first (preserves DB row on genuine storage failure;
           proceeds to DB cleanup if storage object is already missing).
        3. Deletes DB row scoped by both document_id and user_id.
        """
        owner_id = self._validate_user_uuid(user_id)
        admin_client = self._get_admin_client()

        row = self._fetch_owned_row(admin_client, document_id, owner_id)
        storage_path = str(row["storage_path"])
        storage = admin_client.storage.from_(self.bucket_name)

        # 1. Remove from Storage first
        try:
            storage.remove([storage_path])
        except Exception as storage_err:
            err_lower = str(storage_err).lower()
            if "not found" in err_lower or "404" in err_lower or "no such" in err_lower:
                logger.warning(
                    "Storage object '%s' already missing during deletion of academic document %d; cleaning up DB record.",
                    storage_path,
                    document_id,
                )
            else:
                logger.error(
                    "Storage deletion failed for academic document %d path '%s': %s",
                    document_id,
                    storage_path,
                    str(storage_err),
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="Failed to delete document file from storage. Please try again.",
                )

        # 2. Delete DB metadata scoped by document_id AND user_id
        try:
            (
                admin_client.table("academic_documents")
                .delete()
                .eq("document_id", document_id)
                .eq("user_id", owner_id)
                .execute()
            )
        except Exception as db_err:
            logger.error(
                "Database deletion failed for academic document %d (user %s) after storage removal of '%s': %s",
                document_id,
                owner_id,
                storage_path,
                str(db_err),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to delete academic document record.",
            )

        logger.info(
            "AUDIT: User id=%s action=academic_delete document_id=%d path=%s",
            owner_id,
            document_id,
            storage_path,
        )

        return AcademicDocumentDeleteResponse(
            success=True,
            message="Academic syllabus deleted successfully.",
            document_id=document_id,
        )

    def extract_academic_document_pages(
        self,
        document_id: int,
        user_id: str,
    ) -> List[Dict[str, Any]]:
        """
        Reusable internal service function (for future D3 chunking/embedding):
        1. Verifies academic document ownership (document_id + user_id).
        2. Downloads original PDF bytes from Academic_Docs.
        3. Delegates to shared PyMuPDF engine `extract_pages_from_bytes()`.
        """
        owner_id = self._validate_user_uuid(user_id)
        admin_client = self._get_admin_client()

        row = self._fetch_owned_row(admin_client, document_id, owner_id)
        storage_path = str(row["storage_path"])

        try:
            pdf_bytes = admin_client.storage.from_(self.bucket_name).download(storage_path)
        except Exception as e:
            logger.error(
                "Failed to download academic PDF %d ('%s') from '%s': %s",
                document_id,
                storage_path,
                self.bucket_name,
                str(e),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve academic syllabus file from storage.",
            )

        return extract_pages_from_bytes(
            pdf_bytes,
            source_label=f"academic document {document_id} ({storage_path})",
        )
