import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  Check,
  CheckCircle2,
  FileText,
  Info,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  approveAcademicSkills,
  cancelAcademicAnalysis,
  getAcademicAnalysisStatus,
  getAcademicDocument,
  getAcademicReview,
  removeAcademicReviewItem,
  startAcademicAnalysis,
} from "@/lib/apiClient";
import { cn } from "@/lib/utils";

const EXTRACTION_STAGES = [
  "Extracting syllabus content",
  "Analyzing syllabus",
  "Preparing your results",
];

const POLL_INTERVAL_MS = 2000;

const SKILL_TYPE_LABELS = {
  tool: "Tool",
  technique: "Technique",
  concept: "Concept",
  domain_knowledge: "Domain Knowledge",
};

function getReadableSkillType(rawType) {
  const normalized = String(rawType || "").trim().toLowerCase();
  return SKILL_TYPE_LABELS[normalized] || "Skill";
}

function getReadableEligibilityLabel(item) {
  if (item?.is_eligible) {
    return "Verified evidence";
  }
  const qStatus = String(item?.quote_validation_status || "").trim().toLowerCase();
  switch (qStatus) {
    case "page_mismatch":
      return "Evidence does not match the cited page";
    case "quote_not_found":
      return "Supporting evidence could not be verified";
    case "invalid_quote":
      return "Evidence could not be verified";
    case "":
      return "Supporting evidence could not be verified";
    default:
      return "Excluded from saving";
  }
}

function getStageIndex(stageLabel) {
  const idx = EXTRACTION_STAGES.indexOf(stageLabel);
  return idx >= 0 ? idx : 1;
}

function isAbortError(err) {
  return Boolean(err?.isAborted || err?.name === "AbortError");
}

function formatSafeUserError(err, fallbackMessage) {
  if (!err) return fallbackMessage;
  if (err.status === 401) {
    return "Your session has expired. Please sign in again.";
  }
  if (err.status === 404) {
    return fallbackMessage;
  }
  if (err.status === 0) {
    return "Unable to reach the server. Please check your connection and try again.";
  }
  const msg = typeof err.message === "string" ? err.message.trim() : "";
  if (!msg) return fallbackMessage;

  const lower = msg.toLowerCase();
  const forbiddenFragments = [
    "sqlite",
    "postgres",
    "supabase",
    "sqlalchemy",
    "traceback",
    "select ",
    "insert ",
    "constraint",
    "23503",
    "23505",
    "academic_skill_evidence",
    "academic_chunks",
    "extraction_jobs",
    "canonical",
    "embedding",
    "gemini",
    "groq",
    "openai",
  ];
  if (forbiddenFragments.some((frag) => lower.includes(frag))) {
    return fallbackMessage;
  }
  return msg;
}

