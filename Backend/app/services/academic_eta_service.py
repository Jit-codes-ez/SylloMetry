"""
Academic Syllabus Extraction Time Estimator (Phase 2).

Derives initial and live-refined extraction duration and remaining-time estimates
from Phase 1 timing telemetry persisted in `review_staging.db` (`summary_data`)
without changing extraction behavior, database schemas, or API contracts.
"""

from __future__ import annotations

import logging
import math
import statistics
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional, Tuple

import app.services.review_session_store as staging_store
from app.schemas.academic_documents import AcademicAnalysisEstimate
from app.services.review_session_store import SOURCE_ACADEMIC, list_completed_academic_timing_samples
from app.services.skill_extraction_service import (
    ACADEMIC_STAGE_ANALYZING,
    ACADEMIC_STAGE_EXTRACTING,
    ACADEMIC_STAGE_PREPARING,
    resolve_academic_stage_label,
)

logger = logging.getLogger("app.services.academic_eta")

TARGET_HISTORICAL_SAMPLES = 30
RAW_HISTORY_FETCH_LIMIT = 150
MIN_WARM_SAMPLES = 5
HIGH_CONFIDENCE_MIN_SAMPLES = 10
MIN_BUCKET_SAMPLES = 3

INTER_WINDOW_THROTTLE_SECONDS = 6.0
WINDOW_PAGE_SIZE = 2
COLD_START_PREP_BASE_SECONDS = 2.0
COLD_START_PREP_PER_PAGE_SECONDS = 0.15
COLD_START_LLM_PER_WINDOW_SECONDS = 6.0
DEFAULT_FINALIZATION_SECONDS = 0.5
SHRINKAGE_PRIOR_STRENGTH = 3.0
CONSISTENCY_TOLERANCE_SECONDS = 2.0

BASELINE_CACHE_TTL_SECONDS = 30.0
_cache_lock = threading.Lock()
_cached_baseline: Optional["_BaselineEntry"] = None


@dataclass(frozen=True)
class _EligibleSample:
    job_id: str
    pages_total: int
    windows_total: int
    windows_completed: int
    prep_duration: float
    pdf_duration: float
    chunk_duration: float
    fixed_prep: float
    var_prep_per_page: float
    llm_duration: float
    net_llm_duration: float
    llm_per_window: float
    total_pipeline_duration: float
    finalization_overhead: float
    created_at: float


@dataclass(frozen=True)
class _HistoricalBaseline:
    eligible_count: int
    samples: Tuple[_EligibleSample, ...]
    hist_median_window_llm: Optional[float]
    hist_median_chunk_ingest: Optional[float]
    hist_median_fixed_prep: Optional[float]
    hist_median_var_prep_per_page: Optional[float]
    hist_median_finalization: float
    max_hist_pages: int
    window_dispersion_ratio: Optional[float]
    buckets: Dict[str, Tuple[_EligibleSample, ...]]


@dataclass(frozen=True)
class _BaselineEntry:
    db_path: str
    fetched_at: float
    baseline: _HistoricalBaseline


def invalidate_eta_cache() -> None:
    """Clears the cached historical ETA baseline (called when an academic job completes)."""
    global _cached_baseline
    with _cache_lock:
        _cached_baseline = None


def _as_finite_float(val: Any) -> Optional[float]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    if not math.isfinite(f):
        return None
    return f


def _as_positive_int(val: Any) -> Optional[int]:
    if isinstance(val, bool) or not isinstance(val, int):
        return None
    return val if val > 0 else None


def _parse_utc_timestamp(raw: Any) -> Optional[datetime]:
    """Parses ISO-8601 timestamps safely, assuming UTC for timezone-naive strings."""
    if isinstance(raw, datetime):
        dt = raw
    elif isinstance(raw, str) and raw.strip():
        text = raw.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None

    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _size_bucket(page_count: int) -> str:
    if page_count <= 10:
        return "small"
    if page_count <= 30:
        return "medium"
    return "large"


