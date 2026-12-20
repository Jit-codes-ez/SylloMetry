import hashlib
import logging
import math
import numbers
import re
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from pydantic import BaseModel, Field, model_validator
from tokenizers import Tokenizer

logger = logging.getLogger("app.services.chunking")

# ==============================================================================
# Model & Tokenizer Configuration (D3.2 / D3.3 Shared Contract)
# ==============================================================================

EMBEDDING_MODEL_ID = "sentence-transformers/all-MiniLM-L6-v2"

_BACKEND_DIR = Path(__file__).resolve().parent.parent.parent
DEFAULT_TOKENIZER_PATH = _BACKEND_DIR / "models" / "all-MiniLM-L6-v2" / "tokenizer.json"

MAX_MODEL_INPUT_TOKENS = 256       # Encoder hard cap inclusive of [CLS] and [SEP]
SPECIAL_TOKENS_COUNT = 2           # [CLS] + [SEP]
TARGET_CHUNK_TOKENS_MIN = 180
TARGET_CHUNK_TOKENS_MAX = 220
HARD_CONTENT_TOKEN_LIMIT = 240     # Leaves >= 16-token buffer below 256 total model tokens
OVERLAP_MIN_TOKENS = 25
OVERLAP_TARGET_TOKENS = 30
OVERLAP_MAX_TOKENS = 35
MIN_CHUNK_TOKENS = 40

ALLOWED_SOURCE_TYPES = ("industry", "job_description", "academic")
EMBEDDING_DIMENSION = 384

# Consistent cross-source chunk category taxonomy (QF, JD, Academic)
CHUNK_CATEGORIES = (
    "overview_metadata",
    "competency_criteria",
    "knowledge_understanding",
    "skills_requirements",
    "responsibilities_tasks",
    "assessment_evaluation",
    "resources_reference",
    "general_section",
)


class KnowledgeChunkDraft(BaseModel):
    """
    Unified deterministic D3.2 chunk representation mapped into:
      - `public.knowledge_base` (14 columns; `industry` and `job_description` chunks)
      - `public.academic_chunks` (13 columns; user-owned `academic` chunks)
    (excluding DB-generated `chunk_id` and D3.3 `embedding` vector until serialization).
    """

    source_type: str = Field(..., description="'industry', 'job_description', or 'academic'")
    industry_document_id: Optional[int] = None
    job_description_id: Optional[int] = None
    academic_document_id: Optional[int] = None
    user_id: Optional[str] = None
    page_number: int = Field(..., ge=1)
    page_span_end: int = Field(..., ge=1)
    chunk_index: int = Field(..., ge=0)
    section_name: Optional[str] = Field(default=None, max_length=255)
    chunk_category: str
    chunk_text: str = Field(..., min_length=1)
    token_estimate: int = Field(..., ge=1, le=HARD_CONTENT_TOKEN_LIMIT)
    content_hash: str = Field(..., min_length=64, max_length=64)
    embedding_model: str = Field(default=EMBEDDING_MODEL_ID, max_length=100)

    @model_validator(mode="after")
    def _validate_provenance_consistency(self) -> "KnowledgeChunkDraft":
        if self.source_type not in ALLOWED_SOURCE_TYPES:
            raise ValueError(f"Invalid source_type '{self.source_type}'.")
        if self.page_span_end < self.page_number:
            raise ValueError("page_span_end must be >= page_number.")
        if self.chunk_category not in CHUNK_CATEGORIES:
            raise ValueError(f"Invalid chunk_category '{self.chunk_category}'.")
        return self


# ==============================================================================
# Thread-Safe Singleton WordPiece Tokenizer Loader (Zero PyTorch Dependency)
# ==============================================================================

_tokenizer_lock = threading.Lock()
_tokenizer_cache: Dict[str, Any] = {}


def get_wordpiece_tokenizer(
    tokenizer_path: Optional[Path] = None,
    truncation_max_length: Optional[int] = None,
):
    """
    Loads and compiles the standalone HuggingFace `tokenizers` WordPiece tokenizer
    for `sentence-transformers/all-MiniLM-L6-v2` once per configuration.

    Setting `truncation_max_length=None` disables the baked-in 128-token truncation in
    `tokenizer.json` so chunk token counts are exact and never silently truncated.
    Compatible with the future ONNX embedding service (pass `truncation_max_length=256`).
    """
    resolved_path = Path(tokenizer_path or DEFAULT_TOKENIZER_PATH).resolve()
    cache_key = f"{resolved_path}::{truncation_max_length}"

    with _tokenizer_lock:
        cached = _tokenizer_cache.get(cache_key)
        if cached is not None:
            return cached

        if not resolved_path.exists():
            raise FileNotFoundError(
                f"Tokenizer artifact not found at '{resolved_path}'. "
                "Place the all-MiniLM-L6-v2 tokenizer.json file under Backend/models/all-MiniLM-L6-v2/."
            )

        tok = Tokenizer.from_file(str(resolved_path))
        tok.padding = None
        if truncation_max_length is None:
            tok.truncation = None
        else:
            from tokenizers import Truncation
            tok.truncation = Truncation(max_length=int(truncation_max_length))

        compiled = tok.compile()
        _tokenizer_cache[cache_key] = compiled
        logger.info(
            "Initialized compiled WordPiece tokenizer from '%s' (truncation=%s).",
            resolved_path,
            truncation_max_length,
        )
        return compiled


