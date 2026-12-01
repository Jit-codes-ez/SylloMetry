import asyncio
import logging
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import List, Optional
from fastapi import HTTPException, UploadFile, status

from app.core.config import settings
from app.core.supabase import get_supabase_admin_client
from app.schemas.admin import SafeAdmin
from app.schemas.industry_files import (
    ALLOWED_INDUSTRY_CATEGORIES,
    IndustryBatchUploadItemResult,
    IndustryBatchUploadResponse,
    IndustryFileDeleteResponse,
    IndustryFileDownloadResponse,
    IndustryFileItem,
    IndustryFileListResponse,
    IndustryFileUploadResponse,
)

logger = logging.getLogger("app.services.industry_storage")

# Maximum allowed file size: 5 MB (5 * 1024 * 1024 bytes)
MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024
PDF_MAGIC_NUMBER = b"%PDF-"


class IndustryStorageService:
    """
    Manages private Supabase Storage operations for industry PDF documents.
    All operations use the service-role client and enforce admin authorization,
    category allowlisting, file validation, path safety, and structured audit logging.
    """

    def __init__(self):
        self.bucket_name = settings.SUPABASE_INDUSTRY_BUCKET

    def _get_storage(self):
        """Returns the private bucket storage client using service-role credentials."""
        admin_client = get_supabase_admin_client()
        if not admin_client:
            logger.error("Supabase admin client unavailable for storage operations.")
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Backend storage configuration error. Admin client unavailable.",
            )
        return admin_client.storage.from_(self.bucket_name)

    @staticmethod
    def sanitize_filename(filename: str, max_length: int = 100) -> str:
        """
        Sanitizes original filename keeping only letters, digits, dots, hyphens, and underscores.
        Replaces any other character with an underscore, limits length, strips repeated .pdf,
        and guarantees exactly one .pdf extension.
        """
        base = Path(filename).name
        # Strip any repeated .pdf extensions at the end first (e.g. file.pdf.pdf -> file)
        stem = re.sub(r"(?i)(\.pdf)+$", "", base).strip("._-")
        # Keep letters, digits, dots, hyphens, underscores; replace everything else with '_'
        sanitized = re.sub(r"[^a-zA-Z0-9._-]", "_", stem)
        # Collapse repeated underscores
        sanitized = re.sub(r"_+", "_", sanitized).strip("._-")

        if not sanitized:
            sanitized = "industry_document"

        # Truncate length while preserving room for .pdf extension (4 chars)
        max_stem_length = max_length - 4
        if len(sanitized) > max_stem_length:
            sanitized = sanitized[:max_stem_length].rstrip("._-")

        return f"{sanitized}.pdf"

    @staticmethod
    def extract_display_name(filename: str) -> str:
        """
        Extracts original display filename by stripping the {uuid}_ prefix
        and ensures no duplicate .pdf extensions.
        """
        parts = filename.split("_", 1)
        name = parts[1] if len(parts) > 1 and parts[1] else filename
        stem = re.sub(r"(?i)(\.pdf)+$", "", name).strip("._-")
        return f"{stem}.pdf" if stem else "document.pdf"

    @staticmethod
    def validate_storage_path(storage_path: str) -> tuple[str, str]:
        """
        Validates that storage_path:
        - Does not contain path traversal (..)
        - Does not contain leading or back slashes
        - Exactly matches {category}/{filename} where category is in allowlist
        - Filename ends with .pdf
        Returns (category, filename).
        """
        if not storage_path or not isinstance(storage_path, str):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Storage path is required.",
            )

        clean_path = storage_path.strip()

        # Reject path traversal, leading slashes, and Windows path separators
        if ".." in clean_path or clean_path.startswith("/") or clean_path.startswith("\\") or "\\" in clean_path:
            logger.warning("Rejected suspicious storage path traversal attempt: %s", clean_path)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid storage path format.",
            )

        parts = clean_path.split("/")
        if len(parts) != 2:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Storage path must be in {category}/{filename} format.",
            )

        category, filename = parts[0], parts[1]

        if category not in ALLOWED_INDUSTRY_CATEGORIES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid category '{category}'. Must be one of: {', '.join(ALLOWED_INDUSTRY_CATEGORIES)}.",
            )

        if not filename.lower().endswith(".pdf") or len(filename) <= 4:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Target file in storage path must be a .pdf document.",
            )

        return category, filename

    async def upload_single_pdf(
        self,
        file_bytes: bytes,
        raw_filename: str,
        content_type: str,
        category: str,
        current_admin: SafeAdmin,
    ) -> IndustryFileUploadResponse:
        """
        Validates, uploads, and registers a single industry PDF document.
        - Strict validation: category, .pdf extension, MIME type, size <= 5 MB, %PDF- magic signature.
        - Uploads to private Supabase Storage bucket with unique collision-resistant path and overwrite disabled.
        - Transactionally registers in public.industry_documents.
        - Rolls back and deletes storage object if database insertion fails (orphaned object cleanup).
        """
        # 1. Category validation
        category = category.strip().lower() if category else ""
        if category not in ALLOWED_INDUSTRY_CATEGORIES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid category '{category}'. Must be one of: {', '.join(ALLOWED_INDUSTRY_CATEGORIES)}.",
            )

        # 2. Extension validation
        clean_name = (raw_filename or "uploaded_document.pdf").strip()
        if not clean_name.lower().endswith(".pdf"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid file format for '{clean_name}'. Only PDF files (.pdf) are allowed.",
            )

        # Normalize original filename to strip any duplicate .pdf extensions
        clean_base = Path(clean_name).name
        clean_stem = re.sub(r"(?i)(\.pdf)+$", "", clean_base).strip()
        if not clean_stem:
            clean_stem = "uploaded_document"
        original_filename = f"{clean_stem}.pdf"

        # 3. MIME type validation
        norm_content_type = (content_type or "").strip().lower()
        if norm_content_type and norm_content_type not in ("application/pdf", "application/x-pdf", "binary/octet-stream"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid MIME type '{norm_content_type}' for '{original_filename}'. Expected 'application/pdf'.",
            )

        # 4. Read content & validate size (5 MB limit)
        file_size = len(file_bytes)

        if file_size == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"The uploaded file '{original_filename}' is empty (0 bytes).",
            )

        if file_size > MAX_FILE_SIZE_BYTES:
            size_mb = file_size / (1024 * 1024)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"File '{original_filename}' size ({size_mb:.2f} MB) exceeds maximum allowed limit of 5 MB.",
            )

        # 5. Magic signature validation
        if not file_bytes.startswith(PDF_MAGIC_NUMBER):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid PDF content for '{original_filename}'. The file does not start with the '%PDF-' magic header.",
            )

        # 6. Sanitize filename & generate unique collision-resistant object path
        sanitized_display_name = self.sanitize_filename(original_filename)
        unique_id = uuid.uuid4().hex
        object_filename = f"{unique_id}_{sanitized_display_name}"
        storage_path = f"{category}/{object_filename}"

        # 7. Upload to Supabase Storage with overwrite disabled
        storage = self._get_storage()
        try:
            storage.upload(
                path=storage_path,
                file=file_bytes,
                file_options={"content-type": "application/pdf", "upsert": "false"},
            )
        except Exception as e:
            err_str = str(e)
            logger.error("Supabase storage upload error for path '%s': %s", storage_path, err_str)
            if "Duplicate" in err_str or "already exists" in err_str:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"A file with path '{storage_path}' already exists in storage.",
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to upload document '{original_filename}' to storage: {err_str}",
            )

        now_iso = datetime.utcnow().isoformat() + "Z"

        # Structured audit log
        logger.info(
            "AUDIT: Admin id=%s email=%s action=upload path=%s size=%d timestamp=%s",
            current_admin.id,
            current_admin.email,
            storage_path,
            file_size,
            now_iso,
        )

        item = IndustryFileItem(
            storage_path=storage_path,
            display_name=sanitized_display_name,
            category=category,
            size_bytes=file_size,
            upload_date=now_iso,
            content_type="application/pdf",
        )

        # 8. Automatic Registration in public.industry_documents
        admin_client = get_supabase_admin_client()
        if not admin_client:
            try:
                storage.remove([storage_path])
                logger.info("Cleaned up storage object '%s' because database client was unavailable.", storage_path)
            except Exception as cleanup_err:
                logger.critical(
                    "ORPHANED_STORAGE_OBJECT: Failed to clean up storage object '%s' after DB client failure: %s",
                    storage_path,
                    str(cleanup_err),
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Database client unavailable to register document.",
            )

        doc_record = {
            "document_name": original_filename[:255],
            "document_type": category,
            "storage_path": storage_path,
        }

        try:
            insert_res = admin_client.table("industry_documents").insert(doc_record).execute()
            if not insert_res.data:
                raise RuntimeError("Database insert returned empty result set.")
            created_doc = insert_res.data[0]
            document_id = created_doc["document_id"]
        except Exception as db_err:
            db_err_str = str(db_err)
            logger.error("Failed to insert industry_documents record for path '%s': %s", storage_path, db_err_str)
            # Attempt rollback by deleting the uploaded file from Supabase storage
            try:
                storage.remove([storage_path])
                logger.info("Cleaned up orphaned storage object '%s' after DB insert failure.", storage_path)
            except Exception as cleanup_err:
                logger.critical(
                    "ORPHANED_STORAGE_OBJECT: Failed to delete uploaded storage object '%s' after DB insert error. Cleanup error: %s",
                    storage_path,
                    str(cleanup_err),
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=f"Database insertion failed and storage cleanup failed. Orphaned object at '{storage_path}'. DB Error: {db_err_str}",
                )

            if "duplicate" in db_err_str.lower() or "unique" in db_err_str.lower() or "23505" in db_err_str:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"A document with storage path '{storage_path}' is already registered.",
                )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to register document in database: {db_err_str}",
            )

        logger.info(
            "AUDIT: Admin id=%s email=%s action=upload_and_register document_id=%s path=%s",
            current_admin.id,
            current_admin.email,
            document_id,
            storage_path,
        )

        return IndustryFileUploadResponse(
            success=True,
            message=f"Document '{original_filename}' uploaded and registered successfully.",
            document_id=document_id,
            document_name=original_filename,
            document_type=category,
            storage_path=storage_path,
            file=item,
        )

    async def upload_industry_file(
        self,
        file: UploadFile,
        category: str,
        current_admin: SafeAdmin,
    ) -> IndustryFileUploadResponse:
        """
        Uploads a single industry PDF to Supabase Storage and registers it in industry_documents.
        Preserves backward compatibility for single-file upload workflows.
        """
        file_bytes = await file.read()
        return await self.upload_single_pdf(
            file_bytes=file_bytes,
            raw_filename=file.filename or "uploaded_document.pdf",
            content_type=file.content_type or "application/pdf",
            category=category,
            current_admin=current_admin,
        )

    async def upload_industry_files_batch(
        self,
        files: List[UploadFile],
        category: str,
        current_admin: SafeAdmin,
    ) -> IndustryBatchUploadResponse:
        """
        Uploads multiple industry PDF files to Supabase Storage with bounded concurrency.
        - Validates every file independently (size <= 5 MB, .pdf, %PDF- magic signature).
        - Prevents duplicate files within the same batch.
        - One file's failure does not discard or abort other valid files.
        - Manages bounded concurrency (max 3 parallel uploads).
        - Returns structured per-file results identifying successes and failures.
        """
        # Validate category first
        category_clean = category.strip().lower() if category else ""
        if category_clean not in ALLOWED_INDUSTRY_CATEGORIES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid category '{category}'. Must be one of: {', '.join(ALLOWED_INDUSTRY_CATEGORIES)}.",
            )

        if not files:
            return IndustryBatchUploadResponse(
                success=True,
                message="No files provided in batch upload.",
                total_files=0,
                successful_count=0,
                failed_count=0,
                results=[],
            )

        # 1. Read all file payloads and detect duplicate files within the batch
        file_payloads = []
        seen_filenames = set()
        duplicate_flags = []

        for f in files:
            f_name = (f.filename or "uploaded_document.pdf").strip()
            f_bytes = await f.read()
            f_type = f.content_type or "application/pdf"

            norm_name = f_name.lower()
            if norm_name in seen_filenames:
                duplicate_flags.append(True)
            else:
                seen_filenames.add(norm_name)
                duplicate_flags.append(False)

            file_payloads.append((f_bytes, f_name, f_type))

        # 2. Process uploads with bounded concurrency (3 concurrent uploads max)
        semaphore = asyncio.Semaphore(3)

        async def _upload_task(f_bytes: bytes, f_name: str, f_type: str, is_dup: bool) -> IndustryBatchUploadItemResult:
            if is_dup:
                return IndustryBatchUploadItemResult(
                    success=False,
                    filename=f_name,
                    error=f"Duplicate file '{f_name}' rejected within the same upload batch.",
                )

            async with semaphore:
                try:
                    res = await self.upload_single_pdf(
                        file_bytes=f_bytes,
                        raw_filename=f_name,
                        content_type=f_type,
                        category=category_clean,
                        current_admin=current_admin,
                    )
                    return IndustryBatchUploadItemResult(
                        success=True,
                        filename=f_name,
                        document_id=res.document_id,
                        document_name=res.document_name,
                        document_type=res.document_type,
                        storage_path=res.storage_path,
                        size_bytes=res.file.size_bytes if res.file else len(f_bytes),
                        file=res.file,
                    )
                except HTTPException as he:
                    return IndustryBatchUploadItemResult(
                        success=False,
                        filename=f_name,
                        error=he.detail,
                    )
                except Exception as exc:
                    logger.exception("Unexpected error uploading batch file '%s': %s", f_name, str(exc))
                    return IndustryBatchUploadItemResult(
                        success=False,
                        filename=f_name,
                        error=str(exc),
                    )

        tasks = [
            _upload_task(payload[0], payload[1], payload[2], duplicate_flags[i])
            for i, payload in enumerate(file_payloads)
        ]

        results = await asyncio.gather(*tasks)

        successful_count = sum(1 for r in results if r.success)
        failed_count = sum(1 for r in results if not r.success)
        all_success = failed_count == 0

        summary_msg = (
            f"Successfully uploaded all {successful_count} documents."
            if all_success
            else f"Uploaded {successful_count} of {len(results)} documents ({failed_count} failed)."
        )

        return IndustryBatchUploadResponse(
            success=all_success,
            message=summary_msg,
            total_files=len(results),
            successful_count=successful_count,
            failed_count=failed_count,
            results=list(results),
        )

    # Batch size per Supabase Storage list API call (matches storage3 default page size)
    STORAGE_LIST_BATCH_SIZE = 100

    def list_category_objects(self, storage, prefix: str) -> List[dict]:
        """
        Retrieves all raw object metadata entries under a storage prefix by
        automatically paginating through Supabase Storage using limit/offset
        until all pages are exhausted. Raises HTTPException if any page request fails.
        """
        collected: List[dict] = []
        seen_keys: set[str] = set()
        page_offset = 0

        while True:
            try:
                raw_items = storage.list(
                    prefix,
                    options={
                        "limit": self.STORAGE_LIST_BATCH_SIZE,
                        "offset": page_offset,
                        "sortBy": {"column": "name", "order": "asc"},
                    },
                )
            except Exception as e:
                logger.error(
                    "Supabase storage list error for category '%s' at offset %d: %s",
                    prefix,
                    page_offset,
                    str(e),
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=f"Failed to list files from storage for category '{prefix}': {str(e)}",
                )

            if raw_items is None:
                raw_items = []
            if not isinstance(raw_items, list):
                logger.error(
                    "Unexpected Supabase storage list response type (%s) for category '%s' at offset %d.",
                    type(raw_items).__name__,
                    prefix,
                    page_offset,
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=f"Unexpected storage listing response for category '{prefix}'.",
                )

            if len(raw_items) == 0:
                break

            new_items_in_page = 0
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                item_key = str(raw.get("name") or raw.get("id") or "")
                if item_key and item_key in seen_keys:
                    continue
                if item_key:
                    seen_keys.add(item_key)
                collected.append(raw)
                new_items_in_page += 1

            # Prevent infinite pagination loops if storage backend ignores offset
            if new_items_in_page == 0:
                logger.warning(
                    "Pagination stopped for category '%s' at offset %d: page returned no unseen objects.",
                    prefix,
                    page_offset,
                )
                break

            if len(raw_items) < self.STORAGE_LIST_BATCH_SIZE:
                break

            page_offset += len(raw_items)

        return collected

    def list_industry_files(
        self,
        category: Optional[str] = None,
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> IndustryFileListResponse:
        """
        Lists all stored industry files, optionally filtered by category, sorted newest-first.
        Automatically paginates each category folder in Supabase Storage so no files are
        truncated at the SDK's 100-item default limit. Calculates accurate total_count and
        total_size_bytes across all matching files.
        """
        storage = self._get_storage()

        if category:
            cat_clean = category.strip().lower()
            if cat_clean not in ALLOWED_INDUSTRY_CATEGORIES:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Invalid category '{cat_clean}'. Must be one of: {', '.join(ALLOWED_INDUSTRY_CATEGORIES)}.",
                )
            categories_to_query = [cat_clean]
        else:
            categories_to_query = list(ALLOWED_INDUSTRY_CATEGORIES)

        all_items: List[IndustryFileItem] = []
        seen_paths: set[str] = set()

        for cat in categories_to_query:
            raw_items = self.list_category_objects(storage, cat)

            for raw in raw_items:
                # Exclude folder placeholders or non-PDF items
                name = raw.get("name")
                if not name or not name.lower().endswith(".pdf"):
                    continue

                storage_path = f"{cat}/{name}"
                if storage_path in seen_paths:
                    continue
                seen_paths.add(storage_path)

                metadata = raw.get("metadata") or {}
                size = metadata.get("size") or raw.get("size") or 0
                created_at = raw.get("created_at") or raw.get("updated_at")
                display_name = self.extract_display_name(name)

                all_items.append(
                    IndustryFileItem(
                        storage_path=storage_path,
                        display_name=display_name,
                        category=cat,
                        size_bytes=int(size),
                        upload_date=created_at,
                        content_type=metadata.get("mimetype") or "application/pdf",
                    )
                )

        # Sort newest-first (descending by upload_date)
        all_items.sort(key=lambda x: x.upload_date or "", reverse=True)

        total_count = len(all_items)
        total_size_bytes = sum(item.size_bytes for item in all_items)

        safe_offset = max(0, offset)
        if limit is None:
            paginated_files = all_items[safe_offset:]
            response_limit = total_count
        else:
            paginated_files = all_items[safe_offset : safe_offset + limit]
            response_limit = limit

        return IndustryFileListResponse(
            success=True,
            files=paginated_files,
            total_count=total_count,
            total_size_bytes=total_size_bytes,
            limit=response_limit,
            offset=safe_offset,
        )

    def get_signed_download_url(
        self,
        storage_path: str,
        current_admin: Optional[SafeAdmin] = None,
    ) -> IndustryFileDownloadResponse:
        """
        Generates a 60-second temporary signed download URL for an industry PDF.
        Sets download filename to the original display name.
        """
        _, filename = self.validate_storage_path(storage_path)
        display_name = self.extract_display_name(filename)

        storage = self._get_storage()
        try:
            # 60-second signed URL with download filename
            signed_res = storage.create_signed_url(
                path=storage_path,
                expires_in=60,
                options={"download": display_name},
            )
        except Exception as e:
            logger.error("Error creating signed download URL for path '%s': %s", storage_path, str(e))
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

        now_iso = datetime.utcnow().isoformat() + "Z"

        # Structured audit log
        admin_id = getattr(current_admin, "id", "backend_system") if current_admin else "backend_system"
        admin_email = getattr(current_admin, "email", "system") if current_admin else "system"
        logger.info(
            "AUDIT: Admin id=%s email=%s action=download path=%s timestamp=%s",
            admin_id,
            admin_email,
            storage_path,
            now_iso,
        )

        return IndustryFileDownloadResponse(
            success=True,
            signed_url=url,
            storage_path=storage_path,
            display_name=display_name,
            expires_in_seconds=60,
        )

    def delete_industry_file(
        self,
        storage_path: str,
        current_admin: SafeAdmin,
    ) -> IndustryFileDeleteResponse:
        """
        Deletes an industry PDF document from private Supabase Storage.
        Requires admin privileges, safe path validation, and creates audit log.
        Refuses (409 Conflict) if the storage_path is registered in industry_documents.
        """
        self.validate_storage_path(storage_path)

        # Refuse deletion if file is registered in public.industry_documents
        admin_client = get_supabase_admin_client()
        if admin_client:
            registered_res = (
                admin_client.table("industry_documents")
                .select("document_id, document_name")
                .eq("storage_path", storage_path)
                .limit(1)
                .execute()
            )
            if registered_res.data and len(registered_res.data) > 0:
                doc_info = registered_res.data[0]
                logger.warning(
                    "Blocked deletion of registered storage file '%s' (Document ID: %s, Name: '%s')",
                    storage_path,
                    doc_info.get("document_id"),
                    doc_info.get("document_name"),
                )
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Cannot delete file '{storage_path}': It is registered as industry document ID {doc_info.get('document_id')} ('{doc_info.get('document_name')}').",
                )

        storage = self._get_storage()
        try:
            storage.remove([storage_path])
        except Exception as e:
            logger.error("Error deleting file at path '%s': %s", storage_path, str(e))
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to delete file from storage: {str(e)}",
            )

        now_iso = datetime.utcnow().isoformat() + "Z"

        # Structured audit log
        logger.info(
            "AUDIT: Admin id=%s email=%s action=delete path=%s timestamp=%s",
            current_admin.id,
            current_admin.email,
            storage_path,
            now_iso,
        )

        return IndustryFileDeleteResponse(
            success=True,
            message="Industry document deleted successfully.",
            storage_path=storage_path,
        )
