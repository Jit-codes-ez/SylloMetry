from typing import Literal
from pydantic import BaseModel, Field


class IngestionResult(BaseModel):
    """Structured outcome returned by D3.4C vector knowledge ingestion operations."""

    source_type: Literal["industry", "job_description", "academic"] = Field(
        ..., description="Ingested document category"
    )
    source_document_id: int = Field(
        ..., ge=1, description="Primary key of the ingested source document"
    )
    target_table: Literal["knowledge_base", "academic_chunks"] = Field(
        ..., description="Destination pgvector table"
    )
    status: Literal["completed", "skipped_unchanged", "failed"] = Field(
        ..., description="Ingestion execution outcome"
    )
    chunks_generated: int = Field(
        ..., ge=0, description="Number of deterministic chunks generated from PDF pages"
    )
    chunks_inserted: int = Field(
        ..., ge=0, description="Number of chunks persisted into the target table"
    )
    embedding_skipped: bool = Field(
        ..., description="True when ONNX embedding inference was skipped"
    )
    db_replacement_skipped: bool = Field(
        ..., description="True when database chunk replacement was skipped"
    )
    message: str = Field(..., description="Human-readable ingestion status summary")