def count_content_tokens(text: str, compiled_tokenizer=None) -> int:
    """Exact content-token count excluding [CLS]/[SEP] special tokens."""
    if not text:
        return 0
    tok = compiled_tokenizer or get_wordpiece_tokenizer()
    return len(tok.encode(text, add_special_tokens=False).ids)


def count_model_input_tokens(text: str, compiled_tokenizer=None) -> int:
    """Exact encoder input-token count including [CLS] and [SEP] special tokens."""
    if not text:
        return SPECIAL_TOKENS_COUNT
    tok = compiled_tokenizer or get_wordpiece_tokenizer()
    return len(tok.encode(text, add_special_tokens=True).ids)


def normalize_chunk_text_for_hash(text: str) -> str:
    """Canonical text normalization before SHA-256 hashing."""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in (text or "").splitlines()]
    non_empty = [ln for ln in lines if ln]
    return "\n".join(non_empty)


def compute_content_hash(text: str) -> str:
    """Computes deterministic SHA-256 hex digest of normalized chunk text."""
    normalized = normalize_chunk_text_for_hash(text)
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


# ==============================================================================
# Deterministic Heading Detection & Category Classification
# ==============================================================================

# Dotted Table-of-Contents leader lines (e.g. "Section 1: Basic Details ...... 2")
_TOC_LEADER_RE = re.compile(r"\.{4,}\s*\d*\s*$")
_PURE_PAGE_NUM_RE = re.compile(r"^(?:page\s*)?\d+(?:\s*(?:/|of)\s*\d+)?$", re.IGNORECASE)
_BULLET_PREFIX_RE = re.compile(
    r"^(?:[•\-\*▪◦●–+]|\(?[0-9]{1,2}[.)](?!\d)|\(?[a-zA-Z][.)])\s+"
)
_SYMBOL_BULLET_RE = re.compile(r"^[•\-\*▪◦●–+]\s+")

# Qualification File structural headings
_QF_HEADING_PATTERNS = [
    re.compile(r"^Section\s+\d+\s*[:.\-\s].+", re.IGNORECASE),
    re.compile(r"^Section\s+\d+\s*$", re.IGNORECASE),
    re.compile(r"^Annexure(?:[-\s]+[IVX\d]+)?\s*(?:[:.\-]\s*.+)?$", re.IGNORECASE),
    re.compile(r"^NOS(?:\s+ID)?\s*[:.\-\s].+", re.IGNORECASE),
    re.compile(r"^Brief\s+Description\s+of\s+(?:the\s+)?(?:Standalone\s+)?NOS\b.*", re.IGNORECASE),
    re.compile(r"^Module(?:\s+\d+)?\s*[:.\-\s].+", re.IGNORECASE),
    re.compile(r"^Unit(?:\s+[IVX\d]+)?\s*[:.\-\s].+", re.IGNORECASE),
    re.compile(
        r"^(?:\d+(?:\.\d+)?\.?\s*)?(?:"
        r"Performance\s+Criteria|"
        r"Knowledge\s+and\s+Understanding(?:\s*\(KU\))?|"
        r"Professional\s+(?:Theoretical\s+)?Knowledge(?:/Process)?|"
        r"Professional\s+Skills?|"
        r"(?:Detailed\s+)?Assessment\s+(?:Criteria|Strategy)|"
        r"Evidence\s+of\s+Level|"
        r"Key\s+Learning\s+Outcomes?|"
        r"Model\s+Curriculum|"
        r"Tools\s+and\s+Equipment(?:\s*\(.*\))?|"
        r"Industry\s+Validations?(?:\s+Summary)?|"
        r"Blended\s+Learning|"
        r"Training\s+(?:Details|Related)|"
        r"Assessment\s+Related|"
        r"Acronyms?\s+and\s+Glossary|"
        r"Basic\s+Details"
        r")\b.*$",
        re.IGNORECASE,
    ),
]

# Job Description structural headings (avoid matching standalone skill names like "React 18" or "Docker")
_JD_HEADING_RE = re.compile(
    r"^(?:\d+\.\s*)?("
    r"Employer\s+Name|"
    r"Job\s+Summary(?:\s*/\s*Role\s+Overview)?|"
    r"Role\s+Overview|"
    r"About\s+(?:the\s+Role|the\s+Company|Us)|"
    r"Roles?\s+and\s+Responsibilities|"
    r"Key\s+Responsibilities|"
    r"Responsibilities|"
    r"Job\s+Duties|"
    r"Minimum\s+Qualifications|"
    r"Preferred\s+Qualifications|"
    r"Educational?\s+Qualifications|"
    r"Qualifications|"
    r"Technical\s+Skills|"
    r"Core\s+Skills|"
    r"Required\s+Skills|"
    r"Key\s+Skills|"
    r"Skills(?:\s*(?:&|and)\s*Competencies)?|"
    r"Requirements|"
    r"Experience(?:\s+(?:&|and)\s+Qualifications)?|"
    r"Additional\s+Relevant\s+Information"
    r")(?:\s*[:\-–/]\s*.*)?$",
    re.IGNORECASE,
)

