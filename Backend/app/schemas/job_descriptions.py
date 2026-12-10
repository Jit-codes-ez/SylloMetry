from typing import List, Optional
from pydantic import BaseModel, Field


class JobDescriptionItem(BaseModel):
    """Stored metadata representation of a Job Description PDF from public.job_descriptions."""

    job_description_id: int = Field(..., description="Primary key from public.job_descriptions")
    employer_name: str = Field(..., max_length=255, description="Employer / organization name")
    job_title: str = Field(..., max_length=255, description="Job title / role name")
    storage_path: str = Field(..., description="Object key in Industry_Docs under job_description/")
    original_filename: str = Field(..., max_length=255, description="Original PDF filename")
    file_size: int = Field(..., ge=1, description="Uploaded PDF size in bytes")
    content_hash: str = Field(..., min_length=64, max_length=64, description="SHA-256 hex digest of PDF bytes")


class JobDescriptionUploadResponse(BaseModel):
    """Response returned for Job Description upload or duplicate detection warning."""

    success: bool = True
    message: str = "Job description uploaded and saved successfully."
    duplicate_warning: bool = False
    job_description: Optional[JobDescriptionItem] = None
    existing_duplicates: List[JobDescriptionItem] = Field(
        default_factory=list,
        description="Existing matching JD records when same-employer duplicate content_hash is detected",
    )


class JobDescriptionListResponse(BaseModel):
    """Paginated listing of Job Description metadata."""

    success: bool = True
    job_descriptions: List[JobDescriptionItem] = Field(default_factory=list)
    total_count: int = Field(default=0, ge=0)
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=20, ge=1)
    total_pages: int = Field(default=1, ge=1)


class JobDescriptionDownloadResponse(BaseModel):
    """Temporary 60-second signed download URL for a private Job Description PDF."""

    success: bool = True
    job_description_id: int
    signed_url: str
    storage_path: str
    original_filename: str
    expires_in_seconds: int = 60


class JobDescriptionDeleteResponse(BaseModel):
    """Response returned after deleting a Job Description PDF and metadata record."""

    success: bool = True
    message: str = "Job description deleted successfully."
    job_description_id: int
    storage_path: str
