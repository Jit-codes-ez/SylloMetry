import hashlib
import logging
import math
import re
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, UploadFile, status
from fastapi.responses import JSONResponse

from app.core.config import settings
from app.core.supabase import get_supabase_admin_client
from app.schemas.admin import SafeAdmin
from app.schemas.industry_documents import PagePreviewItem
from app.schemas.job_descriptions import (
    JobDescriptionDeleteResponse,
    JobDescriptionDownloadResponse,
    JobDescriptionItem,
    JobDescriptionListResponse,
    JobDescriptionTextPreviewResponse,
    JobDescriptionUploadResponse,
)
from app.services.industry_storage_service import (
    IndustryStorageService,
    MAX_FILE_SIZE_BYTES,
    PDF_MAGIC_NUMBER,
)
from app.services.pdf_extraction_service import extract_pages_from_bytes

logger = logging.getLogger("app.services.job_description")

JD_STORAGE_FOLDER = "job_description"
JD_METADATA_MAX_LENGTH = 255
ALLOWED_PDF_MIME_TYPES = (
    "application/pdf",
    "application/x-pdf",
    "binary/octet-stream",
)


class FilenameMetadataValidationError(HTTPException):
    """Structured HTTP 400 error for JD filename metadata parsing failures."""

    def __init__(self, detail: str, error_code: str):
        super().__init__(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
        self.error_code = error_code


class JobDescriptionService:
    """
    Manages dedicated Job Description storage (under `Industry_Docs/job_description/`)
    and database operations against `public.job_descriptions`.

    Completely decoupled from `public.industry_documents` and `public.skill_evidence`.
    """

    def __init__(self):
        self.bucket_name = settings.SUPABASE_INDUSTRY_BUCKET

    def _get_admin_client(self):
        admin_client = get_supabase_admin_client()
        if not admin_client:
            logger.error("Supabase admin client unavailable for job description operations.")
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Document storage service is temporarily unavailable.",
            )
        return admin_client

    @staticmethod
    def normalize_employer_name(name: str) -> str:
        """Collapses whitespace and lowercases employer name for duplicate matching."""
        return " ".join((name or "").strip().split()).lower()

    @staticmethod
    def parse_job_description_filename(raw_filename: Optional[str]) -> Tuple[str, str, str]:
        """
        Parses `Company Name--Job Title.pdf` from the uploaded filename.

        Returns `(employer_name, job_title, original_filename)`.
        Raises `FilenameMetadataValidationError` (HTTP 400) for invalid extensions,
        missing/extra `--` delimiters, blank parts, or values > 255 characters.
        """
        clean_base = (raw_filename or "").replace("\\", "/").split("/")[-1].strip()
        if not clean_base or not clean_base.lower().endswith(".pdf"):
            raise FilenameMetadataValidationError(
                detail="Invalid file extension. Please upload a PDF file.",
                error_code="INVALID_PDF_EXTENSION",
            )

        stem = re.sub(r"(?i)\.pdf$", "", clean_base)
        delimiter_count = stem.count("--")
        if delimiter_count == 0:
            raise FilenameMetadataValidationError(
                detail=(
                    "Unable to extract employer name and job title. "
                    "Filename must follow: Company Name--Job Title.pdf"
                ),
                error_code="MISSING_DELIMITER",
            )
        if delimiter_count > 1:
            raise FilenameMetadataValidationError(
                detail='Invalid filename: only one "--" separator is allowed.',
                error_code="MULTIPLE_DELIMITERS",
            )

        raw_employer, raw_title = stem.split("--", 1)
        employer_name = raw_employer.strip()
        job_title = raw_title.strip()

        if not employer_name:
            raise FilenameMetadataValidationError(
                detail="Employer name is missing from the filename. Expected: Company Name--Job Title.pdf",
                error_code="MISSING_EMPLOYER_NAME",
            )
        if not job_title:
            raise FilenameMetadataValidationError(
                detail="Job title is missing from the filename. Expected: Company Name--Job Title.pdf",
                error_code="MISSING_JOB_TITLE",
            )

        if len(employer_name) > JD_METADATA_MAX_LENGTH or len(job_title) > JD_METADATA_MAX_LENGTH:
            raise FilenameMetadataValidationError(
                detail="Employer name and job title must each be no longer than 255 characters.",
                error_code="METADATA_TOO_LONG",
            )

        # Preserve original filename verbatim when it fits VARCHAR(255); safely cap stem only if > 255.
        original_filename = clean_base
        if len(original_filename) > JD_METADATA_MAX_LENGTH:
            clean_stem = re.sub(r"(?i)\.pdf$", "", clean_base).strip()
            max_stem = JD_METADATA_MAX_LENGTH - 4
            capped_stem = clean_stem[:max_stem].rstrip("._- ") or "job_description"
            original_filename = f"{capped_stem}.pdf"

        return employer_name, job_title, original_filename

    @staticmethod
    def _validate_positive_id(job_description_id: int) -> int:
        if not isinstance(job_description_id, int) or job_description_id <= 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid job_description_id. Must be a positive integer.",
            )
        return job_description_id

    @staticmethod
    def _validate_jd_storage_path(storage_path: Optional[str], job_description_id: int) -> str:
        """Verifies storage_path strictly targets `job_description/{filename}` inside `Industry_Docs`."""
        clean_path = (storage_path or "").strip()
        if (
            not clean_path
            or ".." in clean_path
            or "\\" in clean_path
            or not clean_path.startswith(f"{JD_STORAGE_FOLDER}/")
            or len(clean_path) <= len(JD_STORAGE_FOLDER) + 1
        ):
            logger.error(
                "Invalid JD storage_path '%s' for job_description_id=%d.",
                clean_path,
                job_description_id,
            )
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid job description storage path.",
            )
        return clean_path

    def get_job_description_item(self, job_description_id: int) -> JobDescriptionItem:
        """Retrieves and validates a Job Description metadata record from `public.job_descriptions`."""
        admin_client = self._get_admin_client()
        row = self._fetch_jd_row(admin_client, job_description_id)
        item = self._to_item(row)
        self._validate_jd_storage_path(item.storage_path, item.job_description_id)
        return item

    def extract_jd_pages(self, job_description_id: int) -> List[Dict[str, Any]]:
        """
        Retrieves the original Job Description PDF bytes from `Industry_Docs/job_description/`
        using `public.job_descriptions` metadata and delegates extraction to `extract_pages_from_bytes()`.
        Never queries `industry_documents`.
        """
        admin_client = self._get_admin_client()
        row = self._fetch_jd_row(admin_client, job_description_id)
        item = self._to_item(row)
        clean_path = self._validate_jd_storage_path(item.storage_path, item.job_description_id)

        try:
            pdf_bytes = admin_client.storage.from_(self.bucket_name).download(clean_path)
        except Exception as e:
            logger.error(
                "Failed to download JD PDF '%s' from bucket '%s': %s",
                clean_path,
                self.bucket_name,
                str(e),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve job description file from storage.",
            )

        if not pdf_bytes:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Downloaded job description PDF is empty.",
            )

        return extract_pages_from_bytes(
            pdf_bytes,
            source_label=f"job_description {item.job_description_id} ({clean_path})",
        )

    def get_text_preview(
        self,
        job_description_id: int,
        page: Optional[int] = None,
    ) -> JobDescriptionTextPreviewResponse:
        """
        Extracts clean page-wise text and page numbers for a stored Job Description PDF
        without calling any LLM.
        """
        item = self.get_job_description_item(job_description_id)
        pages_data = self.extract_jd_pages(job_description_id)
        total_pages = len(pages_data)

        single_page_item: Optional[PagePreviewItem] = None
        if page is not None:
            if page < 1 or page > total_pages:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Invalid page number {page}. Document has {total_pages} pages.",
                )
            target = pages_data[page - 1]
            single_page_item = PagePreviewItem(
                page_number=target["page_number"],
                char_count=target["char_count"],
                snippet=target["snippet"],
                low_text=target["low_text"],
                page_text=target["text"],
            )

        page_items = [
            PagePreviewItem(
                page_number=p["page_number"],
                char_count=p["char_count"],
                snippet=p["snippet"],
                low_text=p["low_text"],
                page_text=p["text"],
            )
            for p in pages_data
        ]

        return JobDescriptionTextPreviewResponse(
            success=True,
            job_description_id=item.job_description_id,
            employer_name=item.employer_name,
            job_title=item.job_title,
            original_filename=item.original_filename,
            storage_path=item.storage_path,
            total_pages=total_pages,
            pages=page_items,
            single_page=single_page_item,
        )

    @staticmethod
    def _to_item(
        row: Dict[str, Any],
        upload_date: Optional[str] = None,
        knowledge_base_chunk_count: Optional[int] = None,
    ) -> JobDescriptionItem:
        return JobDescriptionItem(
            job_description_id=int(row["job_description_id"]),
            employer_name=str(row["employer_name"]),
            job_title=str(row["job_title"]),
            storage_path=str(row["storage_path"]),
            original_filename=str(row["original_filename"]),
            file_size=int(row["file_size"]),
            content_hash=str(row["content_hash"]),
            upload_date=upload_date if upload_date is not None else row.get("upload_date"),
            knowledge_base_chunk_count=knowledge_base_chunk_count,
        )

    def _get_storage_upload_dates_map(self, admin_client) -> Dict[str, str]:
        """
        Fetches paginated object metadata from `Industry_Docs/job_description/` and maps
        `storage_path -> created_at/updated_at` without modifying the 7-column DB table.
        """
        try:
            storage = admin_client.storage.from_(self.bucket_name)
            raw_items = IndustryStorageService().list_category_objects(storage, JD_STORAGE_FOLDER)
            date_map: Dict[str, str] = {}
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                name = raw.get("name")
                created_at = raw.get("created_at") or raw.get("updated_at")
                if name and created_at:
                    date_map[f"{JD_STORAGE_FOLDER}/{name}"] = str(created_at)
            return date_map
        except Exception as e:
            logger.warning("Could not fetch JD Storage upload timestamps: %s", str(e))
            return {}

    def _fetch_jd_row(self, admin_client, job_description_id: int) -> Dict[str, Any]:
        jd_id = self._validate_positive_id(job_description_id)
        try:
            res = (
                admin_client.table("job_descriptions")
                .select("*")
                .eq("job_description_id", jd_id)
                .limit(1)
                .execute()
            )
        except Exception as e:
            logger.error("Database error fetching job_description %d: %s", jd_id, str(e))
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve job description metadata.",
            )

        if not res.data:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Job description with ID {jd_id} not found.",
            )
        return res.data[0]

    def _find_same_employer_duplicates(
        self,
        admin_client,
        content_hash: str,
        employer_name: str,
    ) -> List[JobDescriptionItem]:
        """
        Queries rows matching the SHA-256 content_hash and compares normalized
        employer_name values in Python so spacing/case differences are caught
        without requiring a schema change or global UNIQUE index on content_hash.
        """
        norm_target = self.normalize_employer_name(employer_name)
        try:
            res = (
                admin_client.table("job_descriptions")
                .select("*")
                .eq("content_hash", content_hash)
                .order("job_description_id", desc=True)
                .execute()
            )
        except Exception as e:
            logger.error("Database error checking JD duplicate content_hash: %s", str(e))
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to verify duplicate job descriptions.",
            )

        duplicates: List[JobDescriptionItem] = []
        for row in res.data or []:
            if self.normalize_employer_name(row.get("employer_name", "")) == norm_target:
                duplicates.append(self._to_item(row))
        return duplicates

    async def upload_job_description(
        self,
        file: UploadFile,
        confirm_duplicate: bool,
        current_admin: SafeAdmin,
    ):
        """Reads uploaded file bytes and delegates to `upload_job_description_bytes`."""
        file_bytes = await file.read()
        return self.upload_job_description_bytes(
            file_bytes=file_bytes,
            raw_filename=file.filename,
            content_type=file.content_type,
            confirm_duplicate=confirm_duplicate,
            current_admin=current_admin,
        )

    def upload_job_description_bytes(
        self,
        file_bytes: bytes,
        raw_filename: Optional[str],
        content_type: Optional[str],
        confirm_duplicate: bool,
        current_admin: SafeAdmin,
    ):
        """
        Extracts & validates `employer_name` and `job_title` from the uploaded filename
        (`Company Name--Job Title.pdf`), validates PDF bytes (5 MiB, magic header, PyMuPDF
        80-page and extractable-text checks), computes SHA-256 content_hash, checks
        same-employer duplicates, uploads to `Industry_Docs/job_description/{uuid4}_{sanitized}.pdf`
        with upsert=false, and inserts metadata into `public.job_descriptions` with Storage rollback
        on database failure.
        """
        try:
            clean_employer, clean_title, original_filename = self.parse_job_description_filename(
                raw_filename
            )
        except FilenameMetadataValidationError as exc:
            return JSONResponse(
                status_code=status.HTTP_400_BAD_REQUEST,
                content={
                    "detail": exc.detail,
                    "error_type": "filename_validation",
                    "error_code": exc.error_code,
                },
            )
        except Exception:
            logger.exception("Unexpected error while parsing Job Description filename metadata.")
            return JSONResponse(
                status_code=status.HTTP_400_BAD_REQUEST,
                content={
                    "detail": (
                        "Unable to extract Job Description metadata from this filename. "
                        "Expected format: Company Name--Job Title.pdf"
                    ),
                    "error_type": "filename_validation",
                    "error_code": "UNEXPECTED_FILENAME_PARSE_ERROR",
                },
            )

        # Validate MIME type
        norm_content_type = (content_type or "").strip().lower()
        if norm_content_type and norm_content_type not in ALLOWED_PDF_MIME_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid MIME type '{norm_content_type}'. Expected 'application/pdf'.",
            )

        # Validate file size (0 < size <= 5 MiB)
        file_size = len(file_bytes) if file_bytes else 0
        if file_size == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"The uploaded PDF file '{original_filename}' is empty (0 bytes).",
            )

        if file_size > MAX_FILE_SIZE_BYTES:
            size_mb = file_size / (1024 * 1024)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"File '{original_filename}' size ({size_mb:.2f} MB) exceeds maximum allowed limit of 5 MB.",
            )

        # Validate PDF magic header
        if not file_bytes.startswith(PDF_MAGIC_NUMBER):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid PDF content for '{original_filename}'. The file does not start with '%PDF-'.",
            )

        # Validate PDF integrity, <= 80 pages, and non-zero extractable text BEFORE uploading
        extract_pages_from_bytes(
            file_bytes,
            source_label=f"job description upload ({original_filename})",
        )

        # Compute deterministic SHA-256 hash of original PDF bytes
        content_hash = hashlib.sha256(file_bytes).hexdigest()

        admin_client = self._get_admin_client()

        # Check for possible duplicate (same content_hash + same normalized employer)
        if not confirm_duplicate:
            existing_duplicates = self._find_same_employer_duplicates(
                admin_client=admin_client,
                content_hash=content_hash,
                employer_name=clean_employer,
            )
            if existing_duplicates:
                payload = JobDescriptionUploadResponse(
                    success=False,
                    message=(
                        f"A matching PDF for employer '{clean_employer}' already exists "
                        f"(ID: {existing_duplicates[0].job_description_id}). "
                        "Would you still like to upload another copy?"
                    ),
                    duplicate_warning=True,
                    job_description=None,
                    existing_duplicates=existing_duplicates,
                )
                return JSONResponse(
                    status_code=status.HTTP_409_CONFLICT,
                    content={
                        **payload.model_dump(),
                        "detail": payload.message,
                    },
                )

        # Construct Storage path inside existing Industry_Docs bucket under job_description/
        sanitized_filename = IndustryStorageService.sanitize_filename(original_filename)
        storage_path = f"{JD_STORAGE_FOLDER}/{uuid.uuid4().hex}_{sanitized_filename}"
        storage = admin_client.storage.from_(self.bucket_name)

        try:
            storage.upload(
                path=storage_path,
                file=file_bytes,
                file_options={"content-type": "application/pdf", "upsert": "false"},
            )
        except Exception as e:
            err_str = str(e)
            logger.error("Supabase storage upload error for JD path '%s': %s", storage_path, err_str)
            if "duplicate" in err_str.lower() or "already exists" in err_str.lower():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"A file with path '{storage_path}' already exists in storage.",
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to store job description PDF. Please try again.",
            )

        # Insert exactly the 7-column table fields (PK generated by DB)
        jd_record = {
            "employer_name": clean_employer,
            "job_title": clean_title,
            "storage_path": storage_path,
            "original_filename": original_filename,
            "file_size": file_size,
            "content_hash": content_hash,
        }

        try:
            insert_res = admin_client.table("job_descriptions").insert(jd_record).execute()
            if not insert_res.data:
                raise RuntimeError("Database insert returned empty result set.")
            created_row = insert_res.data[0]
        except Exception as db_err:
            logger.error(
                "Database insert failed for job_description path '%s': %s",
                storage_path,
                str(db_err),
            )
            try:
                storage.remove([storage_path])
                logger.info(
                    "Rolled back orphaned JD storage object '%s' after DB insert failure.",
                    storage_path,
                )
            except Exception as cleanup_err:
                logger.critical(
                    "ORPHANED_JD_STORAGE_OBJECT: Failed to remove '%s' after DB insert failure: %s",
                    storage_path,
                    str(cleanup_err),
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to register job description metadata.",
            )

        item = self._to_item(created_row, upload_date=datetime.now(timezone.utc).isoformat())
        logger.info(
            "AUDIT: Admin id=%s email=%s action=jd_upload job_description_id=%d path=%s size=%d hash=%s",
            current_admin.id,
            current_admin.email,
            item.job_description_id,
            storage_path,
            file_size,
            content_hash,
        )

        return JobDescriptionUploadResponse(
            success=True,
            message=f"Job description '{original_filename}' uploaded and saved successfully.",
            duplicate_warning=False,
            job_description=item,
            existing_duplicates=[],
        )

    def _get_total_jd_size_bytes(self, admin_client: Any) -> int:
        """
        Calculates total combined `file_size` across all records in `public.job_descriptions`,
        independent of active pagination or search filters.
        """
        total_bytes = 0
        page_size = 1000
        offset = 0
        seen_ids: set[int] = set()

        while True:
            query = admin_client.table("job_descriptions").select("job_description_id, file_size")
            if hasattr(query, "order"):
                query = query.order("job_description_id")
            if hasattr(query, "range"):
                res = query.range(offset, offset + page_size - 1).execute()
                batch = res.data or []
                added = 0
                for row in batch:
                    jd_id = row.get("job_description_id")
                    if jd_id is not None:
                        if jd_id in seen_ids:
                            continue
                        seen_ids.add(jd_id)
                    total_bytes += max(0, int(row.get("file_size") or 0))
                    added += 1
                if len(batch) < page_size or added == 0:
                    break
                offset += page_size
            else:
                res = query.execute()
                for row in res.data or []:
                    total_bytes += max(0, int(row.get("file_size") or 0))
                break

        return total_bytes

    def list_job_descriptions(
        self,
        page: int = 1,
        page_size: int = 20,
        search: Optional[str] = None,
    ) -> JobDescriptionListResponse:
        """
        Lists Job Description metadata ordered newest-first (`job_description_id DESC`)
        with page/page_size pagination and optional search across employer_name and job_title.
        """
        admin_client = self._get_admin_client()
        safe_page = max(1, page)
        safe_page_size = max(1, page_size)
        offset = (safe_page - 1) * safe_page_size

        try:
            query = admin_client.table("job_descriptions").select("*", count="exact")

            clean_search = " ".join((search or "").strip().split())
            if clean_search:
                # Escape characters that affect PostgREST filter parsing or LIKE wildcards
                safe_term = re.sub(r'[,()\\"]', " ", clean_search).strip()
                safe_term = safe_term.replace("%", r"\%").replace("_", r"\_")
                if safe_term:
                    query = query.or_(
                        f"employer_name.ilike.%{safe_term}%,job_title.ilike.%{safe_term}%"
                    )

            res = (
                query.order("job_description_id", desc=True)
                .range(offset, offset + safe_page_size - 1)
                .execute()
            )
            rows = res.data or []
            total_count = res.count if isinstance(getattr(res, "count", None), int) else len(rows)
            total_size_bytes = self._get_total_jd_size_bytes(admin_client)
        except Exception as e:
            logger.error("Error listing job descriptions: %s", str(e))
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve job descriptions.",
            )

        total_pages = max(1, math.ceil(total_count / safe_page_size)) if total_count > 0 else 1
        upload_dates_map = self._get_storage_upload_dates_map(admin_client) if rows else {}

        # Fetch stored knowledge_base chunk counts for this page's JDs (no vectors)
        kb_counts_by_jd: Optional[Dict[int, int]] = {} if not rows else None
        if rows:
            try:
                jd_ids = [int(r["job_description_id"]) for r in rows]
                counts: Counter[int] = Counter()
                offset = 0
                page_limit = 1000
                while True:
                    kb_res = (
                        admin_client.table("knowledge_base")
                        .select("job_description_id")
                        .eq("source_type", "job_description")
                        .in_("job_description_id", jd_ids)
                        .range(offset, offset + page_limit - 1)
                        .execute()
                    )
                    batch = kb_res.data or []
                    for row in batch:
                        j_id = row.get("job_description_id")
                        if j_id is not None:
                            counts[int(j_id)] += 1
                    if len(batch) < page_limit:
                        break
                    offset += len(batch)
                kb_counts_by_jd = dict(counts)
            except Exception as e:
                logger.warning("Error fetching knowledge_base counts for JDs: %s", str(e))

        return JobDescriptionListResponse(
            success=True,
            job_descriptions=[
                self._to_item(
                    r,
                    upload_date=upload_dates_map.get(r.get("storage_path", "")),
                    knowledge_base_chunk_count=(
                        kb_counts_by_jd.get(int(r["job_description_id"]), 0)
                        if kb_counts_by_jd is not None
                        else None
                    ),
                )
                for r in rows
            ],
            total_count=total_count,
            total_size_bytes=total_size_bytes,
            page=safe_page,
            page_size=safe_page_size,
            total_pages=total_pages,
        )

    def get_download_url(
        self,
        job_description_id: int,
        current_admin: SafeAdmin,
    ) -> JobDescriptionDownloadResponse:
        """Generates a 60-second temporary signed download URL from private Industry_Docs bucket."""
        admin_client = self._get_admin_client()
        row = self._fetch_jd_row(admin_client, job_description_id)
        item = self._to_item(row)

        storage = admin_client.storage.from_(self.bucket_name)
        try:
            signed_res = storage.create_signed_url(
                path=item.storage_path,
                expires_in=60,
                options={"download": item.original_filename},
            )
        except Exception as e:
            logger.error(
                "Error creating signed download URL for JD %d path '%s': %s",
                item.job_description_id,
                item.storage_path,
                str(e),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to generate secure signed download URL.",
            )

        url = signed_res.get("signedURL") or signed_res.get("signedUrl")
        if not url:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Signed URL generation failed to return a valid URL.",
            )

        logger.info(
            "AUDIT: Admin id=%s email=%s action=jd_download job_description_id=%d path=%s",
            current_admin.id,
            current_admin.email,
            item.job_description_id,
            item.storage_path,
        )

        return JobDescriptionDownloadResponse(
            success=True,
            job_description_id=item.job_description_id,
            signed_url=url,
            storage_path=item.storage_path,
            original_filename=item.original_filename,
            expires_in_seconds=60,
        )

    def delete_job_description(
        self,
        job_description_id: int,
        current_admin: SafeAdmin,
    ) -> JobDescriptionDeleteResponse:
        """
        Deletes a Job Description PDF and its DB metadata safely:
        1. Retrieves record (`404` if missing).
        2. Verifies storage_path strictly targets `job_description/{filename}` (never deletes bucket/QF files).
        3. Removes object from `Industry_Docs` first (preserves DB row on genuine storage failure;
           allows DB cleanup if storage object is already missing).
        4. Deletes row from `public.job_descriptions` (leaving canonical `public.skills` untouched).
        """
        admin_client = self._get_admin_client()
        row = self._fetch_jd_row(admin_client, job_description_id)
        item = self._to_item(row)

        clean_path = self._validate_jd_storage_path(item.storage_path, item.job_description_id)

        storage = admin_client.storage.from_(self.bucket_name)

        # 1. Remove Storage object first
        try:
            storage.remove([clean_path])
        except Exception as storage_err:
            err_lower = str(storage_err).lower()
            if "not found" in err_lower or "404" in err_lower or "no such" in err_lower:
                logger.warning(
                    "JD storage object '%s' already missing during deletion of JD %d; proceeding with DB cleanup.",
                    clean_path,
                    item.job_description_id,
                )
            else:
                logger.error(
                    "Storage deletion failed for JD %d path '%s': %s",
                    item.job_description_id,
                    clean_path,
                    str(storage_err),
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="Failed to delete job description PDF from storage. Please try again.",
                )

        # 2. Delete DB record from public.job_descriptions (relies on FK cascade for child evidence)
        try:
            (
                admin_client.table("job_descriptions")
                .delete()
                .eq("job_description_id", item.job_description_id)
                .execute()
            )
        except Exception as db_err:
            err_str = str(db_err)
            logger.error(
                "Database deletion failed for JD %d after storage removal of '%s': %s",
                item.job_description_id,
                clean_path,
                err_str,
            )
            if "23503" in err_str or "foreign key" in err_str.lower():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=(
                        "Cannot delete job description metadata because dependent skill evidence "
                        "records block deletion (FK constraint is not ON DELETE CASCADE)."
                    ),
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to delete job description metadata.",
            )

        logger.info(
            "AUDIT: Admin id=%s email=%s action=jd_delete job_description_id=%d path=%s",
            current_admin.id,
            current_admin.email,
            item.job_description_id,
            clean_path,
        )

        return JobDescriptionDeleteResponse(
            success=True,
            message="Job description deleted successfully.",
            job_description_id=item.job_description_id,
            storage_path=clean_path,
        )