# Academic syllabus structural headings (future integration)
_ACADEMIC_HEADING_RE = re.compile(
    r"^(?:\d+\.\s*)?("
    r"Course\s+(?:Code|Title|Description|Objectives?|Outcomes?)|"
    r"Syllabus|"
    r"Learning\s+Outcomes?|"
    r"(?:Unit|Module|Chapter)\s+[IVX\d]+(?:\s*[:.\-]\s*.+)?|"
    r"Lab(?:oratory)?\s+Exercises?|"
    r"Practicals?|"
    r"Assessment\s+(?:Scheme|Methods?|Pattern)|"
    r"Grading(?:\s+Policy)?|"
    r"Textbooks?|"
    r"References?"
    r")\s*:?.*$",
    re.IGNORECASE,
)


def _is_toc_or_boilerplate_line(line: str) -> bool:
    s = line.strip()
    if not s:
        return True
    if _TOC_LEADER_RE.search(s):
        return True
    if _PURE_PAGE_NUM_RE.match(s):
        return True
    return False


def detect_section_heading(line: str, source_type: str = "industry") -> Optional[str]:
    """
    Deterministically detects structural section headings from cleaned line text
    without LLM calls. Returns cleaned section name (<= 255 chars) or None.
    """
    s = line.strip()
    if not s or len(s) > 140:
        return None
    if _is_toc_or_boilerplate_line(s):
        return None
    # Reject symbolic bullets, while allowing numbered headings like '4. Skills' or '2. Job Summary'
    if _SYMBOL_BULLET_RE.match(s):
        return None
    # Sentences ending in a full stop are almost never standalone section headings
    if s.endswith(".") and not re.search(r"\b(?:v\d+\.\d+|e\.g|i\.e|etc)\.$", s, re.I):
        return None

    matched = False
    if source_type == "job_description":
        if _JD_HEADING_RE.match(s):
            matched = True
        elif any(pat.match(s) for pat in _QF_HEADING_PATTERNS[:4]):
            matched = True
    elif source_type == "academic":
        if _ACADEMIC_HEADING_RE.match(s) or _JD_HEADING_RE.match(s):
            matched = True
    else:
        if any(pat.match(s) for pat in _QF_HEADING_PATTERNS) or _JD_HEADING_RE.match(s):
            matched = True

    if not matched:
        return None

    clean_heading = re.sub(r"\s+", " ", s).strip(" :-\t")
    if not clean_heading:
        return None
    return clean_heading[:255]


def classify_chunk_category(section_name: Optional[str], chunk_text: str) -> str:
    """
    Deterministic cross-source chunk classifier consistent across QF, JD, and Academic.
    Classifies primarily by structural section semantics rather than technical keyword presence.
    """
    sec = (section_name or "").strip().lower()
    head_preview = " ".join((chunk_text or "").splitlines()[:2]).strip().lower()
    signal = sec or head_preview

    if not signal:
        return "general_section"

    if any(k in signal for k in (
        "assessment criteria", "detailed assessment", "assessment strategy",
        "assessment related", "grading", "evaluation", "assessment scheme", "assessment pattern",
    )):
        return "assessment_evaluation"

    if any(k in signal for k in (
        "tools and equipment", "model curriculum", "blended learning", "training details",
        "training related", "industry validation", "acronym", "glossary", "textbook", "reference",
    )):
        return "resources_reference"

    if any(k in signal for k in (
        "performance criteria", "learning outcome", "course outcome", "course objective",
        "lab exercise", "laboratory exercise", "practical", "nos ", "nos id",
    )) or re.match(r"^nos\b", signal):
        return "competency_criteria"

    if any(k in signal for k in (
        "knowledge and understanding", "theoretical knowledge", "professional knowledge",
        "evidence of level", "module", "unit ", "syllabus", "chapter",
    )):
        return "knowledge_understanding"

    if any(k in signal for k in (
        "roles and responsibilities", "responsibilities", "key responsibilities",
        "job duties", "professional skills",
    )):
        return "responsibilities_tasks"

    if any(k in signal for k in (
        "technical skills", "core skills", "required skills", "key skills",
        "skills", "requirements", "qualifications", "experience",
    )):
        return "skills_requirements"

    if any(k in signal for k in (
        "basic details", "employer name", "job summary", "role overview",
        "about the role", "about the company", "about us", "brief description",
        "additional relevant information", "course code", "course title", "course description",
        "annexure check list", "check list", "nsqf level justification", "ncrf/nsqf",
        "section 1", "section 4", "section 5", "section 6",
    )):
        return "overview_metadata"

    return "general_section"


# ==============================================================================
# Technical-Expression-Safe Splitting & Sentence Segmentation
# ==============================================================================

_ABBREV_END_RE = re.compile(
    r"(?:e\.g|i\.e|etc|vs|fig|no|nos|ref|dept|min|max|approx|incl|excl|dr|mr|ms|prof|sr|jr|st|v\d+)\.$",
    re.IGNORECASE,
)


