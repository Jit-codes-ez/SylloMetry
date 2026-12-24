from datetime import datetime
from typing import List, Literal, Optional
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
    extraction_status: Optional[str] = Field(default=None, description="Latest Stage 2A extraction job status")
    approval_status: Optional[str] = Field(default=None, description="Latest Stage 2B approval state")
    analysis_status: Optional[str] = Field(
        default=None,
        description="Readiness status ('completed' only after successful approval and confirmed evidence rows)",
    )
    is_analyzed: bool = Field(
        default=False,
        description="True only when extraction is approved and permanent academic_skill_evidence exists",
    )
    approved_skills_count: int = Field(
        default=0,
        ge=0,
        description="Number of approved evidence rows stored in public.academic_skill_evidence",
    )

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


class AcademicAnalysisStartResponse(BaseModel):
    """Safe user-facing response returned when starting an academic syllabus analysis job."""
    success: bool = True
    job_id: str
    document_id: int
    status: str = "in_progress"
    stage: str = "Analyzing syllabus"
    message: str = "Academic syllabus analysis started."


class AcademicAnalysisEstimate(BaseModel):
    """User-safe extraction duration and remaining-time estimate."""
    estimated_total_seconds: Optional[float] = Field(default=None, ge=0.0)
    elapsed_seconds: Optional[float] = Field(default=None, ge=0.0)
    remaining_seconds: Optional[float] = Field(default=None, ge=0.0)
    confidence: Literal["low", "medium", "high"]
    uncertainty_reason: Optional[str] = None


class AcademicAnalysisStatusResponse(BaseModel):
    """Safe user-facing status response for an owner-scoped academic syllabus extraction job."""
    success: bool = True
    document_id: int
    job_id: Optional[str] = None
    status: str = "not_started"
    stage: str = "Not started"
    items_count: int = 0
    is_partial: bool = False
    error: Optional[str] = None
    approval_status: Optional[str] = None
    is_approved: bool = False
    estimate: Optional[AcademicAnalysisEstimate] = None


class AcademicAnalysisCancelResponse(BaseModel):
    """Safe user-facing response returned when cancelling an academic analysis job."""
    success: bool = True
    job_id: str
    document_id: int
    status: str
    stage: str
    message: str


class AcademicCanonicalMatchPreview(BaseModel):
    """Read-only canonical match preview for an extracted academic skill."""
    match_status: str = Field(..., description="One of: exact, variant, alias, ambiguous, new")
    matched_skill_id: Optional[int] = None
    matched_skill_name: Optional[str] = None
    matched_via: Optional[str] = None
    candidate_count: int = 0


class AcademicReviewSkillItem(BaseModel):
    """Temporary extracted academic skill presented for user review."""
    temp_id: str
    skill_name: str
    skill_type: str
    skill_category: Optional[str] = None
    description: Optional[str] = None
    section_name: Optional[str] = None
    evidence_quote: str = ""
    raw_phrase: Optional[str] = None
    depth_cue: Optional[str] = None
    page_number: int = 0
    verified_page_number: Optional[int] = None
    quote_validation_status: str = ""
    confidence_score: float = 0.0
    extraction_method: str = ""
    is_eligible: bool = False
    validation_warnings: List[str] = Field(default_factory=list)
    canonical_match: Optional[AcademicCanonicalMatchPreview] = None


class AcademicReviewResponse(BaseModel):
    """Review payload for the latest eligible academic extraction job."""
    success: bool = True
    job_id: str
    document_id: int
    document_name: str
    extraction_status: str
    approval_status: str
    items_count: int = 0
    eligible_items_count: int = 0
    excluded_invalid_items_count: int = 0
    can_approve: bool = False
    approval_error: Optional[str] = None
    approved_at: Optional[str] = None
    items: List[AcademicReviewSkillItem] = Field(default_factory=list)


class AcademicReviewItemDeleteResponse(BaseModel):
    """Response returned after removing one incorrect temporary skill item."""
    success: bool = True
    message: str = "Extracted skill removed from review list."
    job_id: str
    document_id: int
    removed_temp_id: str
    items_count: int
    eligible_items_count: int
    excluded_invalid_items_count: int
    approval_status: str


class AcademicApproveResponse(BaseModel):
    """Approval summary returned after persisting eligible academic evidence rows."""
    success: bool = True
    message: str = "Academic skills approved and saved successfully."
    job_id: str
    document_id: int
    extraction_status: str
    approval_status: str
    approved_at: str
    evidence_inserted: int = 0
    duplicates_skipped: int = 0
    excluded_invalid_items: int = 0
    canonical_linked_count: int = 0
    unlinked_count: int = 0
    total_saved_evidence: int = 0


class AcademicEvidenceItem(BaseModel):
    """Permanent owner-scoped evidence row from public.academic_skill_evidence (13 live columns)."""
    evidence_id: int
    academic_document_id: int
    user_id: str
    skill_id: Optional[int] = None
    skill_name: str
    skill_type: str
    skill_category: Optional[str] = None
    section_name: Optional[str] = None
    evidence_text: str
    raw_phrase: Optional[str] = None
    depth_cue: Optional[str] = None
    page_number: int
    extraction_method: str


class AcademicEvidenceListResponse(BaseModel):
    """Paginated or complete permanent evidence list for an academic document."""
    success: bool = True
    document_id: int
    document_name: str
    evidence: List[AcademicEvidenceItem] = Field(default_factory=list)
    total_count: int = 0
    limit: Optional[int] = None
    offset: int = 0