def _extract_eligible_sample(row: Dict[str, Any]) -> Optional[_EligibleSample]:
    """
    Validates a historical academic job row strictly against Phase 1 timing rules.
    Returns None for failed, cancelled, stale-reconciled, incomplete, or inconsistent records.
    """
    if (row.get("source_type") or SOURCE_ACADEMIC) != SOURCE_ACADEMIC:
        return None
    if row.get("status") != "completed":
        return None

    sd = row.get("summary_data")
    if not isinstance(sd, dict):
        return None
    if sd.get("stale_reconciled_at") is not None or sd.get("error_category") is not None:
        return None

    pages_total = _as_positive_int(sd.get("pages_total"))
    windows_total = _as_positive_int(sd.get("windows_total"))
    windows_completed = _as_positive_int(sd.get("windows_completed"))
    if not pages_total or not windows_total or not windows_completed:
        return None

    expected_windows = math.ceil(pages_total / WINDOW_PAGE_SIZE)
    if windows_total != expected_windows or windows_completed != windows_total:
        return None

    windows_failed = sd.get("windows_failed")
    if isinstance(windows_failed, int) and not isinstance(windows_failed, bool) and windows_failed > 0:
        return None

    started_dt = _parse_utc_timestamp(sd.get("extraction_started_at"))
    completed_dt = _parse_utc_timestamp(sd.get("extraction_completed_at"))
    if started_dt is None or completed_dt is None or completed_dt <= started_dt:
        return None

    total_pipeline = _as_finite_float(sd.get("total_pipeline_duration_seconds"))
    pdf_dur = _as_finite_float(sd.get("pdf_extraction_duration_seconds"))
    chunk_dur = _as_finite_float(sd.get("chunk_ingestion_duration_seconds"))
    llm_dur = _as_finite_float(sd.get("llm_duration_seconds"))
    if (
        total_pipeline is None
        or pdf_dur is None
        or chunk_dur is None
        or llm_dur is None
        or total_pipeline <= 0.0
        or pdf_dur < 0.0
        or chunk_dur < 0.0
        or llm_dur <= 0.0
    ):
        return None

    prep_dur = pdf_dur + chunk_dur
    if prep_dur <= 0.0:
        return None

    wall_span = (completed_dt - started_dt).total_seconds()
    if (prep_dur + llm_dur) > (total_pipeline + CONSISTENCY_TOLERANCE_SECONDS):
        return None
    if total_pipeline > (wall_span + CONSISTENCY_TOLERANCE_SECONDS):
        return None

    # Subtract throttle and retry delays at most once
    raw_throttle = _as_finite_float(sd.get("inter_window_throttle_seconds"))
    throttle = (
        raw_throttle
        if raw_throttle is not None and raw_throttle >= 0.0
        else INTER_WINDOW_THROTTLE_SECONDS * max(0, windows_total - 1)
    )
    raw_retry = _as_finite_float(sd.get("retry_delay_seconds"))
    retry_delay = raw_retry if raw_retry is not None and raw_retry >= 0.0 else 0.0

    net_llm = llm_dur - throttle - retry_delay
    if net_llm <= 0.0:
        return None

    chunk_persistence = _as_finite_float(sd.get("chunk_persistence_duration_seconds"))
    fixed_prep = (
        chunk_persistence
        if chunk_persistence is not None and 0.0 < chunk_persistence <= prep_dur
        else min(prep_dur * 0.4, 1.5)
    )
    var_prep_per_page = max(0.05, (prep_dur - fixed_prep) / pages_total)
    finalization_overhead = max(0.1, min(5.0, total_pipeline - prep_dur - llm_dur))

    return _EligibleSample(
        job_id=str(row.get("job_id") or ""),
        pages_total=pages_total,
        windows_total=windows_total,
        windows_completed=windows_completed,
        prep_duration=prep_dur,
        pdf_duration=pdf_dur,
        chunk_duration=chunk_dur,
        fixed_prep=fixed_prep,
        var_prep_per_page=var_prep_per_page,
        llm_duration=llm_dur,
        net_llm_duration=net_llm,
        llm_per_window=net_llm / windows_completed,
        total_pipeline_duration=total_pipeline,
        finalization_overhead=finalization_overhead,
        created_at=float(row.get("created_at") or 0.0),
    )


