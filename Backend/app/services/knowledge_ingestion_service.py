import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import httpx
from fastapi import HTTPException, status

from app.core.supabase import get_supabase_admin_client
from app.schemas.knowledge_ingestion import IngestionResult
from app.services.academic_document_service import AcademicDocumentService
from app.services.chunking_service import (
    KnowledgeChunkDraft,
    chunk_extracted_pages,
    to_academic_chunks_record,
    to_knowledge_base_record,
)
from app.services.embedding_service import EmbeddingServiceError, embed_chunks
from app.services.job_description_service import JobDescriptionService
from app.services.pdf_extraction_service import extract_pages

logger = logging.getLogger("app.services.knowledge_ingestion")

_METADATA_PAGE_SIZE = 1000


class IngestionCancelledError(Exception):
    """Raised when an active background ingestion is cancelled between pipeline stages."""

# Process-local lock registry per (target_table, source_type, document_id).
# Prevents redundant concurrent ingestion within one worker; cross-worker atomicity
# is enforced by pg_advisory_xact_lock inside the PostgreSQL replacement RPCs.
_source_locks_guard = threading.Lock()
_source_locks: Dict[Tuple[str, str, int], threading.Lock] = {}


def _get_source_lock(target_table: str, source_type: str, source_id: int) -> threading.Lock:
    key = (target_table, source_type, source_id)
    with _source_locks_guard:
        lock = _source_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _source_locks[key] = lock
        return lock


def _chunks_match_existing(
    existing_rows: Sequence[Dict[str, Any]],
    drafts: Sequence[KnowledgeChunkDraft],
) -> bool:
    """
    Compares ordered `(chunk_index, content_hash, embedding_model)` tuples between
    persisted chunks and newly generated drafts without loading embedding vectors.
    """
    if len(existing_rows) != len(drafts):
        return False
    for row, draft in zip(existing_rows, drafts):
        if (
            row.get("chunk_index") != draft.chunk_index
            or row.get("content_hash") != draft.content_hash
            or row.get("embedding_model") != draft.embedding_model
        ):
            return False
    return True


def _is_timeout_error(exc: Exception) -> bool:
    if isinstance(exc, httpx.TimeoutException):
        return True
    msg = str(exc).lower()
    return "timed out" in msg or "timeout" in msg or "statement timeout" in msg

