from datetime import datetime
from typing import List, Optional
from pydantic import BaseModel, ConfigDict, Field, field_validator


class AcademicDocumentItem(BaseModel):
    """Metadata representation of a user-owned academic syllabus PDF."""
    model_config = ConfigDict(from_attributes=True)

    document_id: int = Field(..., description="Unique academic document ID")
    user_id: str = Field(..., description="Authenticated owner Supabase UUID")
    document_name: str = Field(..., description="Original sanitized PDF filename")
    storage_path: str = Field(..., description="Object key inside Academic_Docs bucket")
    file_size_bytes: int = Field(..., description="File size in bytes")
    mime_type: str = Field(default="application/pdf", description="MIME type of stored PDF")
    page_count: Optional[int] = Field(default=None, description="Extracted page count (1-80)")
    created_at: Optional[str] = Field(default=None, description="ISO-8601 upload timestamp")

    @field_validator("created_at", mode="before")
    @classmethod
    def format_created_at(cls, v):
        if isinstance(v, datetime):
            return v.isoformat()
        return str(v) if v is not None else None


class AcademicDocumentUploadResponse(BaseModel):
    """Response returned after successful academic PDF validation, upload, and registration."""
    success: bool = True
    message: str = "Academic syllabus uploaded successfully."
    document: AcademicDocumentItem


class AcademicDocumentListResponse(BaseModel):
    """Paginated or complete list of academic documents owned by the authenticated user."""
    success: bool = True
    documents: List[AcademicDocumentItem] = Field(default_factory=list)
    total_count: int = Field(default=0, description="Total number of documents owned by this user")
    limit: Optional[int] = Field(default=None, description="Applied page limit (None when unpaginated)")
    offset: int = Field(default=0, description="Applied pagination offset")


class AcademicDocumentResponse(BaseModel):
    """Single academic document metadata response."""
    success: bool = True
    document: AcademicDocumentItem


class AcademicDocumentDeleteResponse(BaseModel):
    """Response returned after deleting an academic document and its storage object."""
    success: bool = True
    message: str = "Academic syllabus deleted successfully."
    document_id: int