def _compute_baseline_from_rows(rows: List[Dict[str, Any]]) -> _HistoricalBaseline:
    eligible: List[_EligibleSample] = []
    for row in rows:
        sample = _extract_eligible_sample(row)
        if sample is not None:
            eligible.append(sample)
            if len(eligible) >= TARGET_HISTORICAL_SAMPLES:
                break

    if not eligible:
        return _HistoricalBaseline(
            eligible_count=0,
            samples=(),
            hist_median_window_llm=None,
            hist_median_chunk_ingest=None,
            hist_median_fixed_prep=None,
            hist_median_var_prep_per_page=None,
            hist_median_finalization=DEFAULT_FINALIZATION_SECONDS,
            max_hist_pages=0,
            window_dispersion_ratio=None,
            buckets={"small": (), "medium": (), "large": ()},
        )

    per_win_values = sorted(s.llm_per_window for s in eligible)
    med_win = float(statistics.median(per_win_values))
    med_chunk = float(statistics.median(s.chunk_duration for s in eligible))
    med_fixed_prep = float(statistics.median(s.fixed_prep for s in eligible))
    med_var_prep = float(statistics.median(s.var_prep_per_page for s in eligible))
    med_finalization = float(statistics.median(s.finalization_overhead for s in eligible))
    max_pages = max(s.pages_total for s in eligible)

    dispersion: Optional[float] = None
    if len(per_win_values) >= 4 and med_win > 0.0:
        qs = statistics.quantiles(per_win_values, n=4)
        iqr = qs[2] - qs[0]
        dispersion = iqr / med_win

    buckets: Dict[str, List[_EligibleSample]] = {"small": [], "medium": [], "large": []}
    for s in eligible:
        buckets[_size_bucket(s.pages_total)].append(s)

    return _HistoricalBaseline(
        eligible_count=len(eligible),
        samples=tuple(eligible),
        hist_median_window_llm=med_win,
        hist_median_chunk_ingest=med_chunk,
        hist_median_fixed_prep=med_fixed_prep,
        hist_median_var_prep_per_page=med_var_prep,
        hist_median_finalization=med_finalization,
        max_hist_pages=max_pages,
        window_dispersion_ratio=dispersion,
        buckets={k: tuple(v) for k, v in buckets.items()},
    )


def _get_cached_baseline() -> _HistoricalBaseline:
    global _cached_baseline
    db_key = str(staging_store._DB_PATH)
    now_mono = time.monotonic()

    with _cache_lock:
        if (
            _cached_baseline is not None
            and _cached_baseline.db_path == db_key
            and (now_mono - _cached_baseline.fetched_at) < BASELINE_CACHE_TTL_SECONDS
        ):
            return _cached_baseline.baseline

    rows = list_completed_academic_timing_samples(limit=RAW_HISTORY_FETCH_LIMIT)
    baseline = _compute_baseline_from_rows(rows)

    with _cache_lock:
        _cached_baseline = _BaselineEntry(
            db_path=db_key,
            fetched_at=time.monotonic(),
            baseline=baseline,
        )
    return baseline


def _estimate_warm_preparation(
    baseline: _HistoricalBaseline,
    page_count: int,
) -> Tuple[float, bool]:
    """
    Returns `(estimated_prep_seconds, used_same_size_bucket)`.
    Uses clamped within-bucket median scaling when >= 3 samples exist in the same page-size
    bucket; otherwise scales fixed persistence setup + variable per-page cost to avoid naive
    linear extrapolation from small 2-page PDFs to large documents.
    """
    bucket_name = _size_bucket(page_count)
    bucket_samples = baseline.buckets.get(bucket_name, ())
    if len(bucket_samples) >= MIN_BUCKET_SAMPLES:
        med_prep = float(statistics.median(s.prep_duration for s in bucket_samples))
        med_pages = float(statistics.median(s.pages_total for s in bucket_samples))
        ratio = max(0.5, min(2.0, page_count / max(1.0, med_pages)))
        return med_prep * ratio, True

    fixed_prep = baseline.hist_median_fixed_prep or COLD_START_PREP_BASE_SECONDS
    var_per_page = baseline.hist_median_var_prep_per_page or COLD_START_PREP_PER_PAGE_SECONDS
    return max(0.5, fixed_prep + (var_per_page * page_count)), False


def _downgrade_confidence(
    level: Literal["low", "medium", "high"],
    max_level: Literal["low", "medium", "high"] = "medium",
) -> Literal["low", "medium", "high"]:
    order = {"low": 0, "medium": 1, "high": 2}
    inv = {0: "low", 1: "medium", 2: "high"}
    if level == "high":
        target = min(order[max_level], 1)
    elif level == "medium":
        target = min(order[max_level], 0 if max_level == "low" else 1)
    else:
        target = 0
    return inv[target]  # type: ignore[return-value]


