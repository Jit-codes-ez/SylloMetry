from typing import List, Literal, Optional
from pydantic import BaseModel, Field

from app.schemas.industry_documents import PagePreviewItem


class JobDescriptionItem(BaseModel):
    """Stored metadata representation of a Job Description PDF from public.job_descriptions."""

    job_description_id: int = Field(..., description="Primary key from public.job_descriptions")
    employer_name: str = Field(..., max_length=255, description="Employer / organization name")
    job_title: str = Field(..., max_length=255, description="Job title / role name")
    storage_path: str = Field(..., description="Object key in Industry_Docs under job_description/")
    original_filename: str = Field(..., max_length=255, description="Original PDF filename")
    file_size: int = Field(..., ge=1, description="Uploaded PDF size in bytes")
    content_hash: str = Field(..., min_length=64, max_length=64, description="SHA-256 hex digest of PDF bytes")
    upload_date: Optional[str] = Field(
        default=None,
        description="ISO timestamp when the PDF was uploaded (from Storage object metadata)",
    )
    knowledge_base_chunk_count: Optional[int] = Field(
        default=None,
        ge=0,
        description="Number of chunks currently stored in public.knowledge_base for this job description",
    )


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
    total_size_bytes: int = Field(
        default=0,
        ge=0,
        description="Combined file_size in bytes across all stored job_descriptions",
    )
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


class JobDescriptionTextPreviewResponse(BaseModel):
    """Extracted clean page text preview for a Job Description PDF."""

    success: bool = True
    job_description_id: int
    employer_name: str
    job_title: str
    original_filename: str
    storage_path: str
    total_pages: int
    pages: List[PagePreviewItem] = Field(default_factory=list)
    single_page: Optional[PagePreviewItem] = None


class CanonicalSkillCandidate(BaseModel):
    """Canonical skill candidate returned during read-only JD matching."""

    skill_id: int
    skill_name: str
    skill_category: Optional[str] = None
    skill_type: Optional[str] = None
    matched_via: Optional[str] = None


class CanonicalSkillMatchResult(BaseModel):
    """Deterministic, non-mutating canonical skill match result for a JD extracted item."""

    match_status: Literal["exact", "variant", "alias", "ambiguous", "new"]
    matched_skill_id: Optional[int] = None
    matched_skill_name: Optional[str] = None
    match_candidates: List[CanonicalSkillCandidate] = Field(default_factory=list)
    matched_via: Optional[str] = None
    alias_conflict: bool = False
    conflicting_aliases: List[str] = Field(default_factory=list)


class JobDescriptionSkillDecisionItem(BaseModel):
    """Explicit admin review decision for a single staged Job Description skill item."""

    temp_id: str = Field(..., min_length=1, description="Staged item temp_id from the JD extraction job")
    job_id: Optional[str] = Field(
        default=None,
        description="Optional extraction job_id override for this item",
    )
    decision: Literal["use_existing", "create_new", "exclude"]
    selected_skill_id: Optional[int] = Field(
        default=None,
        ge=1,
        description="Canonical skill_id to link when decision == 'use_existing'",
    )
    skill_name: Optional[str] = Field(
        default=None,
        description="Approved canonical skill name (required when decision == 'create_new')",
    )
    skill_type: Optional[str] = Field(
        default=None,
        description="Approved skill type: tool | technique | concept | domain_knowledge",
    )
    skill_category: Optional[str] = Field(
        default=None,
        description="Approved skill category",
    )
    description: Optional[str] = Field(
        default=None,
        description="Approved canonical skill description",
    )
    aliases: List[str] = Field(
        default_factory=list,
        description="Approved aliases to record or conservatively merge",
    )
    section_name: Optional[str] = Field(
        default=None,
        max_length=255,
        description="Optional reviewed section name override (normalized to None if blank)",
    )


class SaveJobDescriptionSkillsRequest(BaseModel):
    """Request payload for admin approval and saving of Job Description skills and evidence."""

    job_id: Optional[str] = Field(
        default=None,
        description="Extraction job_id owning the reviewed items (defaults to latest completed JD job)",
    )
    items: List[JobDescriptionSkillDecisionItem] = Field(
        ...,
        description="Explicit per-item admin approval decisions (use_existing, create_new, or exclude)",
    )


class SaveJobDescriptionSkillsResponse(BaseModel):
    """Response returned after atomic canonical resolution and JD evidence persistence."""

    success: bool = True
    message: str
    job_description_id: int
    evidence_inserted: int = 0
    reused_skills_count: int = 0
    new_skills_created: int = 0
    duplicates_skipped: int = 0
    excluded_count: int = 0
    warnings: List[str] = Field(default_factory=list)