def _split_sentences_preserve_tech(text: str) -> List[str]:
    """
    Splits text at sentence boundaries while preserving technical tokens such as
    Node.js, Vue.js, .NET, v2.1.0, decimals (3.11), and NCO codes (2522.0201).
    """
    stripped = text.strip()
    if not stripped:
        return []

    sentences: List[str] = []
    start = 0
    n = len(stripped)
    i = 0

    while i < n:
        ch = stripped[i]
        if ch in (".", "!", "?"):
            # Skip decimals or dot-joined technical suffixes like Node.js / 2522.0201
            prev_ch = stripped[i - 1] if i > 0 else ""
            next_ch = stripped[i + 1] if i + 1 < n else ""
            if ch == "." and (next_ch.isalnum() or (prev_ch.isdigit() and next_ch.isdigit())):
                i += 1
                continue

            # Candidate boundary only when followed by whitespace
            if i + 1 < n and stripped[i + 1].isspace():
                segment = stripped[start : i + 1].strip()
                if ch == "." and _ABBREV_END_RE.search(segment):
                    i += 1
                    continue

                # Advance across whitespace to inspect next non-space token
                j = i + 1
                while j < n and stripped[j].isspace():
                    j += 1
                if j < n:
                    nxt = stripped[j]
                    if nxt.isupper() or nxt in ("•", "-", "*") or nxt.isdigit():
                        if segment:
                            sentences.append(segment)
                        start = j
                        i = j
                        continue
        i += 1

    tail = stripped[start:].strip()
    if tail:
        sentences.append(tail)
    return sentences


def _split_by_words_to_limit(text: str, max_tokens: int, compiled_tokenizer) -> List[str]:
    """
    Splits an oversized sentence/item at word boundaries (or character boundaries as
    last-resort guard for an unspaced >max_tokens string) without losing any content
    and without ever decoding through lowercase WordPiece.
    """
    words = text.split(" ")
    pieces: List[str] = []
    current_words: List[str] = []

    for word in words:
        if not current_words:
            if count_content_tokens(word, compiled_tokenizer) <= max_tokens:
                current_words = [word]
            else:
                # Last resort: split single unspaced mega-token safely by character slices
                buf = ""
                for ch in word:
                    cand = buf + ch
                    if count_content_tokens(cand, compiled_tokenizer) <= max_tokens:
                        buf = cand
                    else:
                        if buf:
                            pieces.append(buf)
                        buf = ch
                if buf:
                    current_words = [buf]
            continue

        candidate = " ".join(current_words + [word])
        if count_content_tokens(candidate, compiled_tokenizer) <= max_tokens:
            current_words.append(word)
        else:
            pieces.append(" ".join(current_words))
            if count_content_tokens(word, compiled_tokenizer) <= max_tokens:
                current_words = [word]
            else:
                # Recurse single oversized unspaced token
                sub_parts = _split_by_words_to_limit(word, max_tokens, compiled_tokenizer)
                pieces.extend(sub_parts[:-1])
                current_words = [sub_parts[-1]] if sub_parts else []

    if current_words:
        pieces.append(" ".join(current_words))
    return pieces


def _split_oversized_unit(
    page_number: int,
    unit_text: str,
    max_tokens: int,
    compiled_tokenizer,
) -> List[Tuple[int, str, str]]:
    """
    Splits a single paragraph or bullet item exceeding `max_tokens` down the hierarchy:
    bullet/line -> sentence -> clause/word -> hard token boundary.
    """
    if count_content_tokens(unit_text, compiled_tokenizer) <= max_tokens:
        return [(page_number, unit_text, "unit")]

    # First try splitting internal newlines if multi-line block
    lines = [ln.strip() for ln in unit_text.splitlines() if ln.strip()]
    if len(lines) > 1:
        expanded: List[Tuple[int, str, str]] = []
        for ln in lines:
            expanded.extend(_split_oversized_unit(page_number, ln, max_tokens, compiled_tokenizer))
        return expanded

    # Next split at technical-safe sentence boundaries and pack sentences <= max_tokens
    sentences = _split_sentences_preserve_tech(unit_text)
    if len(sentences) > 1:
        packed: List[Tuple[int, str, str]] = []
        cur: List[str] = []
        for sent in sentences:
            if count_content_tokens(sent, compiled_tokenizer) > max_tokens:
                if cur:
                    packed.append((page_number, " ".join(cur), "sentence"))
                    cur = []
                for wp in _split_by_words_to_limit(sent, max_tokens, compiled_tokenizer):
                    packed.append((page_number, wp, "fragment"))
                continue
            cand = " ".join(cur + [sent]) if cur else sent
            if count_content_tokens(cand, compiled_tokenizer) <= max_tokens:
                cur.append(sent)
            else:
                packed.append((page_number, " ".join(cur), "sentence"))
                cur = [sent]
        if cur:
            packed.append((page_number, " ".join(cur), "sentence"))
        return packed

    # Single oversized sentence -> split on semicolon/comma clauses first, then words
    clauses = [c.strip() for c in re.split(r"(?<=[;,])\s+", unit_text) if c.strip()]
    if len(clauses) > 1:
        packed_clauses: List[Tuple[int, str, str]] = []
        cur_c: List[str] = []
        for cl in clauses:
            if count_content_tokens(cl, compiled_tokenizer) > max_tokens:
                if cur_c:
                    packed_clauses.append((page_number, " ".join(cur_c), "fragment"))
                    cur_c = []
                for wp in _split_by_words_to_limit(cl, max_tokens, compiled_tokenizer):
                    packed_clauses.append((page_number, wp, "fragment"))
                continue
            cand = " ".join(cur_c + [cl]) if cur_c else cl
            if count_content_tokens(cand, compiled_tokenizer) <= max_tokens:
                cur_c.append(cl)
            else:
                packed_clauses.append((page_number, " ".join(cur_c), "fragment"))
                cur_c = [cl]
        if cur_c:
            packed_clauses.append((page_number, " ".join(cur_c), "fragment"))
        return packed_clauses

    return [(page_number, wp, "fragment") for wp in _split_by_words_to_limit(unit_text, max_tokens, compiled_tokenizer)]


