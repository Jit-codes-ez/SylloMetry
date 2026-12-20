import logging
import threading
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
import onnxruntime as ort

from app.services.chunking_service import (
    EMBEDDING_MODEL_ID,
    HARD_CONTENT_TOKEN_LIMIT,
    KnowledgeChunkDraft,
    MAX_MODEL_INPUT_TOKENS,
    SPECIAL_TOKENS_COUNT,
    get_wordpiece_tokenizer,
)

logger = logging.getLogger("app.services.embedding")

# ==============================================================================
# ONNX Embedding Service Configuration (D3.3C)
# ==============================================================================

_BACKEND_DIR = Path(__file__).resolve().parent.parent.parent
DEFAULT_MODEL_PATH = _BACKEND_DIR / "models" / "all-MiniLM-L6-v2" / "model.onnx"

EMBEDDING_DIMENSION = 384
DEFAULT_BATCH_SIZE = 32
PAD_TOKEN_ID = 0

REQUIRED_INPUT_NAMES = ("input_ids", "attention_mask", "token_type_ids")
EXPECTED_OUTPUT_NAME = "last_hidden_state"
EXPECTED_INPUT_ONNX_TYPE = "tensor(int64)"
EXPECTED_OUTPUT_ONNX_TYPE = "tensor(float)"

_session_lock = threading.Lock()
_session_cache: Dict[str, ort.InferenceSession] = {}


class EmbeddingServiceError(RuntimeError):
    """Raised when ONNX model loading, graph validation, or embedding inference fails."""


# ==============================================================================
# Thread-Safe Lazy ONNX Session Loader
# ==============================================================================


def _validate_session_metadata(session: ort.InferenceSession, model_path: Path) -> None:
    """Validates ONNX Runtime provider, input tensors, and output hidden-state metadata."""
    providers = session.get_providers()
    if "CPUExecutionProvider" not in providers:
        raise EmbeddingServiceError(
            f"ONNX session for '{model_path}' does not expose CPUExecutionProvider: {providers}."
        )

    inputs = session.get_inputs()
    input_map = {inp.name: inp for inp in inputs}
    if set(input_map.keys()) != set(REQUIRED_INPUT_NAMES):
        raise EmbeddingServiceError(
            f"Incompatible ONNX inputs for '{model_path}': expected {REQUIRED_INPUT_NAMES}, "
            f"found {tuple(input_map.keys())}."
        )

    for name in REQUIRED_INPUT_NAMES:
        inp = input_map[name]
        if inp.type != EXPECTED_INPUT_ONNX_TYPE:
            raise EmbeddingServiceError(
                f"Incompatible ONNX input '{name}' type for '{model_path}': "
                f"expected '{EXPECTED_INPUT_ONNX_TYPE}', got '{inp.type}'."
            )
        if not inp.shape or len(inp.shape) != 2:
            raise EmbeddingServiceError(
                f"Incompatible ONNX input '{name}' rank for '{model_path}': "
                f"expected 2D [batch_size, sequence_length], got {inp.shape}."
            )

    outputs = session.get_outputs()
    output_map = {out.name: out for out in outputs}
    if EXPECTED_OUTPUT_NAME not in output_map:
        raise EmbeddingServiceError(
            f"Incompatible ONNX outputs for '{model_path}': missing '{EXPECTED_OUTPUT_NAME}', "
            f"found {tuple(output_map.keys())}."
        )

    out = output_map[EXPECTED_OUTPUT_NAME]
    if out.type != EXPECTED_OUTPUT_ONNX_TYPE:
        raise EmbeddingServiceError(
            f"Incompatible ONNX output '{EXPECTED_OUTPUT_NAME}' type for '{model_path}': "
            f"expected '{EXPECTED_OUTPUT_ONNX_TYPE}', got '{out.type}'."
        )
    if not out.shape or len(out.shape) != 3:
        raise EmbeddingServiceError(
            f"Incompatible ONNX output '{EXPECTED_OUTPUT_NAME}' rank for '{model_path}': "
            f"expected 3D [batch_size, sequence_length, {EMBEDDING_DIMENSION}], got {out.shape}."
        )
    dim = out.shape[2]
    if isinstance(dim, int) and dim != EMBEDDING_DIMENSION:
        raise EmbeddingServiceError(
            f"Incompatible ONNX output '{EXPECTED_OUTPUT_NAME}' hidden dimension for '{model_path}': "
            f"expected {EMBEDDING_DIMENSION}, got {dim}."
        )