def estimate_academic_job(
    job_record: Optional[Dict[str, Any]],
    *,
    document_page_count: Optional[int] = None,
    now_utc: Optional[datetime] = None,
) -> Optional[AcademicAnalysisEstimate]:
    """
    Computes a safe, user-facing duration and remaining-time estimate for an active
    academic extraction job. Returns `None` for non-running jobs or when page count /
    telemetry is insufficient for a reliable estimate. Never mutates job state.
    """
    if not isinstance(job_record, dict):
        return None

    job_status = (job_record.get("status") or "").strip().lower()
    if job_status not in ("in_progress", "running"):
        return None

    sd = job_record.get("summary_data") or {}
    if not isinstance(sd, dict):
        sd = {}

    page_count = _as_positive_int(sd.get("pages_total")) or _as_positive_int(document_page_count)
    if page_count is None:
        return None

    windows_total = _as_positive_int(sd.get("windows_total")) or math.ceil(page_count / WINDOW_PAGE_SIZE)
    total_throttle = INTER_WINDOW_THROTTLE_SECONDS * max(0, windows_total - 1)

    baseline = _get_cached_baseline()
    is_cold_start = baseline.eligible_count < MIN_WARM_SAMPLES

    if is_cold_start:
        base_prep = COLD_START_PREP_BASE_SECONDS + (COLD_START_PREP_PER_PAGE_SECONDS * page_count)
        base_window_llm = COLD_START_LLM_PER_WINDOW_SECONDS
        finalization_buffer = DEFAULT_FINALIZATION_SECONDS
        used_bucket = False
    else:
        base_prep, used_bucket = _estimate_warm_preparation(baseline, page_count)
        base_window_llm = baseline.hist_median_window_llm or COLD_START_LLM_PER_WINDOW_SECONDS
        finalization_buffer = baseline.hist_median_finalization

    ref_now = (
        now_utc.astimezone(timezone.utc)
        if now_utc is not None and now_utc.tzinfo is not None
        else (now_utc.replace(tzinfo=timezone.utc) if now_utc is not None else datetime.now(timezone.utc))
    )
    started_dt = _parse_utc_timestamp(sd.get("extraction_started_at"))
    elapsed_seconds = max(0.0, (ref_now - started_dt).total_seconds()) if started_dt is not None else 0.0

    progress = job_record.get("progress") or {}
    raw_step = (
        progress.get("current_step")
        if isinstance(progress, dict) and progress.get("current_step") is not None
        else job_record.get("current_step")
    )
    stage = resolve_academic_stage_label(job_status, raw_step)

    pdf_dur = _as_finite_float(sd.get("pdf_extraction_duration_seconds"))
    chunk_dur = _as_finite_float(sd.get("chunk_ingestion_duration_seconds"))
    llm_dur = _as_finite_float(sd.get("llm_duration_seconds"))

    raw_w_done = sd.get("windows_completed")
    if isinstance(raw_w_done, bool) or not isinstance(raw_w_done, int):
        raw_w_done = progress.get("windows_done") if isinstance(progress, dict) else 0
    windows_completed = max(0, min(windows_total, int(raw_w_done or 0)))
    remaining_windows = max(0, windows_total - windows_completed)

    refined_window = base_window_llm
    used_live_refinement = False
    cur_net_mean: Optional[float] = None
    cur_throttle = _as_finite_float(sd.get("inter_window_throttle_seconds")) or 0.0
    cur_retry = _as_finite_float(sd.get("retry_delay_seconds")) or 0.0

    if stage == ACADEMIC_STAGE_EXTRACTING:
        if pdf_dur is not None and chunk_dur is not None:
            actual_prep = pdf_dur + chunk_dur
            rem_prep = 0.0
        elif pdf_dur is not None:
            expected_chunk = (
                baseline.hist_median_chunk_ingest
                if (not is_cold_start and baseline.hist_median_chunk_ingest is not None)
                else (0.8 + 0.08 * page_count)
            )
            chunk_elapsed = max(0.0, elapsed_seconds - pdf_dur)
            rem_chunk = max(0.5, expected_chunk - chunk_elapsed)
            actual_prep = pdf_dur + max(expected_chunk, chunk_elapsed + 0.5)
            rem_prep = rem_chunk
        else:
            actual_prep = base_prep
            rem_prep = max(1.0, base_prep - elapsed_seconds)

        estimated_total = actual_prep + (windows_total * base_window_llm) + total_throttle + finalization_buffer
        remaining_seconds = rem_prep + (windows_total * base_window_llm) + total_throttle + finalization_buffer

    elif stage == ACADEMIC_STAGE_ANALYZING:
        if pdf_dur is not None and chunk_dur is not None and (pdf_dur + chunk_dur) > 0.0:
            actual_prep = pdf_dur + chunk_dur
        else:
            actual_prep = base_prep

        if windows_completed >= 2 and llm_dur is not None:
            cur_net_llm = llm_dur - cur_throttle - cur_retry
            if cur_net_llm > 0.0:
                cur_net_mean = cur_net_llm / windows_completed
                alpha = windows_completed / (windows_completed + SHRINKAGE_PRIOR_STRENGTH)
                refined_window = ((1.0 - alpha) * base_window_llm) + (alpha * cur_net_mean)
                used_live_refinement = True

        rem_throttles = max(0, windows_total - 1) if windows_completed == 0 else remaining_windows

        llm_started_dt = _parse_utc_timestamp(sd.get("llm_started_at"))
        if llm_started_dt is not None:
            llm_wall = max(0.0, (ref_now - llm_started_dt).total_seconds())
            in_flight_llm = max(0.0, llm_wall - (llm_dur or 0.0))
        else:
            in_flight_llm = 0.0

        rem_stage2 = (remaining_windows * refined_window) + (INTER_WINDOW_THROTTLE_SECONDS * rem_throttles)
        remaining_seconds = max(0.0, rem_stage2 + finalization_buffer - in_flight_llm)

        if used_live_refinement and llm_dur is not None:
            estimated_total = actual_prep + llm_dur + rem_stage2 + finalization_buffer
        else:
            estimated_total = actual_prep + (windows_total * refined_window) + total_throttle + finalization_buffer

    elif stage == ACADEMIC_STAGE_PREPARING:
        actual_prep = (pdf_dur + chunk_dur) if (pdf_dur is not None and chunk_dur is not None) else base_prep
        actual_llm = llm_dur if (llm_dur is not None and llm_dur > 0.0) else (windows_total * base_window_llm + total_throttle)
        estimated_total = actual_prep + actual_llm + finalization_buffer
        remaining_seconds = max(0.0, min(finalization_buffer, max(0.2, estimated_total - elapsed_seconds)))
    else:
        return None

    # Confidence & user-safe uncertainty reasoning (never exposes internal telemetry identifiers)
    confidence: Literal["low", "medium", "high"]
    reason: Optional[str] = None

    if is_cold_start:
        confidence = "low"
        reason = "Based on limited historical data; estimate may adjust as analysis progresses."
    elif baseline.eligible_count < HIGH_CONFIDENCE_MIN_SAMPLES:
        confidence = "medium"
        reason = "Based on a moderate number of past analyses."
    else:
        if baseline.window_dispersion_ratio is not None and baseline.window_dispersion_ratio > 0.75:
            confidence = "medium"
            reason = "Past analyses showed variable processing speeds."
        else:
            confidence = "high"

    concurrent_at_start = sd.get("concurrent_jobs_at_start")
    if isinstance(concurrent_at_start, int) and not isinstance(concurrent_at_start, bool) and concurrent_at_start > 0:
        confidence = _downgrade_confidence(confidence, "medium")
        if not is_cold_start:
            reason = "Multiple analyses were active concurrently; completion time may vary."

    retry_count = sd.get("retry_count")
    if (isinstance(retry_count, int) and not isinstance(retry_count, bool) and retry_count > 0) or cur_retry > 0.0:
        confidence = _downgrade_confidence(confidence, "medium")
        reason = "Temporary processing delays occurred; remaining time may vary."

    if (
        not is_cold_start
        and not used_bucket
        and baseline.max_hist_pages > 0
        and page_count > max(20, 2 * baseline.max_hist_pages)
    ):
        confidence = _downgrade_confidence(confidence, "medium" if page_count <= 3 * baseline.max_hist_pages else "low")
        reason = "Larger document than most past analyses; estimate carries extra uncertainty."

    if used_live_refinement and cur_net_mean is not None and base_window_llm > 0.0:
        pace_ratio = cur_net_mean / base_window_llm
        if pace_ratio > 1.75 or pace_ratio < 0.5:
            confidence = _downgrade_confidence(confidence, "medium")
            reason = "Document complexity differs from past analyses; estimate is adjusting."

    if stage == ACADEMIC_STAGE_PREPARING and is_cold_start:
        confidence = "low"
        reason = "Finalizing results from limited historical data."

    # Guard against negative remaining time on overtime extractions
    if elapsed_seconds > estimated_total:
        remaining_seconds = 0.0
        confidence = "low"
        reason = "Taking longer than usual — still processing..."

    return AcademicAnalysisEstimate(
        estimated_total_seconds=round(max(0.0, estimated_total), 1),
        elapsed_seconds=round(max(0.0, elapsed_seconds), 1),
        remaining_seconds=round(max(0.0, remaining_seconds), 1),
        confidence=confidence,
        uncertainty_reason=reason,
    )