# ==============================================================================
# Page Parsing into Section-Scoped Semantic Units
# ==============================================================================

def _build_section_blocks(
    pages_data: List[Dict[str, Any]],
    source_type: str,
) -> List[Dict[str, Any]]:
    """
    Walks extracted pages in ascending `page_number` order, maintains cross-page
    section context, groups TOC leaders / paragraphs / list items cleanly, and
    returns ordered Section Blocks:
      [{"section_name": str | None, "units": [(page_number, text, kind), ...]}, ...]
    """
    ordered_pages = sorted(
        [p for p in pages_data if isinstance(p, dict) and p.get("page_number")],
        key=lambda p: int(p["page_number"]),
    )

    blocks: List[Dict[str, Any]] = []
    current_section: Optional[str] = None
    current_units: List[Tuple[int, str, str]] = []

    def _flush_block():
        if current_units:
            blocks.append(
                {
                    "section_name": current_section,
                    "units": list(current_units),
                }
            )
            current_units.clear()

    for page in ordered_pages:
        p_num = int(page["page_number"])
        raw_text = (page.get("text") or "").strip()
        if not raw_text or page.get("is_empty"):
            continue

        lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
        para_buffer: List[str] = []

        def _flush_para():
            if para_buffer:
                joined = " ".join(para_buffer).strip()
                if joined:
                    current_units.append((p_num, joined, "paragraph"))
                para_buffer.clear()

        for line in lines:
            if _PURE_PAGE_NUM_RE.match(line):
                continue

            # Keep TOC dotted lines grouped inside the same overview block without splitting headings
            if _TOC_LEADER_RE.search(line):
                _flush_para()
                clean_toc = re.sub(r"\.{3,}", " ", line).strip()
                clean_toc = re.sub(r"\s+", " ", clean_toc)
                if current_section is None:
                    current_section = "Table of Contents"
                current_units.append((p_num, clean_toc, "bullet"))
                continue

            heading = detect_section_heading(line, source_type=source_type)
            if (
                heading is not None
                and current_section is not None
                and ("check list" in current_section.lower() or "checklist" in current_section.lower())
                and heading.lower().startswith("annexure")
            ):
                # Inside an Annexure Check List table, 'Annexure: ...' rows are table items, not new sections
                heading = None

            if heading is not None:
                _flush_para()
                if current_section is not None and heading.lower() == current_section.lower():
                    # Repeated section banner at top of continuation page -> keep same section
                    continue
                _flush_block()
                current_section = heading
                # Include heading text as leading unit of its own section for semantic context
                current_units.append((p_num, line, "heading"))
                continue

            if _BULLET_PREFIX_RE.match(line):
                _flush_para()
                current_units.append((p_num, line, "bullet"))
                continue

            # Short standalone item lines (common in JD Skills lists or tabular labels)
            if len(line) <= 55 and not line.endswith(".") and not para_buffer:
                # Hold in para_buffer until we see whether next line continues prose
                para_buffer.append(line)
                # In JD Skills/list sections, keep short non-sentence items atomic
                if current_section and any(k in current_section.lower() for k in ("skill", "tool", "requirement", "equipment")):
                    _flush_para()
                continue

            para_buffer.append(line)
            if line.endswith((".", "!", "?", ":")):
                _flush_para()

        _flush_para()

    _flush_block()

    # Merge a tiny unheaded document-title preamble (e.g. "Java Fullstack" on page 1)
    # into the immediately following overview_metadata block so it is not an orphan 2-8 token chunk.
    if (
        len(blocks) >= 2
        and blocks[0]["section_name"] is None
        and classify_chunk_category(blocks[1]["section_name"], "") == "overview_metadata"
    ):
        preamble_text = " ".join(u[1] for u in blocks[0]["units"])
        if len(preamble_text.split()) <= 20:
            blocks[1]["units"] = blocks[0]["units"] + blocks[1]["units"]
            blocks.pop(0)

    return blocks


# ==============================================================================
# Intra-Section Overlap Extraction & Chunk Packing
# ==============================================================================

