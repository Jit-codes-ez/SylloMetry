import logging
from typing import Optional
from fastapi import APIRouter, Depends, File, Query, UploadFile, status

from app.core.security import get_current_user
from app.schemas.academic_documents import (
    AcademicDocumentDeleteResponse,
    AcademicDocumentListResponse,
    AcademicDocumentResponse,
    AcademicDocumentUploadResponse,
)
from app.schemas.signup import SafeUser
from app.services.academic_document_service import AcademicDocumentService

logger = logging.getLogger("app.routes.academic")

router = APIRouter(prefix="/api/academic", tags=["Academic Documents"])


def get_academic_document_service() -> AcademicDocumentService:
    """Dependency provider for AcademicDocumentService."""
    return AcademicDocumentService()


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