def get_onnx_session(model_path: Optional[Path] = None) -> ort.InferenceSession:
    """
    Lazily loads and validates the all-MiniLM-L6-v2 FP32 ONNX Runtime session once
    per model path using `CPUExecutionProvider`.
    """
    resolved_path = Path(model_path or DEFAULT_MODEL_PATH).resolve()
    cache_key = str(resolved_path)

    with _session_lock:
        cached = _session_cache.get(cache_key)
        if cached is not None:
            return cached

        if not resolved_path.exists() or not resolved_path.is_file():
            raise EmbeddingServiceError(
                f"ONNX model artifact not found at '{resolved_path}'. "
                "Place the pinned all-MiniLM-L6-v2 model.onnx file under Backend/models/all-MiniLM-L6-v2/."
            )

        try:
            session = ort.InferenceSession(
                str(resolved_path),
                providers=["CPUExecutionProvider"],
            )
        except Exception as exc:
            raise EmbeddingServiceError(
                f"Failed to initialize ONNX Runtime session from '{resolved_path}': {exc}"
            ) from exc

        _validate_session_metadata(session, resolved_path)
        _session_cache[cache_key] = session
        logger.info(
            "Initialized ONNX Runtime embedding session from '%s' (providers=%s).",
            resolved_path,
            session.get_providers(),
        )
        return session


# ==============================================================================
# Tokenization, Dynamic Padding, Mean Pooling & L2 Normalization
# ==============================================================================