def _extract_section_overlap_units(
    units_in_prev_chunk: List[Tuple[int, str, str]],
    compiled_tokenizer,
    overlap_target: int = OVERLAP_TARGET_TOKENS,
    overlap_max: int = OVERLAP_MAX_TOKENS,
) -> List[Tuple[int, str, str]]:
    """
    Computes a trailing overlap (targeting 25-35 tokens) from the end of a chunk
    within the SAME section, preferring complete trailing sentences or short list items
    and never copying an entire huge paragraph.
    """
    # Exclude pure headings from overlap repetition
    candidates: List[Tuple[int, str, str]] = []
    for p_no, txt, kind in units_in_prev_chunk:
        if kind == "heading":
            continue
        sents = _split_sentences_preserve_tech(txt) if kind in ("paragraph", "sentence") else [txt]
        for s in sents:
            if s.strip():
                candidates.append((p_no, s.strip(), kind))

    if not candidates:
        return []

    selected: List[Tuple[int, str, str]] = []
    acc_tokens = 0

    for p_no, seg_text, kind in reversed(candidates):
        seg_toks = count_content_tokens(seg_text, compiled_tokenizer)
        if not selected:
            if seg_toks <= overlap_max:
                selected.append((p_no, seg_text, "overlap"))
                acc_tokens = seg_toks
                if acc_tokens >= OVERLAP_MIN_TOKENS:
                    break
            else:
                # Take word-tail of an oversized final sentence (~overlap_target tokens)
                words = seg_text.split(" ")
                tail_words: List[str] = []
                for w in reversed(words):
                    cand = " ".join([w] + tail_words)
                    ct = count_content_tokens(cand, compiled_tokenizer)
                    if ct <= overlap_max:
                        tail_words.insert(0, w)
                        if ct >= OVERLAP_MIN_TOKENS:
                            break
                    else:
                        break
                if tail_words:
                    selected.append((p_no, " ".join(tail_words), "overlap"))
                break
        else:
            if acc_tokens + seg_toks <= overlap_max:
                selected.insert(0, (p_no, seg_text, "overlap"))
                acc_tokens += seg_toks
                if acc_tokens >= overlap_target:
                    break
            else:
                break

    return selected


def _join_units(units: List[Tuple[int, str, str]]) -> str:
    """Joins units deterministically, keeping headings/bullets newline-separated."""
    if not units:
        return ""
    parts: List[str] = []
    for idx, (_, txt, kind) in enumerate(units):
        clean = txt.strip()
        if not clean:
            continue
        if idx == 0:
            parts.append(clean)
            continue
        prev_kind = units[idx - 1][2]
        sep = "\n" if (kind in ("bullet", "heading") or prev_kind in ("bullet", "heading", "overlap")) else "\n\n"
        parts.append(sep + clean)
    return "".join(parts).strip()