export default function AcademicAnalysisModal({
  isOpen,
  document: targetDocument,
  onClose,
  onApproved,
  onOpenAnalytics,
  onAuthFailure,
}) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const pollTimerRef = useRef(null);
  const pollAbortControllerRef = useRef(null);
  const pollEpochRef = useRef(0);
  const abortControllerRef = useRef(null);
  const sessionCounterRef = useRef(0);
  const activeDocumentRef = useRef(targetDocument);
  const onCloseRef = useRef(onClose);
  const schedulePollRef = useRef(null);
  const phaseRef = useRef("checking");

  const [phase, setPhase] = useState("checking"); // checking | extracting | review | approving | approval_failed | approved | failed | cancelled
  const [currentDoc, setCurrentDoc] = useState(targetDocument || null);
  const [jobId, setJobId] = useState(null);
  const [extractionStatus, setExtractionStatus] = useState("not_started");
  const [currentStage, setCurrentStage] = useState(EXTRACTION_STAGES[0]);
  const [reviewData, setReviewData] = useState(null);
  const [approvedSummary, setApprovedSummary] = useState(null);
  const [removingTempId, setRemovingTempId] = useState(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isApproving, setIsApproving] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [filterMode, setFilterMode] = useState("all"); // all | eligible | excluded

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const setPhaseSynced = useCallback((nextPhase) => {
    phaseRef.current = nextPhase;
    setPhase(nextPhase);
  }, []);

  const stopPolling = useCallback(() => {
    pollEpochRef.current += 1;
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (pollAbortControllerRef.current) {
      pollAbortControllerRef.current.abort();
      pollAbortControllerRef.current = null;
    }
  }, []);

  const stopAsyncWork = useCallback(() => {
    stopPolling();
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, [stopPolling]);

  const isSessionCurrent = useCallback((sessionId) => {
    return sessionCounterRef.current === sessionId;
  }, []);

  const handleRequestClose = useCallback(() => {
    sessionCounterRef.current += 1;
    stopAsyncWork();
    const dialog = dialogRef.current;
    if (dialog && dialog.open) {
      dialog.close();
    }
    onCloseRef.current?.();
  }, [stopAsyncWork]);

  // Native <dialog> open/close synchronization & backdrop fallback for browsers without closedby
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;

    if (isOpen && targetDocument) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }

    const handleNativeClose = () => {
      sessionCounterRef.current += 1;
      stopAsyncWork();
      onCloseRef.current?.();
    };

    dialog.addEventListener("close", handleNativeClose);

    let cleanupPointerFallback = null;
    if (typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutsideDialog = (event) => {
        const rect = dialog.getBoundingClientRect();
        return (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        );
      };
      const onPointerDown = (event) => {
        pressedOutside = isOutsideDialog(event);
      };
      const onPointerUp = (event) => {
        if (pressedOutside && isOutsideDialog(event)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
      cleanupPointerFallback = () => {
        dialog.removeEventListener("pointerdown", onPointerDown);
        dialog.removeEventListener("pointerup", onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener("close", handleNativeClose);
      cleanupPointerFallback?.();
    };
  }, [isOpen, targetDocument, stopAsyncWork]);

  const makeRequestSignal = useCallback(() => {
    if (!abortControllerRef.current || abortControllerRef.current.signal.aborted) {
      abortControllerRef.current = new AbortController();
    }
    return abortControllerRef.current.signal;
  }, []);

  const fetchReviewState = useCallback(
    async (docObj, sessionId, { forcePhase = null, startApprovingPoll = true } = {}) => {
      const signal = makeRequestSignal();
      const reviewRes = await getAcademicReview(docObj.document_id, { signal });
      if (!isSessionCurrent(sessionId)) return;

      setReviewData(reviewRes);
      setJobId(reviewRes?.job_id || null);
      if (reviewRes?.extraction_status) {
        setExtractionStatus(reviewRes.extraction_status);
      }

      if (forcePhase) {
        setPhaseSynced(forcePhase);
        if (forcePhase === "approving" && startApprovingPoll) {
          schedulePollRef.current?.(docObj, sessionId, "approving");
        }
        return;
      }

      const appStatus = reviewRes?.approval_status;
      if (appStatus === "approval_failed") {
        stopPolling();
        setActionError(
          reviewRes?.approval_error ||
            "We could not save your approved skills. Please try approving again."
        );
        setPhaseSynced("approval_failed");
      } else if (appStatus === "approving") {
        setActionError(null);
        setPhaseSynced("approving");
        if (startApprovingPoll) {
          schedulePollRef.current?.(docObj, sessionId, "approving");
        }
      } else if (appStatus === "approved") {
        stopPolling();
        setActionError(null);
        setPhaseSynced("review");
      } else {
        stopPolling();
        setActionError(null);
        setPhaseSynced("review");
      }
    },
    [isSessionCurrent, makeRequestSignal, setPhaseSynced, stopPolling]
  );

  const schedulePoll = useCallback(
    (docObj, sessionId, mode = "extraction") => {
      stopPolling();
      const pollEpoch = pollEpochRef.current;
      const expectedPhase = mode === "approving" ? "approving" : "extracting";

      pollTimerRef.current = setTimeout(async () => {
        pollTimerRef.current = null;
        if (
          !isSessionCurrent(sessionId) ||
          pollEpochRef.current !== pollEpoch ||
          phaseRef.current !== expectedPhase
        ) {
          return;
        }

        const pollController = new AbortController();
        pollAbortControllerRef.current = pollController;

        try {
          const statusRes = await getAcademicAnalysisStatus(docObj.document_id, {
            signal: pollController.signal,
          });
          if (pollAbortControllerRef.current === pollController) {
            pollAbortControllerRef.current = null;
          }
          if (
            !isSessionCurrent(sessionId) ||
            pollEpochRef.current !== pollEpoch ||
            phaseRef.current !== expectedPhase
          ) {
            return;
          }

          const nextStatus = statusRes?.status || "not_started";
          setExtractionStatus(nextStatus);
          if (statusRes?.job_id) {
            setJobId(statusRes.job_id);
          }
          if (statusRes?.stage) {
            setCurrentStage(statusRes.stage);
          }

          if (mode === "approving") {
            const appStatus = statusRes?.approval_status;
            if (appStatus === "approving") {
              schedulePollRef.current?.(docObj, sessionId, "approving");
              return;
            }
            if (statusRes?.is_approved || appStatus === "approved") {
              let freshDoc = docObj;
              try {
                const docRes = await getAcademicDocument(docObj.document_id, {
                  signal: pollController.signal,
                });
                if (
                  !isSessionCurrent(sessionId) ||
                  pollEpochRef.current !== pollEpoch ||
                  phaseRef.current !== expectedPhase
                ) {
                  return;
                }
                if (docRes?.document) {
                  freshDoc = docRes.document;
                  setCurrentDoc(freshDoc);
                }
              } catch (docErr) {
                if (isAbortError(docErr)) return;
                // Keep existing doc context if metadata refresh fails after approval
              }
              if (freshDoc?.is_analyzed && (freshDoc?.approved_skills_count || 0) > 0) {
                stopPolling();
                setApprovedSummary({
                  total_saved_evidence: freshDoc.approved_skills_count,
                  evidence_inserted: freshDoc.approved_skills_count,
                  duplicates_skipped: 0,
                  excluded_invalid_items: 0,
                  alreadyApproved: true,
                });
                setPhaseSynced("approved");
                onApproved?.(freshDoc, null);
                return;
              }
            }
            stopPolling();
            await fetchReviewState(docObj, sessionId, { startApprovingPoll: false });
            return;
          }

          // Extraction polling branch
          if (nextStatus === "in_progress" || nextStatus === "running") {
            schedulePollRef.current?.(docObj, sessionId, "extraction");
            return;
          }

          if (nextStatus === "completed" || nextStatus === "completed_with_warnings") {
            stopPolling();
            setCurrentStage(EXTRACTION_STAGES[2]);
            await fetchReviewState(docObj, sessionId);
            return;
          }

          if (nextStatus === "cancelled") {
            stopPolling();
            setIsCancelling(false);
            setErrorMessage(
              statusRes?.error || "Syllabus analysis was cancelled before completion."
            );
            setPhaseSynced("cancelled");
            return;
          }

          if (nextStatus === "failed") {
            stopPolling();
            setIsCancelling(false);
            setErrorMessage(
              formatSafeUserError(
                { message: statusRes?.error },
                "Syllabus analysis encountered an issue. Please try again."
              )
            );
            setPhaseSynced("failed");
            return;
          }

          // Unexpected 'not_started' while polling
          stopPolling();
          setErrorMessage("Analysis status could not be confirmed. Please try again.");
          setPhaseSynced("failed");
        } catch (err) {
          if (pollAbortControllerRef.current === pollController) {
            pollAbortControllerRef.current = null;
          }
          if (
            isAbortError(err) ||
            !isSessionCurrent(sessionId) ||
            pollEpochRef.current !== pollEpoch ||
            phaseRef.current !== expectedPhase
          ) {
            return;
          }
          stopPolling();
          if (err?.status === 401) {
            stopAsyncWork();
            await onAuthFailure?.(err);
            return;
          }
          if (err?.status === 404) {
            setErrorMessage("This syllabus document could not be found.");
            setPhaseSynced("failed");
            return;
          }
          setErrorMessage(
            formatSafeUserError(
              err,
              "Unable to check analysis progress right now. Please try again."
            )
          );
          setPhaseSynced("failed");
        }
      }, POLL_INTERVAL_MS);
    },
    [
      fetchReviewState,
      isSessionCurrent,
      onApproved,
      onAuthFailure,
      setPhaseSynced,
      stopAsyncWork,
      stopPolling,
    ]
  );

  const launchExtraction = useCallback(
    async (docObj, sessionId) => {
      if (!isSessionCurrent(sessionId)) return;
      stopPolling();
      setErrorMessage(null);
      setActionError(null);
      setReviewData(null);
      setApprovedSummary(null);
      setIsCancelling(false);
      setCurrentStage(EXTRACTION_STAGES[0]);
      setExtractionStatus("in_progress");
      setPhaseSynced("extracting");

      try {
        const signal = makeRequestSignal();
        const startRes = await startAcademicAnalysis(docObj.document_id, { signal });
        if (!isSessionCurrent(sessionId)) return;

        setJobId(startRes?.job_id || null);
        setExtractionStatus(startRes?.status || "in_progress");
        setCurrentStage(startRes?.stage || EXTRACTION_STAGES[0]);
        setPhaseSynced("extracting");
        schedulePoll(docObj, sessionId, "extraction");
      } catch (err) {
        if (isAbortError(err) || !isSessionCurrent(sessionId)) return;
        if (err?.status === 401) {
          stopAsyncWork();
          await onAuthFailure?.(err);
          return;
        }
        // Recover cleanly when 409 indicates an active job or already-approved document
        if (err?.status === 409) {
          try {
            const signal = makeRequestSignal();
            const statusRes = await getAcademicAnalysisStatus(docObj.document_id, { signal });
            if (!isSessionCurrent(sessionId)) return;

            const recoveredStatus = statusRes?.status || "not_started";
            setJobId(statusRes?.job_id || null);
            setExtractionStatus(recoveredStatus);
            if (statusRes?.stage) {
              setCurrentStage(statusRes.stage);
            }

            if (recoveredStatus === "in_progress" || recoveredStatus === "running") {
              setPhaseSynced("extracting");
              schedulePoll(docObj, sessionId, "extraction");
              return;
            }

            if (statusRes?.is_approved) {
              const docRes = await getAcademicDocument(docObj.document_id, { signal }).catch(() => null);
              if (!isSessionCurrent(sessionId)) return;
              const freshDoc = docRes?.document || docObj;
              setCurrentDoc(freshDoc);
              if (freshDoc?.is_analyzed && (freshDoc?.approved_skills_count || 0) > 0) {
                setApprovedSummary({
                  total_saved_evidence: freshDoc.approved_skills_count,
                  evidence_inserted: freshDoc.approved_skills_count,
                  duplicates_skipped: 0,
                  excluded_invalid_items: 0,
                  alreadyApproved: true,
                });
                setPhaseSynced("approved");
                return;
              }
            }

            if (
              recoveredStatus === "completed" ||
              recoveredStatus === "completed_with_warnings"
            ) {
              await fetchReviewState(docObj, sessionId);
              return;
            }
          } catch (recoverErr) {
            if (isAbortError(recoverErr) || !isSessionCurrent(sessionId)) return;
            if (recoverErr?.status === 401) {
              stopAsyncWork();
              await onAuthFailure?.(recoverErr);
              return;
            }
          }
        }

        setErrorMessage(
          formatSafeUserError(
            err,
            "Unable to start syllabus analysis right now. Please try again."
          )
        );
        setPhaseSynced("failed");
      }
    },
    [
      fetchReviewState,
      isSessionCurrent,
      makeRequestSignal,
      onAuthFailure,
      schedulePoll,
      setPhaseSynced,
      stopAsyncWork,
      stopPolling,
    ]
  );

  const runPreflight = useCallback(
    async (docObj) => {
      stopAsyncWork();
      sessionCounterRef.current += 1;
      const sessionId = sessionCounterRef.current;

      setCurrentDoc(docObj);
      activeDocumentRef.current = docObj;
      setPhaseSynced("checking");
      setJobId(null);
      setExtractionStatus("not_started");
      setCurrentStage(EXTRACTION_STAGES[0]);
      setReviewData(null);
      setApprovedSummary(null);
      setRemovingTempId(null);
      setIsCancelling(false);
      setIsApproving(false);
      setErrorMessage(null);
      setActionError(null);
      setFilterMode("all");

      try {
        const signal = makeRequestSignal();
        const statusRes = await getAcademicAnalysisStatus(docObj.document_id, { signal });
        if (!isSessionCurrent(sessionId)) return;

        const status = statusRes?.status || "not_started";
        setJobId(statusRes?.job_id || null);
        setExtractionStatus(status);
        if (statusRes?.stage) {
          setCurrentStage(statusRes.stage);
        }

        // 1. Active extraction -> resume polling
        if (status === "in_progress" || status === "running") {
          setPhaseSynced("extracting");
          schedulePoll(docObj, sessionId, "extraction");
          return;
        }

        // 2. Completed extraction -> check approval lifecycle
        if (status === "completed" || status === "completed_with_warnings") {
          const docApprovedWithEvidence = Boolean(
            docObj?.is_analyzed && (docObj?.approved_skills_count || 0) > 0
          );

          if (statusRes?.is_approved && docApprovedWithEvidence) {
            setApprovedSummary({
              total_saved_evidence: docObj.approved_skills_count,
              evidence_inserted: docObj.approved_skills_count,
              duplicates_skipped: 0,
              excluded_invalid_items: 0,
              alreadyApproved: true,
            });
            setPhaseSynced("approved");
            return;
          }

          if (statusRes?.is_approved) {
            const docRes = await getAcademicDocument(docObj.document_id, { signal }).catch(() => null);
            if (!isSessionCurrent(sessionId)) return;
            const freshDoc = docRes?.document || docObj;
            setCurrentDoc(freshDoc);
            if (freshDoc?.is_analyzed && (freshDoc?.approved_skills_count || 0) > 0) {
              setApprovedSummary({
                total_saved_evidence: freshDoc.approved_skills_count,
                evidence_inserted: freshDoc.approved_skills_count,
                duplicates_skipped: 0,
                excluded_invalid_items: 0,
                alreadyApproved: true,
              });
              setPhaseSynced("approved");
              return;
            }
          }

          if (statusRes?.approval_status === "approving") {
            setPhaseSynced("approving");
            let reviewLoaded = false;
            try {
              await fetchReviewState(docObj, sessionId, {
                forcePhase: "approving",
                startApprovingPoll: true,
              });
              reviewLoaded = true;
            } catch {
              reviewLoaded = false;
            }
            if (!isSessionCurrent(sessionId)) return;
            if (!reviewLoaded && phaseRef.current === "approving") {
              schedulePoll(docObj, sessionId, "approving");
            }
            return;
          }

          if (statusRes?.approval_status === "approval_failed") {
            await fetchReviewState(docObj, sessionId, { forcePhase: "approval_failed" });
            return;
          }

          await fetchReviewState(docObj, sessionId);
          return;
        }

        // 3. Fallback check if document already holds persisted approved evidence
        if (docObj?.is_analyzed && (docObj?.approved_skills_count || 0) > 0) {
          setApprovedSummary({
            total_saved_evidence: docObj.approved_skills_count,
            evidence_inserted: docObj.approved_skills_count,
            duplicates_skipped: 0,
            excluded_invalid_items: 0,
            alreadyApproved: true,
          });
          setPhaseSynced("approved");
          return;
        }

        // 4. Not started, failed, or cancelled -> start analysis
        await launchExtraction(docObj, sessionId);
      } catch (err) {
        if (isAbortError(err) || !isSessionCurrent(sessionId)) return;
        if (err?.status === 401) {
          stopAsyncWork();
          await onAuthFailure?.(err);
          return;
        }
        setErrorMessage(
          formatSafeUserError(
            err,
            "Unable to prepare syllabus analysis right now. Please try again."
          )
        );
        setPhaseSynced("failed");
      }
    },
    [
      fetchReviewState,
      isSessionCurrent,
      launchExtraction,
      makeRequestSignal,
      onAuthFailure,
      schedulePoll,
      setPhaseSynced,
      stopAsyncWork,
    ]
  );

  useEffect(() => {
    schedulePollRef.current = schedulePoll;
  }, [schedulePoll]);

  // Trigger preflight when opened for a target document, clean up on close/unmount
  useEffect(() => {
    if (!isOpen || !targetDocument?.document_id) {
      sessionCounterRef.current += 1;
      stopAsyncWork();
      return undefined;
    }

    let cancelledEffect = false;
    Promise.resolve().then(() => {
      if (!cancelledEffect) {
        runPreflight(targetDocument);
      }
    });

    return () => {
      cancelledEffect = true;
      sessionCounterRef.current += 1;
      stopAsyncWork();
    };
  }, [isOpen, targetDocument, runPreflight, stopAsyncWork]);

  const handleCancelExtraction = async () => {
    if (!jobId || isCancelling || phase !== "extracting") return;
    const sessionId = sessionCounterRef.current;
    stopPolling();
    setIsCancelling(true);
    setActionError(null);

    try {
      const signal = makeRequestSignal();
      const cancelRes = await cancelAcademicAnalysis(jobId, { signal });
      if (!isSessionCurrent(sessionId)) return;

      stopPolling();
      setIsCancelling(false);
      setExtractionStatus(cancelRes?.status || "cancelled");
      setErrorMessage(cancelRes?.message || "Syllabus analysis was cancelled.");
      setPhaseSynced("cancelled");
    } catch (err) {
      if (isAbortError(err) || !isSessionCurrent(sessionId)) return;
      if (err?.status === 401) {
        stopAsyncWork();
        await onAuthFailure?.(err);
        return;
      }
      if (err?.status === 409) {
        // Extraction reached a terminal state concurrently before cancel could apply; sync immediately
        try {
          const signal = makeRequestSignal();
          const statusRes = await getAcademicAnalysisStatus(currentDoc.document_id, { signal });
          if (!isSessionCurrent(sessionId)) return;
          stopPolling();
          setIsCancelling(false);
          const nextStatus = statusRes?.status || "";
          setExtractionStatus(nextStatus);
          if (nextStatus === "cancelled") {
            setErrorMessage(
              statusRes?.error || "Syllabus analysis was cancelled."
            );
            setPhaseSynced("cancelled");
            return;
          }
          if (nextStatus === "completed" || nextStatus === "completed_with_warnings") {
            await fetchReviewState(currentDoc, sessionId);
            return;
          }
          if (nextStatus === "failed") {
            setErrorMessage(
              formatSafeUserError(
                { message: statusRes?.error },
                "Syllabus analysis encountered an issue."
              )
            );
            setPhaseSynced("failed");
            return;
          }
        } catch (syncErr) {
          if (isAbortError(syncErr) || !isSessionCurrent(sessionId)) return;
          if (syncErr?.status === 401) {
            stopAsyncWork();
            await onAuthFailure?.(syncErr);
            return;
          }
        }
      }
      setIsCancelling(false);
      setActionError(
        formatSafeUserError(err, "Unable to cancel analysis right now. Please try again.")
      );
      if (isSessionCurrent(sessionId) && phaseRef.current === "extracting") {
        schedulePoll(currentDoc, sessionId, "extraction");
      }
    }
  };

  const handleRemoveItem = async (tempId) => {
    if (
      !currentDoc?.document_id ||
      !tempId ||
      removingTempId !== null ||
      isApproving ||
      phase === "approving" ||
      phase === "approved"
    ) {
      return;
    }

    const sessionId = sessionCounterRef.current;
    setRemovingTempId(tempId);
    setActionError(null);

    try {
      const signal = makeRequestSignal();
      const res = await removeAcademicReviewItem(currentDoc.document_id, tempId, { signal });
      if (!isSessionCurrent(sessionId)) return;

      if (res && typeof res.items_count === "number") {
        setReviewData((prev) => {
          if (!prev) return prev;
          const remaining = (prev.items || []).filter((item) => item.temp_id !== tempId);
          const nextApprovalStatus = res.approval_status || prev.approval_status;
          const nextEligibleCount =
            typeof res.eligible_items_count === "number"
              ? res.eligible_items_count
              : remaining.filter((item) => item.is_eligible).length;
          return {
            ...prev,
            items: remaining,
            items_count: res.items_count,
            eligible_items_count: nextEligibleCount,
            excluded_invalid_items_count:
              typeof res.excluded_invalid_items_count === "number"
                ? res.excluded_invalid_items_count
                : Math.max(0, res.items_count - nextEligibleCount),
            approval_status: nextApprovalStatus,
            can_approve:
              nextEligibleCount > 0 &&
              ["pending_review", "review_in_progress", "approval_failed"].includes(
                nextApprovalStatus
              ),
          };
        });
      } else {
        await fetchReviewState(currentDoc, sessionId);
      }
    } catch (err) {
      if (isAbortError(err) || !isSessionCurrent(sessionId)) return;
      if (err?.status === 401) {
        stopAsyncWork();
        await onAuthFailure?.(err);
        return;
      }
      if (err?.status === 409) {
        await fetchReviewState(currentDoc, sessionId).catch(() => {});
      }
      setActionError(
        formatSafeUserError(err, "Unable to remove this extracted skill. Please try again.")
      );
    } finally {
      if (isSessionCurrent(sessionId)) {
        setRemovingTempId(null);
      }
    }
  };

  const handleApproveAndSave = async () => {
    if (
      !currentDoc?.document_id ||
      isApproving ||
      phase === "approving" ||
      phase === "approved" ||
      removingTempId !== null ||
      !reviewData?.can_approve ||
      (reviewData?.eligible_items_count || 0) <= 0
    ) {
      return;
    }

    const sessionId = sessionCounterRef.current;
    stopPolling();
    setIsApproving(true);
    setActionError(null);
    setPhaseSynced("approving");

    try {
      const signal = makeRequestSignal();
      const approveRes = await approveAcademicSkills(currentDoc.document_id, { signal });
      if (!isSessionCurrent(sessionId)) return;

      const updatedDoc = {
        ...currentDoc,
        extraction_status: approveRes?.extraction_status || currentDoc.extraction_status,
        approval_status: "approved",
        analysis_status: "completed",
        is_analyzed: true,
        approved_skills_count:
          approveRes?.total_saved_evidence ?? currentDoc.approved_skills_count ?? 0,
      };
      setCurrentDoc(updatedDoc);
      setIsApproving(false);
      setApprovedSummary({
        total_saved_evidence: approveRes?.total_saved_evidence ?? 0,
        evidence_inserted: approveRes?.evidence_inserted ?? 0,
        duplicates_skipped: approveRes?.duplicates_skipped ?? 0,
        excluded_invalid_items: approveRes?.excluded_invalid_items ?? 0,
        alreadyApproved: false,
      });
      setPhaseSynced("approved");
      onApproved?.(updatedDoc, approveRes);
    } catch (err) {
      if (isAbortError(err) || !isSessionCurrent(sessionId)) return;
      if (err?.status === 401) {
        stopAsyncWork();
        await onAuthFailure?.(err);
        return;
      }
      if (err?.status === 409) {
        try {
          const signal = makeRequestSignal();
          const statusRes = await getAcademicAnalysisStatus(currentDoc.document_id, { signal });
          if (!isSessionCurrent(sessionId)) return;

          if (statusRes?.approval_status === "approving") {
            setIsApproving(false);
            setPhaseSynced("approving");
            schedulePoll(currentDoc, sessionId, "approving");
            return;
          }
          if (statusRes?.is_approved) {
            const docRes = await getAcademicDocument(currentDoc.document_id, { signal }).catch(
              () => null
            );
            if (!isSessionCurrent(sessionId)) return;
            const freshDoc = docRes?.document || currentDoc;
            setCurrentDoc(freshDoc);
            setIsApproving(false);
            if (freshDoc?.is_analyzed && (freshDoc?.approved_skills_count || 0) > 0) {
              setApprovedSummary({
                total_saved_evidence: freshDoc.approved_skills_count,
                evidence_inserted: freshDoc.approved_skills_count,
                duplicates_skipped: 0,
                excluded_invalid_items: 0,
                alreadyApproved: true,
              });
              setPhaseSynced("approved");
              onApproved?.(freshDoc, null);
              return;
            }
          }
        } catch (syncErr) {
          if (isAbortError(syncErr) || !isSessionCurrent(sessionId)) return;
          if (syncErr?.status === 401) {
            stopAsyncWork();
            await onAuthFailure?.(syncErr);
            return;
          }
        }
      }

      setIsApproving(false);
      setActionError(
        formatSafeUserError(
          err,
          "We could not save your approved skills right now. Please try again."
        )
      );
      setPhaseSynced("approval_failed");
    }
  };

  const filteredItems = useMemo(() => {
    const items = reviewData?.items || [];
    if (filterMode === "eligible") return items.filter((item) => item.is_eligible);
    if (filterMode === "excluded") return items.filter((item) => !item.is_eligible);
    return items;
  }, [filterMode, reviewData]);

  const activeStageIndex = getStageIndex(currentStage);
  const canApproveNow = Boolean(
    reviewData?.can_approve &&
      (reviewData?.eligible_items_count || 0) > 0 &&
      removingTempId === null &&
      !isApproving &&
      phase !== "approving" &&
      phase !== "approved"
  );

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      aria-labelledby={titleId}
      className="syllometry-modal m-auto w-full max-w-4xl bg-transparent p-3 sm:p-4 border-0 outline-none"
    >
      <div className="relative flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-3xl border border-[#850E35]/15 bg-white text-[#850E35] shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[#850E35]/12 bg-[#FFFBF1] px-5 py-4 sm:px-7 sm:py-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#850E35] text-white shadow-xs">
              <Sparkles size={18} />
            </div>
            <div className="min-w-0">
              <h1 id={titleId} className="truncate text-base font-bold text-[#850E35] sm:text-lg">
                Syllabus Skill Analysis
              </h1>
              <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-[#850E35]/65">
                <FileText size={12} className="shrink-0" />
                <span className="truncate">{currentDoc?.document_name || "Academic Syllabus"}</span>
                {typeof currentDoc?.page_count === "number" && (
                  <span className="shrink-0 text-[#850E35]/45">
                    • {currentDoc.page_count} {currentDoc.page_count === 1 ? "page" : "pages"}
                  </span>
                )}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRequestClose}
            className="shrink-0 rounded-xl p-1.5 text-[#850E35]/60 transition-colors hover:bg-[#FFF5E4] hover:text-[#850E35] cursor-pointer"
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-5 py-5 sm:px-7 sm:py-6">
          {phase === "checking" && (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#850E35]/15 bg-[#FFF5E4] text-[#850E35]">
                <Loader2 size={26} className="animate-spin" />
              </div>
              <h2 className="text-base font-bold text-[#850E35]">Checking Syllabus Status</h2>
              <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-[#850E35]/65">
                Preparing your syllabus analysis workspace...
              </p>
            </div>
          )}

          {phase === "extracting" && (
            <div className="mx-auto max-w-lg py-4">
              <div className="mb-6 text-center">
                <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#850E35]/15 bg-[#FFF5E4] text-[#850E35]">
                  <Loader2 size={26} className="animate-spin" />
                </div>
                <h2 className="text-lg font-bold text-[#850E35]">{currentStage}</h2>
                <p className="mt-1.5 text-xs leading-relaxed text-[#850E35]/65">
                  We are reading your syllabus and identifying skills with supporting evidence.
                  Closing this dialog keeps progress running safely in the background.
                </p>
              </div>

              {actionError && (
                <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50/80 px-4 py-3 text-xs font-medium text-red-700">
                  <AlertTriangle size={15} className="shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <ol className="space-y-3" aria-label="Analysis progress stages">
                {EXTRACTION_STAGES.map((stageName, index) => {
                  const isCompleted = index < activeStageIndex;
                  const isActive = index === activeStageIndex;
                  return (
                    <li
                      key={stageName}
                      className={cn(
                        "flex items-center gap-3 rounded-2xl border px-4 py-3.5 transition-colors",
                        isCompleted
                          ? "border-emerald-200 bg-emerald-50/60 text-emerald-900"
                          : isActive
                          ? "border-[#850E35]/25 bg-[#FFF5E4]/80 text-[#850E35] shadow-2xs"
                          : "border-[#850E35]/10 bg-[#FFFBF1]/60 text-[#850E35]/50"
                      )}
                    >
                      <div
                        className={cn(
                          "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                          isCompleted
                            ? "bg-emerald-600 text-white"
                            : isActive
                            ? "bg-[#850E35] text-white"
                            : "border border-[#850E35]/20 bg-white text-[#850E35]/45"
                        )}
                      >
                        {isCompleted ? (
                          <Check size={14} />
                        ) : isActive ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          index + 1
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs sm:text-sm font-semibold">{stageName}</p>
                        <p className="text-[11px] opacity-75">
                          {isCompleted
                            ? "Completed"
                            : isActive
                            ? "In progress..."
                            : "Waiting"}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          {(phase === "failed" || phase === "cancelled") && (
            <div className="mx-auto max-w-md py-8 text-center">
              <div
                className={cn(
                  "mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border",
                  phase === "cancelled"
                    ? "border-amber-200 bg-amber-50 text-amber-600"
                    : "border-red-200 bg-red-50 text-red-600"
                )}
              >
                {phase === "cancelled" ? <XCircle size={26} /> : <AlertTriangle size={26} />}
              </div>
              <h2 className="text-lg font-bold text-[#850E35]">
                {phase === "cancelled" ? "Analysis Cancelled" : "Analysis Could Not Complete"}
              </h2>
              <p className="mt-2 text-xs sm:text-sm leading-relaxed text-[#850E35]/70">
                {errorMessage ||
                  (phase === "cancelled"
                    ? "You cancelled this syllabus analysis. You can start it again whenever ready."
                    : "Something went wrong while analyzing this syllabus. Please try again.")}
              </p>
            </div>
          )}

          {(phase === "review" || phase === "approving" || phase === "approval_failed") &&
            reviewData && (
              <div className="space-y-4">
                {phase === "approving" && (
                  <div className="flex items-center gap-3 rounded-2xl border border-[#850E35]/20 bg-[#FFF5E4] px-4 py-3 text-xs sm:text-sm font-semibold text-[#850E35]">
                    <Loader2 size={16} className="shrink-0 animate-spin" />
                    <span>Saving your approved skills. Please wait...</span>
                  </div>
                )}

                {phase === "approval_failed" && actionError && (
                  <div className="flex items-start gap-2.5 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs sm:text-sm text-red-800">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-600" />
                    <div className="min-w-0 flex-1">
                      <p className="font-bold">Could not save approved skills</p>
                      <p className="mt-0.5 text-xs text-red-700">{actionError}</p>
                    </div>
                  </div>
                )}

                {phase !== "approval_failed" && actionError && (
                  <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-medium text-red-700">
                    <AlertTriangle size={15} className="shrink-0" />
                    <span>{actionError}</span>
                  </div>
                )}

                {extractionStatus === "completed_with_warnings" && (
                  <div className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-900">
                    <Info size={15} className="mt-0.5 shrink-0 text-amber-600" />
                    <span>
                      Some sections of this syllabus returned partial results. Please review the
                      extracted skills below before approving.
                    </span>
                  </div>
                )}

                {/* Counts Summary & Filter Strip */}
                <div className="flex flex-col gap-3 rounded-2xl border border-[#850E35]/12 bg-[#FFFBF1] p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#850E35]/15 bg-white px-2.5 py-1 font-semibold text-[#850E35]">
                      Total extracted: <strong>{reviewData.items_count}</strong>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-800">
                      Eligible to save: <strong>{reviewData.eligible_items_count}</strong>
                    </span>
                    {reviewData.excluded_invalid_items_count > 0 && (
                      <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 font-semibold text-amber-800">
                        Excluded: <strong>{reviewData.excluded_invalid_items_count}</strong>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {[
                      { id: "all", label: `All (${reviewData.items_count})` },
                      { id: "eligible", label: `Verified (${reviewData.eligible_items_count})` },
                      ...(reviewData.excluded_invalid_items_count > 0
                        ? [
                            {
                              id: "excluded",
                              label: `Excluded (${reviewData.excluded_invalid_items_count})`,
                            },
                          ]
                        : []),
                    ].map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setFilterMode(tab.id)}
                        className={cn(
                          "rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer",
                          filterMode === tab.id
                            ? "bg-[#850E35] text-white"
                            : "border border-[#850E35]/15 bg-white text-[#850E35]/75 hover:bg-[#FFF5E4]"
                        )}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>

                {reviewData.eligible_items_count === 0 && (
                  <div className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-900">
                    <ShieldAlert size={16} className="mt-0.5 shrink-0 text-amber-600" />
                    <span>
                      No verified skills remain to approve. Items without verified supporting
                      evidence cannot be saved.
                    </span>
                  </div>
                )}

                {/* Extracted Skills List */}
                {filteredItems.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[#850E35]/20 bg-[#FFFBF1]/60 px-6 py-8 text-center text-xs text-[#850E35]/65">
                    No extracted skills match this filter.
                  </div>
                ) : (
                  <ul className="space-y-3">
                    {filteredItems.map((item) => {
                      const isRemoving = removingTempId === item.temp_id;
                      const actionsLocked =
                        removingTempId !== null ||
                        isApproving ||
                        phase === "approving" ||
                        phase === "approved";
                      const readableStatus = getReadableEligibilityLabel(item);

                      return (
                        <li
                          key={item.temp_id}
                          className={cn(
                            "rounded-2xl border p-4 transition-colors",
                            item.is_eligible
                              ? "border-[#850E35]/14 bg-white"
                              : "border-amber-300/80 bg-amber-50/35"
                          )}
                        >
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0 flex-1 space-y-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <h3 className="text-sm font-bold text-[#1E040D]">
                                  {item.skill_name}
                                </h3>
                                <span className="rounded-full border border-[#850E35]/15 bg-[#FFF5E4] px-2 py-0.5 text-[10px] font-bold text-[#850E35]">
                                  {getReadableSkillType(item.skill_type)}
                                </span>
                                {item.skill_category && (
                                  <span className="rounded-full border border-[#850E35]/10 bg-[#FFFBF1] px-2 py-0.5 text-[10px] font-medium text-[#850E35]/80">
                                    {item.skill_category}
                                  </span>
                                )}
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold",
                                    item.is_eligible
                                      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                      : "border-amber-300 bg-amber-100/70 text-amber-900"
                                  )}
                                >
                                  {item.is_eligible ? (
                                    <CheckCircle2 size={11} />
                                  ) : (
                                    <AlertTriangle size={11} />
                                  )}
                                  <span>{readableStatus}</span>
                                </span>
                              </div>

                              {item.description && (
                                <p className="text-xs leading-relaxed text-[#850E35]/75">
                                  {item.description}
                                </p>
                              )}

                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-medium text-[#850E35]/65">
                                {item.section_name && (
                                  <span className="inline-flex items-center gap-1">
                                    <BookOpen size={11} />
                                    {item.section_name}
                                  </span>
                                )}
                                {typeof item.verified_page_number === "number" &&
                                  item.verified_page_number >= 1 && (
                                    <span>Page {item.verified_page_number}</span>
                                  )}
                                {typeof item.confidence_score === "number" &&
                                  item.confidence_score > 0 && (
                                    <span>
                                      Confidence: {Math.round(item.confidence_score * 100)}%
                                    </span>
                                  )}
                              </div>

                              {item.evidence_quote && (
                                <blockquote className="rounded-xl border border-[#850E35]/10 bg-[#FFFBF1] px-3 py-2 text-xs italic text-[#1E040D]/80">
                                  &ldquo;{item.evidence_quote}&rdquo;
                                </blockquote>
                              )}

                              {!item.is_eligible &&
                                Array.isArray(item.validation_warnings) &&
                                item.validation_warnings.length > 0 && (
                                  <ul className="space-y-1 pt-0.5 text-[11px] text-amber-800">
                                    {item.validation_warnings.map((warning, wIdx) => (
                                      <li key={wIdx} className="flex items-start gap-1.5">
                                        <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                                        <span>{warning}</span>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                            </div>

                            <button
                              type="button"
                              onClick={() => handleRemoveItem(item.temp_id)}
                              disabled={actionsLocked}
                              className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-xl border border-[#850E35]/15 bg-white px-3 py-1.5 text-xs font-semibold text-[#850E35]/80 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                              aria-label={`Remove ${item.skill_name}`}
                            >
                              {isRemoving ? (
                                <Loader2 size={13} className="animate-spin" />
                              ) : (
                                <Trash2 size={13} />
                              )}
                              <span>{isRemoving ? "Removing..." : "Remove"}</span>
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

          {phase === "approved" && (
            <div className="mx-auto max-w-md py-6 text-center">
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-600 shadow-2xs">
                <CheckCircle2 size={28} />
              </div>
              <h2 className="text-xl font-bold text-[#850E35]">
                {approvedSummary?.alreadyApproved
                  ? "Syllabus Skills Already Approved"
                  : "Syllabus Skills Approved"}
              </h2>
              <p className="mt-2 text-xs sm:text-sm leading-relaxed text-[#850E35]/75">
                {typeof approvedSummary?.total_saved_evidence === "number"
                  ? `${approvedSummary.total_saved_evidence} verified skill ${
                      approvedSummary.total_saved_evidence === 1 ? "evidence record is" : "evidence records are"
                    } saved for this syllabus.`
                  : "Verified syllabus skills have been saved to your account."}
              </p>

              {(approvedSummary?.duplicates_skipped > 0 ||
                approvedSummary?.excluded_invalid_items > 0) && (
                <div className="mt-4 space-y-1.5 rounded-2xl border border-[#850E35]/12 bg-[#FFFBF1] px-4 py-3 text-xs text-[#850E35]/80">
                  {approvedSummary.duplicates_skipped > 0 && (
                    <p>
                      {approvedSummary.duplicates_skipped} duplicate{" "}
                      {approvedSummary.duplicates_skipped === 1 ? "entry was" : "entries were"}{" "}
                      skipped.
                    </p>
                  )}
                  {approvedSummary.excluded_invalid_items > 0 && (
                    <p>
                      {approvedSummary.excluded_invalid_items} unverified{" "}
                      {approvedSummary.excluded_invalid_items === 1 ? "item was" : "items were"}{" "}
                      excluded.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex flex-col-reverse gap-2.5 border-t border-[#850E35]/12 bg-[#FFFBF1] px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7">
          {phase === "checking" && (
            <div className="flex w-full justify-end">
              <button
                type="button"
                onClick={handleRequestClose}
                className="rounded-xl border border-[#850E35]/20 bg-white px-4 py-2 text-xs font-semibold text-[#850E35] transition-colors hover:bg-[#FFF5E4] cursor-pointer"
              >
                Close
              </button>
            </div>
          )}

          {phase === "extracting" && (
            <>
              <button
                type="button"
                onClick={handleCancelExtraction}
                disabled={isCancelling || !jobId}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-white px-4 py-2 text-xs font-semibold text-red-700 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                {isCancelling ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <XCircle size={13} />
                )}
                <span>{isCancelling ? "Cancelling..." : "Cancel Analysis"}</span>
              </button>

              <button
                type="button"
                onClick={handleRequestClose}
                className="rounded-xl border border-[#850E35]/20 bg-white px-4 py-2 text-xs font-semibold text-[#850E35] transition-colors hover:bg-[#FFF5E4] cursor-pointer"
              >
                Close
              </button>
            </>
          )}

          {(phase === "failed" || phase === "cancelled") && (
            <>
              <button
                type="button"
                onClick={handleRequestClose}
                className="rounded-xl border border-[#850E35]/20 bg-white px-4 py-2 text-xs font-semibold text-[#850E35] transition-colors hover:bg-[#FFF5E4] cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  if (currentDoc) {
                    runPreflight(currentDoc);
                  }
                }}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#850E35] px-5 py-2.5 text-xs font-bold text-white shadow-xs transition-colors hover:bg-[#6e092c] cursor-pointer"
              >
                <RotateCcw size={13} />
                <span>Try Again</span>
              </button>
            </>
          )}

          {(phase === "review" || phase === "approving" || phase === "approval_failed") && (
            <>
              <button
                type="button"
                onClick={handleRequestClose}
                className="rounded-xl border border-[#850E35]/20 bg-white px-4 py-2 text-xs font-semibold text-[#850E35] transition-colors hover:bg-[#FFF5E4] cursor-pointer"
              >
                Close
              </button>

              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
                {phase === "approval_failed" ? (
                  <button
                    type="button"
                    onClick={handleApproveAndSave}
                    disabled={!canApproveNow}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#850E35] px-5 py-2.5 text-xs font-bold text-white shadow-xs transition-colors hover:bg-[#6e092c] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                  >
                    <RotateCcw size={13} />
                    <span>Retry Approval</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleApproveAndSave}
                    disabled={!canApproveNow}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#850E35] px-5 py-2.5 text-xs font-bold text-white shadow-xs transition-colors hover:bg-[#6e092c] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                  >
                    {phase === "approving" ? (
                      <>
                        <Loader2 size={13} className="animate-spin" />
                        <span>Approving...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 size={13} />
                        <span>Approve &amp; Save</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </>
          )}

          {phase === "approved" && (
            <>
              <button
                type="button"
                onClick={handleRequestClose}
                className="rounded-xl border border-[#850E35]/20 bg-white px-4 py-2 text-xs font-semibold text-[#850E35] transition-colors hover:bg-[#FFF5E4] cursor-pointer"
              >
                Done
              </button>
              <button
                type="button"
                onClick={() => {
                  const docToOpen = currentDoc;
                  handleRequestClose();
                  if (docToOpen) {
                    onOpenAnalytics?.(docToOpen);
                  }
                }}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#850E35] px-5 py-2.5 text-xs font-bold text-white shadow-xs transition-colors hover:bg-[#6e092c] cursor-pointer"
              >
                <BarChart3 size={13} />
                <span>View Analytics</span>
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