class KnowledgeIngestionService:
    """
    Orchestrates D3.4C vector knowledge ingestion from existing PDF extraction,
    D3.2 deterministic chunking, D3.3 ONNX embeddings, and transactional PostgreSQL
    replacement RPCs for:
      - Qualification Files -> `public.knowledge_base`
      - Job Descriptions    -> `public.knowledge_base`
      - Academic Syllabi    -> `public.academic_chunks`
    """

    def __init__(
        self,
        jd_service: Optional[JobDescriptionService] = None,
        academic_service: Optional[AcademicDocumentService] = None,
    ):
        self.jd_service = jd_service or JobDescriptionService()
        self.academic_service = academic_service or AcademicDocumentService()

    @staticmethod
    def _validate_positive_id(doc_id: int, label: str) -> int:
        if isinstance(doc_id, bool) or not isinstance(doc_id, int) or doc_id <= 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{label} must be a positive integer.",
            )
        return doc_id

    @staticmethod
    def _get_admin_client():
        admin_client = get_supabase_admin_client()
        if not admin_client:
            logger.error("Supabase admin client unavailable for knowledge ingestion.")
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Vector database service is temporarily unavailable.",
            )
        return admin_client

    @staticmethod
    def _fetch_existing_chunk_metadata(
        admin_client: Any,
        *,
        table_name: str,
        filters: Dict[str, Any],
    ) -> List[Dict[str, Any]]:
        """
        Fetches existing `(chunk_index, content_hash, embedding_model)` ordered by
        `chunk_index` without selecting `embedding` vectors.
        """
        rows: List[Dict[str, Any]] = []
        offset = 0
        try:
            while True:
                query = admin_client.table(table_name).select(
                    "chunk_index, content_hash, embedding_model"
                )
                for col, val in filters.items():
                    query = query.eq(col, val)

                res = (
                    query.order("chunk_index", desc=False)
                    .range(offset, offset + _METADATA_PAGE_SIZE - 1)
                    .execute()
                )
                batch = res.data or []
                rows.extend(batch)
                if len(batch) < _METADATA_PAGE_SIZE:
                    break
                offset += len(batch)
        except Exception as exc:
            logger.exception(
                "Failed to query existing chunk metadata from %s (%s)",
                table_name,
                filters,
            )
            if _is_timeout_error(exc):
                raise HTTPException(
                    status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                    detail="Timed out checking existing vector chunk metadata.",
                ) from exc
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to retrieve existing chunk metadata from the database.",
            ) from exc

        return rows

    @staticmethod
    def _parse_rpc_inserted_count(rpc_data: Any, expected_count: int) -> int:
        if isinstance(rpc_data, int) and not isinstance(rpc_data, bool):
            inserted = rpc_data
        elif isinstance(rpc_data, list) and len(rpc_data) == 1 and isinstance(rpc_data[0], int):
            inserted = rpc_data[0]
        else:
            raise RuntimeError(f"Unexpected RPC return payload: {rpc_data!r}")

        if inserted != expected_count:
            raise RuntimeError(
                f"RPC inserted {inserted} chunks, expected {expected_count}."
            )
        return inserted

    def _run_ingestion_pipeline(
        self,
        *,
        source_type: str,
        source_id: int,
        target_table: str,
        force: bool,
        extract_fn: Callable[[Any], List[Dict[str, Any]]],
        chunk_kwargs: Dict[str, Any],
        metadata_filters: Dict[str, Any],
        record_mapper: Callable[[KnowledgeChunkDraft, Any], Dict[str, Any]],
        rpc_fn: Callable[[Any, List[Dict[str, Any]]], Any],
        preloaded_pages: Optional[List[Dict[str, Any]]] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
        telemetry_out: Optional[Dict[str, Any]] = None,
    ) -> IngestionResult:
        def _record_telemetry(**fields: Any) -> None:
            if telemetry_out is not None:
                telemetry_out.update(fields)

        _record_telemetry(
            chunk_ingestion_started_at=datetime.now(timezone.utc).isoformat(),
            chunk_ingestion_duration_seconds=None,
            chunks_generated=None,
            embedding_skipped=None,
            embedding_duration_seconds=None,
            chunk_persistence_duration_seconds=None,
        )
        ingest_t0 = time.perf_counter()

        lock = _get_source_lock(target_table, source_type, source_id)
        try:
            with lock:
                if cancel_check and cancel_check():
                    raise IngestionCancelledError(f"Ingestion cancelled before start for {source_type}:{source_id}.")

                admin_client = self._get_admin_client()

                # 1. Source verification + PDF extraction (existing source-specific services)
                pages = preloaded_pages if preloaded_pages is not None else extract_fn(admin_client)
                if not pages:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="PDF extraction returned no pages; existing chunks were left untouched.",
                    )

                # 2. Deterministic section-aware chunking (D3.2)
                try:
                    drafts = chunk_extracted_pages(
                        pages,
                        source_type=source_type,
                        **chunk_kwargs,
                    )
                except HTTPException:
                    raise
                except Exception as exc:
                    logger.exception(
                        "Chunking failed for source_type=%s id=%d",
                        source_type,
                        source_id,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="Document chunking failed; existing chunks were left untouched.",
                    ) from exc

                if not drafts:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="Document produced zero valid chunks; existing chunks were left untouched.",
                    )

                _record_telemetry(chunks_generated=len(drafts))

                # 3. Unchanged-content check before running ONNX inference
                existing_meta = self._fetch_existing_chunk_metadata(
                    admin_client,
                    table_name=target_table,
                    filters=metadata_filters,
                )

                if not force and existing_meta and _chunks_match_existing(existing_meta, drafts):
                    _record_telemetry(
                        embedding_skipped=True,
                        embedding_duration_seconds=None,
                        chunk_persistence_duration_seconds=None,
                    )
                    logger.info(
                        "Skipped unchanged ingestion for source_type=%s id=%d (%d chunks).",
                        source_type,
                        source_id,
                        len(drafts),
                    )
                    return IngestionResult(
                        source_type=source_type,
                        source_document_id=source_id,
                        target_table=target_table,
                        status="skipped_unchanged",
                        chunks_generated=len(drafts),
                        chunks_inserted=0,
                        embedding_skipped=True,
                        db_replacement_skipped=True,
                        message=(
                            f"Skipped ingestion: {len(drafts)} existing chunk(s) in {target_table} "
                            "are already up to date."
                        ),
                    )

                # 4. Generate 384-dim embeddings via local ONNX Runtime (D3.3)
                if cancel_check and cancel_check():
                    raise IngestionCancelledError(f"Ingestion cancelled before embedding for {source_type}:{source_id}.")

                _record_telemetry(embedding_skipped=False)
                emb_t0 = time.perf_counter()
                try:
                    embeddings = embed_chunks(drafts)
                except EmbeddingServiceError as exc:
                    _record_telemetry(embedding_duration_seconds=round(time.perf_counter() - emb_t0, 3))
                    logger.exception(
                        "ONNX embedding service error for source_type=%s id=%d",
                        source_type,
                        source_id,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                        detail="Embedding generation failed; existing chunks were left untouched.",
                    ) from exc
                except ValueError as exc:
                    _record_telemetry(embedding_duration_seconds=round(time.perf_counter() - emb_t0, 3))
                    logger.exception(
                        "Embedding input validation error for source_type=%s id=%d",
                        source_type,
                        source_id,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="Generated chunks failed embedding validation; existing chunks were left untouched.",
                    ) from exc

                _record_telemetry(embedding_duration_seconds=round(time.perf_counter() - emb_t0, 3))

                if len(embeddings) != len(drafts):
                    logger.error(
                        "Embedding count mismatch for source_type=%s id=%d: %d != %d",
                        source_type,
                        source_id,
                        len(embeddings),
                        len(drafts),
                    )
                    raise HTTPException(
                        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                        detail="Embedding count mismatch; existing chunks were left untouched.",
                    )

                # 5. Map drafts + embeddings to exact target table payloads (D3.4B)
                try:
                    records = [
                        record_mapper(draft, vec)
                        for draft, vec in zip(drafts, embeddings)
                    ]
                except ValueError as exc:
                    logger.exception(
                        "Payload mapping failed for source_type=%s id=%d",
                        source_type,
                        source_id,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="Failed to map chunks to database schema; existing chunks were left untouched.",
                    ) from exc

                # 6. Persist atomically via PostgreSQL transactional replacement RPC
                if cancel_check and cancel_check():
                    raise IngestionCancelledError(f"Ingestion cancelled before database replacement for {source_type}:{source_id}.")

                rpc_t0 = time.perf_counter()
                try:
                    rpc_res = rpc_fn(admin_client, records)
                    inserted_count = self._parse_rpc_inserted_count(
                        getattr(rpc_res, "data", None),
                        expected_count=len(records),
                    )
                except Exception as exc:
                    _record_telemetry(chunk_persistence_duration_seconds=round(time.perf_counter() - rpc_t0, 3))
                    logger.exception(
                        "Transactional replacement RPC failed for %s source_type=%s id=%d",
                        target_table,
                        source_type,
                        source_id,
                    )
                    if _is_timeout_error(exc):
                        raise HTTPException(
                            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                            detail="Database request timed out during vector ingestion; existing chunks were preserved.",
                        ) from exc
                    raise HTTPException(
                        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                        detail="Failed to persist vector chunks to the database; existing chunks were preserved.",
                    ) from exc

                _record_telemetry(chunk_persistence_duration_seconds=round(time.perf_counter() - rpc_t0, 3))

                logger.info(
                    "Completed ingestion for source_type=%s id=%d -> %s (%d chunks inserted, force=%s).",
                    source_type,
                    source_id,
                    target_table,
                    inserted_count,
                    force,
                )
                return IngestionResult(
                    source_type=source_type,
                    source_document_id=source_id,
                    target_table=target_table,
                    status="completed",
                    chunks_generated=len(drafts),
                    chunks_inserted=inserted_count,
                    embedding_skipped=False,
                    db_replacement_skipped=False,
                    message=(
                        f"Successfully ingested {inserted_count} chunk(s) into {target_table}."
                    ),
                )
        finally:
            _record_telemetry(
                chunk_ingestion_duration_seconds=round(time.perf_counter() - ingest_t0, 3)
            )

    def ingest_qualification_file(
        self,
        document_id: int,
        *,
        force: bool = False,
    ) -> IngestionResult:
        """Ingests a Qualification File from `public.industry_documents` into `public.knowledge_base`."""
        valid_id = self._validate_positive_id(document_id, "document_id")

        def _extract_qf(admin_client: Any) -> List[Dict[str, Any]]:
            try:
                doc_res = (
                    admin_client.table("industry_documents")
                    .select("document_id, document_type")
                    .eq("document_id", valid_id)
                    .limit(1)
                    .execute()
                )
            except Exception as exc:
                logger.exception("Failed querying industry_documents for ID %d", valid_id)
                if _is_timeout_error(exc):
                    raise HTTPException(
                        status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                        detail="Timed out verifying Qualification File metadata.",
                    ) from exc
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="Failed to verify industry document metadata.",
                ) from exc

            if not doc_res.data:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Industry document with ID {valid_id} not found.",
                )

            doc_type = (doc_res.data[0].get("document_type") or "").strip().lower()
            if doc_type != "qualification_file":
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        f"Industry document {valid_id} has document_type '{doc_type}'; "
                        "only 'qualification_file' documents are eligible."
                    ),
                )

            return extract_pages(valid_id)

        return self._run_ingestion_pipeline(
            source_type="industry",
            source_id=valid_id,
            target_table="knowledge_base",
            force=force,
            extract_fn=_extract_qf,
            chunk_kwargs={"industry_document_id": valid_id},
            metadata_filters={"industry_document_id": valid_id},
            record_mapper=to_knowledge_base_record,
            rpc_fn=lambda client, records: client.rpc(
                "replace_knowledge_base_chunks",
                {
                    "p_source_type": "industry",
                    "p_source_id": valid_id,
                    "p_chunks": records,
                },
            ).execute(),
        )

    def ingest_job_description(
        self,
        job_description_id: int,
        *,
        force: bool = False,
    ) -> IngestionResult:
        """Ingests a Job Description from `public.job_descriptions` into `public.knowledge_base`."""
        valid_id = self._validate_positive_id(job_description_id, "job_description_id")

        def _extract_jd(_admin_client: Any) -> List[Dict[str, Any]]:
            self.jd_service.get_job_description_item(valid_id)
            return self.jd_service.extract_jd_pages(valid_id)

        return self._run_ingestion_pipeline(
            source_type="job_description",
            source_id=valid_id,
            target_table="knowledge_base",
            force=force,
            extract_fn=_extract_jd,
            chunk_kwargs={"job_description_id": valid_id},
            metadata_filters={"job_description_id": valid_id},
            record_mapper=to_knowledge_base_record,
            rpc_fn=lambda client, records: client.rpc(
                "replace_knowledge_base_chunks",
                {
                    "p_source_type": "job_description",
                    "p_source_id": valid_id,
                    "p_chunks": records,
                },
            ).execute(),
        )

    def ingest_academic_document(
        self,
        document_id: int,
        user_id: str,
        *,
        force: bool = False,
        preloaded_pages: Optional[List[Dict[str, Any]]] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
        telemetry_out: Optional[Dict[str, Any]] = None,
    ) -> IngestionResult:
        """Ingests an authenticated user's academic syllabus into `public.academic_chunks`."""
        valid_id = self._validate_positive_id(document_id, "document_id")
        owner_id = self.academic_service._validate_user_uuid(user_id)

        if cancel_check and cancel_check():
            raise IngestionCancelledError(f"Ingestion cancelled before ownership check for academic:{valid_id}.")

        # Always verify document ownership before chunking/embedding, even when preloaded_pages is supplied.
        if preloaded_pages is not None:
            self.academic_service.get_academic_document(document_id=valid_id, user_id=owner_id)

        def _extract_academic(_admin_client: Any) -> List[Dict[str, Any]]:
            return self.academic_service.extract_academic_document_pages(
                document_id=valid_id,
                user_id=owner_id,
            )

        return self._run_ingestion_pipeline(
            source_type="academic",
            source_id=valid_id,
            target_table="academic_chunks",
            force=force,
            extract_fn=_extract_academic,
            preloaded_pages=preloaded_pages,
            cancel_check=cancel_check,
            telemetry_out=telemetry_out,
            chunk_kwargs={"academic_document_id": valid_id, "user_id": owner_id},
            metadata_filters={"academic_document_id": valid_id, "user_id": owner_id},
            record_mapper=to_academic_chunks_record,
            rpc_fn=lambda client, records: client.rpc(
                "replace_academic_chunks",
                {
                    "p_academic_document_id": valid_id,
                    "p_user_id": owner_id,
                    "p_chunks": records,
                },
            ).execute(),
        )