def chunk_extracted_pages(
    pages_data: List[Dict[str, Any]],
    source_type: str,
    *,
    industry_document_id: Optional[int] = None,
    job_description_id: Optional[int] = None,
    academic_document_id: Optional[int] = None,
    user_id: Optional[str] = None,
    compiled_tokenizer=None,
) -> List[KnowledgeChunkDraft]:
    """
    Deterministic, section-aware, WordPiece-tokenizer-bounded chunker operating directly
    on output from `extract_pages_from_bytes()`.

    Guarantees:
      - Zero LLM calls and zero silent truncation.
      - Every chunk satisfies content_tokens <= 240 and total_model_tokens <= 256.
      - Section boundaries are never crossed; overlap stays strictly within section.
      - Page provenance (`page_number`, `page_span_end`) and `chunk_index` are exact
        and 100% deterministic across repeated runs.
    """
    norm_source = (source_type or "").strip().lower()
    if norm_source not in ALLOWED_SOURCE_TYPES:
        raise ValueError(f"Unsupported source_type '{source_type}'. Expected one of {ALLOWED_SOURCE_TYPES}.")

    if not pages_data:
        return []

    tok = compiled_tokenizer or get_wordpiece_tokenizer()
    blocks = _build_section_blocks(pages_data, source_type=norm_source)

    raw_chunks: List[Dict[str, Any]] = []

    for block in blocks:
        sec_name = block["section_name"]

        # Normalize any single unit > HARD_CONTENT_TOKEN_LIMIT before packing
        expanded_units: List[Tuple[int, str, str]] = []
        for p_no, u_text, u_kind in block["units"]:
            if count_content_tokens(u_text, tok) > HARD_CONTENT_TOKEN_LIMIT:
                expanded_units.extend(
                    _split_oversized_unit(p_no, u_text, HARD_CONTENT_TOKEN_LIMIT, tok)
                )
            else:
                expanded_units.append((p_no, u_text, u_kind))

        if not expanded_units:
            continue

        section_chunks: List[List[Tuple[int, str, str]]] = []
        current_units: List[Tuple[int, str, str]] = []

        idx = 0
        while idx < len(expanded_units):
            unit = expanded_units[idx]
            if not current_units:
                current_units.append(unit)
                idx += 1
                continue

            candidate_units = current_units + [unit]
            cand_text = _join_units(candidate_units)
            cand_tokens = count_content_tokens(cand_text, tok)
            cur_tokens = count_content_tokens(_join_units(current_units), tok)

            should_pack = False
            if cand_tokens <= TARGET_CHUNK_TOKENS_MAX:
                should_pack = True
            elif cur_tokens < TARGET_CHUNK_TOKENS_MIN and cand_tokens <= HARD_CONTENT_TOKEN_LIMIT:
                should_pack = True

            if should_pack and count_model_input_tokens(cand_text, tok) <= MAX_MODEL_INPUT_TOKENS:
                current_units = candidate_units
                idx += 1
            else:
                # Finalize current chunk
                section_chunks.append(current_units)

                # Compute intra-section overlap (25-35 tokens) that safely fits with `unit`
                overlap_units = _extract_section_overlap_units(current_units, tok)
                next_seed = overlap_units + [unit]
                next_text = _join_units(next_seed)
                if (
                    count_content_tokens(next_text, tok) <= HARD_CONTENT_TOKEN_LIMIT
                    and count_model_input_tokens(next_text, tok) <= MAX_MODEL_INPUT_TOKENS
                ):
                    current_units = overlap_units + [unit]
                else:
                    # Trim overlap so the incoming unit always fits cleanly without exceeding 240
                    while overlap_units:
                        overlap_units.pop(0)
                        cand_o = _join_units(overlap_units + [unit])
                        if (
                            count_content_tokens(cand_o, tok) <= HARD_CONTENT_TOKEN_LIMIT
                            and count_model_input_tokens(cand_o, tok) <= MAX_MODEL_INPUT_TOKENS
                        ):
                            break
                    current_units = overlap_units + [unit]
                idx += 1

        if current_units:
            # Merge undersized trailing fragment (< MIN_CHUNK_TOKENS) with previous chunk
            # in the SAME section if combined chunk fits safely within HARD_CONTENT_TOKEN_LIMIT.
            if section_chunks:
                tail_only_units = [u for u in current_units if u[2] != "overlap"]
                tail_tokens = count_content_tokens(_join_units(tail_only_units or current_units), tok)
                if tail_tokens < MIN_CHUNK_TOKENS and tail_only_units:
                    merged_candidate = section_chunks[-1] + tail_only_units
                    merged_text = _join_units(merged_candidate)
                    if (
                        count_content_tokens(merged_text, tok) <= HARD_CONTENT_TOKEN_LIMIT
                        and count_model_input_tokens(merged_text, tok) <= MAX_MODEL_INPUT_TOKENS
                    ):
                        section_chunks[-1] = merged_candidate
                        current_units = []

            if current_units:
                section_chunks.append(current_units)

        for chunk_units in section_chunks:
            text_out = _join_units(chunk_units)
            if not text_out.strip():
                continue
            pages_covered = [u[0] for u in chunk_units]
            token_est = count_content_tokens(text_out, tok)
            model_toks = count_model_input_tokens(text_out, tok)
            if token_est > HARD_CONTENT_TOKEN_LIMIT or model_toks > MAX_MODEL_INPUT_TOKENS:
                raise RuntimeError(
                    f"Chunker invariant violation: token_estimate={token_est}, model_tokens={model_toks}"
                )

            raw_chunks.append(
                {
                    "section_name": sec_name,
                    "chunk_category": classify_chunk_category(sec_name, text_out),
                    "chunk_text": text_out,
                    "token_estimate": token_est,
                    "page_number": min(pages_covered),
                    "page_span_end": max(pages_covered),
                }
            )

    results: List[KnowledgeChunkDraft] = []
    for chunk_idx, item in enumerate(raw_chunks):
        results.append(
            KnowledgeChunkDraft(
                source_type=norm_source,
                industry_document_id=industry_document_id,
                job_description_id=job_description_id,
                academic_document_id=academic_document_id,
                user_id=user_id,
                page_number=item["page_number"],
                page_span_end=item["page_span_end"],
                chunk_index=chunk_idx,
                section_name=item["section_name"],
                chunk_category=item["chunk_category"],
                chunk_text=item["chunk_text"],
                token_estimate=item["token_estimate"],
                content_hash=compute_content_hash(item["chunk_text"]),
                embedding_model=EMBEDDING_MODEL_ID,
            )
        )

    return results


# ==============================================================================
# D3.4B Database Payload Mapping Helpers (`knowledge_base` / `academic_chunks`)
# ==============================================================================


def _validate_positive_int_id(value: Optional[int], field_name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"Chunk draft requires a valid positive integer '{field_name}'.")
    return value


def _validate_and_serialize_embedding(embedding: Optional[Any]) -> List[float]:
    """
    Validates an already-generated 384-dimensional finite embedding and serializes it
    into a PostgREST-compatible list of 384 Python floats. Never invokes ONNX inference.
    """
    if embedding is None:
        raise ValueError("Embedding is required and must be generated before mapping.")
    if isinstance(embedding, (str, bytes, bytearray, dict)):
        raise ValueError(f"Invalid embedding container type: {type(embedding).__name__}.")

    ndim = getattr(embedding, "ndim", None)
    if ndim is not None and ndim != 1:
        raise ValueError(
            f"Expected 1D {EMBEDDING_DIMENSION}-dimensional embedding, got {ndim}D."
        )

    try:
        raw_values = embedding.tolist() if hasattr(embedding, "tolist") else list(embedding)
    except TypeError as exc:
        raise ValueError(f"Embedding must be an iterable of {EMBEDDING_DIMENSION} numbers.") from exc

    if len(raw_values) != EMBEDDING_DIMENSION:
        raise ValueError(
            f"Expected {EMBEDDING_DIMENSION}-dimensional embedding, got {len(raw_values)} values."
        )

    serialized: List[float] = []
    for idx, val in enumerate(raw_values):
        if isinstance(val, bool) or not isinstance(val, numbers.Real):
            raise ValueError(
                f"Embedding value at index {idx} must be a real number, got {type(val).__name__}."
            )
        fval = float(val)
        if not math.isfinite(fval):
            raise ValueError(f"Embedding contains non-finite value at index {idx}: {val!r}.")
        serialized.append(fval)

    return serialized