def _tokenize_and_pad_batch(
    batch_texts: Sequence[str],
    global_start_index: int = 0,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Tokenizes a batch using the shared `get_wordpiece_tokenizer()` with truncation disabled,
    enforces the 256-token model limit without silent truncation, preserves [CLS]/[SEP],
    and dynamically pads each batch to its longest sequence using [PAD] token ID 0.
    """
    try:
        tokenizer = get_wordpiece_tokenizer()
    except Exception as exc:
        raise EmbeddingServiceError(
            f"Failed to load shared WordPiece tokenizer for '{EMBEDDING_MODEL_ID}': {exc}"
        ) from exc

    pad_id = tokenizer.token_to_id("[PAD]")
    cls_id = tokenizer.token_to_id("[CLS]")
    sep_id = tokenizer.token_to_id("[SEP]")
    if pad_id != PAD_TOKEN_ID:
        raise EmbeddingServiceError(
            f"Unexpected [PAD] token ID {pad_id}; expected {PAD_TOKEN_ID}."
        )
    if cls_id is None or sep_id is None:
        raise EmbeddingServiceError("Tokenizer is missing required [CLS] or [SEP] token IDs.")

    encodings = tokenizer.encode_batch(list(batch_texts), add_special_tokens=True)

    seq_lengths: List[int] = []
    for local_idx, enc in enumerate(encodings):
        seq_len = len(enc.ids)
        global_idx = global_start_index + local_idx
        if seq_len < SPECIAL_TOKENS_COUNT or enc.ids[0] != cls_id or enc.ids[-1] != sep_id:
            raise EmbeddingServiceError(
                f"Tokenization for chunk at index {global_idx} did not preserve [CLS]/[SEP] boundaries."
            )
        if seq_len > MAX_MODEL_INPUT_TOKENS:
            raise ValueError(
                f"Chunk at index {global_idx} exceeds maximum model input length "
                f"({seq_len} > {MAX_MODEL_INPUT_TOKENS} tokens including [CLS]/[SEP]). "
                "Silent truncation is disabled."
            )
        seq_lengths.append(seq_len)

    batch_len = len(encodings)
    max_seq_len = max(seq_lengths)

    input_ids = np.full((batch_len, max_seq_len), PAD_TOKEN_ID, dtype=np.int64)
    attention_mask = np.zeros((batch_len, max_seq_len), dtype=np.int64)
    token_type_ids = np.zeros((batch_len, max_seq_len), dtype=np.int64)

    for row_idx, enc in enumerate(encodings):
        seq_len = len(enc.ids)
        input_ids[row_idx, :seq_len] = enc.ids
        attention_mask[row_idx, :seq_len] = enc.attention_mask
        if enc.type_ids and len(enc.type_ids) == seq_len:
            token_type_ids[row_idx, :seq_len] = enc.type_ids

    return input_ids, attention_mask, token_type_ids


def _mean_pool_and_normalize(
    last_hidden_state: np.ndarray,
    attention_mask: np.ndarray,
) -> np.ndarray:
    """Applies attention-mask-aware mean pooling and L2 normalization per vector."""
    if (
        not isinstance(last_hidden_state, np.ndarray)
        or last_hidden_state.ndim != 3
        or last_hidden_state.shape[2] != EMBEDDING_DIMENSION
    ):
        shape = getattr(last_hidden_state, "shape", None)
        raise EmbeddingServiceError(
            f"Expected ONNX output shape [batch_size, sequence_length, {EMBEDDING_DIMENSION}], "
            f"got {shape}."
        )
    if last_hidden_state.shape[:2] != attention_mask.shape:
        raise EmbeddingServiceError(
            f"Output batch/sequence shape {last_hidden_state.shape[:2]} does not match "
            f"attention_mask shape {attention_mask.shape}."
        )
    if not np.all(np.isfinite(last_hidden_state)):
        raise EmbeddingServiceError("ONNX model produced non-finite last_hidden_state values.")

    mask_expanded = np.expand_dims(attention_mask, axis=-1).astype(np.float64)
    token_counts = mask_expanded.sum(axis=1)
    if np.any(token_counts <= 0):
        raise EmbeddingServiceError("Encountered sequence with zero non-padding attention tokens.")

    pooled = (last_hidden_state.astype(np.float64) * mask_expanded).sum(axis=1) / np.maximum(
        token_counts, 1e-9
    )

    norms = np.linalg.norm(pooled, axis=1, keepdims=True)
    if np.any(norms <= 1e-12) or not np.all(np.isfinite(norms)):
        raise EmbeddingServiceError("Encountered zero-norm or non-finite pooled embedding vector.")

    normalized = (pooled / norms).astype(np.float32)

    if normalized.shape != (last_hidden_state.shape[0], EMBEDDING_DIMENSION):
        raise EmbeddingServiceError(
            f"Unexpected normalized embedding shape {normalized.shape}."
        )
    if not np.all(np.isfinite(normalized)):
        raise EmbeddingServiceError("Normalized embeddings contain non-finite values.")

    final_norms = np.linalg.norm(normalized, axis=1)
    if not np.allclose(final_norms, 1.0, atol=1e-4, rtol=0.0):
        raise EmbeddingServiceError(
            f"Normalized embedding L2 norms drifted outside unit tolerance: {final_norms.tolist()}"
        )

    return normalized


def _embed_batch(
    session: ort.InferenceSession,
    batch_texts: Sequence[str],
    global_start_index: int = 0,
) -> np.ndarray:
    """Tokenizes, pads, runs ONNX inference, mean-pools, and L2-normalizes a single batch."""
    input_ids, attention_mask, token_type_ids = _tokenize_and_pad_batch(
        batch_texts,
        global_start_index=global_start_index,
    )

    try:
        outputs = session.run(
            [EXPECTED_OUTPUT_NAME],
            {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
                "token_type_ids": token_type_ids,
            },
        )
    except Exception as exc:
        raise EmbeddingServiceError(f"ONNX Runtime inference failed: {exc}") from exc

    if not outputs:
        raise EmbeddingServiceError("ONNX Runtime returned no output tensors.")

    return _mean_pool_and_normalize(outputs[0], attention_mask)


# ==============================================================================
# Public Embedding API
# ==============================================================================


def embed_texts(
    texts: Sequence[str],
    batch_size: int = DEFAULT_BATCH_SIZE,
    *,
    model_path: Optional[Path] = None,
) -> np.ndarray:
    """
    Generates L2-normalized 384-dimensional float32 embeddings for a sequence of texts,
    preserving exact input order and count.

    - Returns shape `(0, 384)` float32 array for an empty input list.
    - Rejects non-string or empty/whitespace-only texts cleanly.
    - Reuses the singleton ONNX Runtime session and shared WordPiece tokenizer across batches.
    """
    if isinstance(texts, (str, bytes)):
        raise ValueError(
            "embed_texts() expects a sequence of strings, not a single str/bytes; "
            "use embed_text() for a single input."
        )
    if isinstance(batch_size, bool) or not isinstance(batch_size, int) or batch_size <= 0:
        raise ValueError(f"batch_size must be a positive integer, got {batch_size!r}.")

    text_list = list(texts)
    if not text_list:
        return np.empty((0, EMBEDDING_DIMENSION), dtype=np.float32)

    for idx, text in enumerate(text_list):
        if not isinstance(text, str):
            raise ValueError(
                f"Input text at index {idx} must be a str, got {type(text).__name__}."
            )
        if not text.strip():
            raise ValueError(f"Input text at index {idx} is empty or whitespace-only.")

    session = get_onnx_session(model_path=model_path)

    batch_embeddings: List[np.ndarray] = []
    for start in range(0, len(text_list), batch_size):
        batch = text_list[start : start + batch_size]
        batch_embeddings.append(
            _embed_batch(session, batch, global_start_index=start)
        )

    result = (
        batch_embeddings[0]
        if len(batch_embeddings) == 1
        else np.vstack(batch_embeddings).astype(np.float32, copy=False)
    )

    if result.shape != (len(text_list), EMBEDDING_DIMENSION) or result.dtype != np.float32:
        raise EmbeddingServiceError(
            f"Final embedding matrix mismatch: expected ({len(text_list)}, {EMBEDDING_DIMENSION}) "
            f"float32, got {result.shape} {result.dtype}."
        )
    return result


def embed_text(
    text: str,
    *,
    model_path: Optional[Path] = None,
) -> np.ndarray:
    """
    Generates a single L2-normalized 384-dimensional float32 embedding vector
    using the shared batch embedding implementation.
    """
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}.")
    if not text.strip():
        raise ValueError("text must not be empty or whitespace-only.")
    return embed_texts([text], batch_size=1, model_path=model_path)[0]


def embed_chunks(
    chunks: Sequence[KnowledgeChunkDraft],
    batch_size: int = DEFAULT_BATCH_SIZE,
    *,
    model_path: Optional[Path] = None,
) -> np.ndarray:
    """
    Validates D3.2 `KnowledgeChunkDraft` objects (including `embedding_model` and
    `token_estimate`) and embeds their `chunk_text` values in order.
    """
    if isinstance(batch_size, bool) or not isinstance(batch_size, int) or batch_size <= 0:
        raise ValueError(f"batch_size must be a positive integer, got {batch_size!r}.")

    chunk_list = list(chunks)
    if not chunk_list:
        return np.empty((0, EMBEDDING_DIMENSION), dtype=np.float32)

    texts: List[str] = []
    for idx, chunk in enumerate(chunk_list):
        if not isinstance(chunk, KnowledgeChunkDraft):
            raise ValueError(
                f"Chunk at index {idx} must be a KnowledgeChunkDraft, got {type(chunk).__name__}."
            )
        if chunk.embedding_model != EMBEDDING_MODEL_ID:
            raise ValueError(
                f"Chunk at index {idx} targets model '{chunk.embedding_model}', "
                f"expected '{EMBEDDING_MODEL_ID}'."
            )
        if chunk.token_estimate < 1 or chunk.token_estimate > HARD_CONTENT_TOKEN_LIMIT:
            raise ValueError(
                f"Chunk at index {idx} has invalid token_estimate={chunk.token_estimate} "
                f"(expected 1..{HARD_CONTENT_TOKEN_LIMIT})."
            )
        texts.append(chunk.chunk_text)

    return embed_texts(texts, batch_size=batch_size, model_path=model_path)