def _validate_common_draft_fields(draft: KnowledgeChunkDraft) -> KnowledgeChunkDraft:
    if not isinstance(draft, KnowledgeChunkDraft):
        raise ValueError(f"Expected KnowledgeChunkDraft, got {type(draft).__name__}.")
    if draft.page_number < 1 or draft.page_span_end < draft.page_number:
        raise ValueError(
            f"Invalid page span ({draft.page_number}..{draft.page_span_end}) in chunk draft."
        )
    if draft.chunk_index < 0:
        raise ValueError(f"Invalid negative chunk_index={draft.chunk_index} in chunk draft.")
    if not isinstance(draft.chunk_category, str) or not draft.chunk_category.strip():
        raise ValueError("Chunk draft chunk_category must be non-empty.")
    if not isinstance(draft.chunk_text, str) or not draft.chunk_text.strip():
        raise ValueError("Chunk draft chunk_text must be non-empty.")
    if draft.token_estimate < 1 or draft.token_estimate > HARD_CONTENT_TOKEN_LIMIT:
        raise ValueError(
            f"Invalid token_estimate={draft.token_estimate}; expected 1..{HARD_CONTENT_TOKEN_LIMIT}."
        )
    if not isinstance(draft.content_hash, str) or not draft.content_hash.strip():
        raise ValueError("Chunk draft content_hash must be non-empty.")
    if not isinstance(draft.embedding_model, str) or not draft.embedding_model.strip():
        raise ValueError("Chunk draft embedding_model must be non-empty.")
    return draft


def _build_common_payload(
    draft: KnowledgeChunkDraft,
    serialized_embedding: List[float],
) -> Dict[str, Any]:
    return {
        "page_number": draft.page_number,
        "page_span_end": draft.page_span_end,
        "chunk_index": draft.chunk_index,
        "section_name": draft.section_name,
        "chunk_category": draft.chunk_category,
        "chunk_text": draft.chunk_text,
        "token_estimate": draft.token_estimate,
        "content_hash": draft.content_hash,
        "embedding": serialized_embedding,
        "embedding_model": draft.embedding_model,
    }


def to_knowledge_base_record(
    draft: KnowledgeChunkDraft,
    embedding: Optional[Any] = None,
) -> Dict[str, Any]:
    """
    Maps a QF (`industry`) or JD (`job_description`) `KnowledgeChunkDraft` and its
    precomputed 384-dimensional embedding into a 13-field insert record for
    `public.knowledge_base` (excluding DB-generated `chunk_id`).
    """
    _validate_common_draft_fields(draft)

    if draft.source_type == "academic":
        raise ValueError(
            "Academic chunk drafts cannot be mapped to public.knowledge_base; "
            "use to_academic_chunks_record() instead."
        )
    if draft.source_type not in ("industry", "job_description"):
        raise ValueError(f"Unsupported knowledge_base source_type '{draft.source_type}'.")

    if draft.academic_document_id is not None or draft.user_id is not None:
        raise ValueError(
            "Industry/JD chunk drafts must not carry academic_document_id or user_id."
        )

    if draft.source_type == "industry":
        industry_id = _validate_positive_int_id(draft.industry_document_id, "industry_document_id")
        if draft.job_description_id is not None:
            raise ValueError("Industry chunk draft must not carry job_description_id.")
        job_id = None
    else:
        job_id = _validate_positive_int_id(draft.job_description_id, "job_description_id")
        if draft.industry_document_id is not None:
            raise ValueError("Job description chunk draft must not carry industry_document_id.")
        industry_id = None

    serialized_embedding = _validate_and_serialize_embedding(embedding)
    payload: Dict[str, Any] = {
        "source_type": draft.source_type,
        "industry_document_id": industry_id,
        "job_description_id": job_id,
    }
    payload.update(_build_common_payload(draft, serialized_embedding))
    return payload


def to_academic_chunks_record(
    draft: KnowledgeChunkDraft,
    embedding: Optional[Any] = None,
) -> Dict[str, Any]:
    """
    Maps an `academic` `KnowledgeChunkDraft` and its precomputed 384-dimensional embedding
    into a 12-field insert record for `public.academic_chunks` (excluding DB-generated `chunk_id`).
    """
    _validate_common_draft_fields(draft)

    if draft.source_type != "academic":
        raise ValueError(
            f"Only 'academic' chunk drafts can be mapped to public.academic_chunks "
            f"(got source_type='{draft.source_type}')."
        )
    if draft.industry_document_id is not None or draft.job_description_id is not None:
        raise ValueError(
            "Academic chunk drafts must not carry industry_document_id or job_description_id."
        )

    academic_id = _validate_positive_int_id(draft.academic_document_id, "academic_document_id")
    if not isinstance(draft.user_id, str) or not draft.user_id.strip():
        raise ValueError("Academic chunk draft requires a non-empty user_id.")

    serialized_embedding = _validate_and_serialize_embedding(embedding)
    payload: Dict[str, Any] = {
        "academic_document_id": academic_id,
        "user_id": draft.user_id.strip(),
    }
    payload.update(_build_common_payload(draft, serialized_embedding))
    return payload
