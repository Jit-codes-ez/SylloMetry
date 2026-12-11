import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Sparkles,
  Loader2,
  CheckCircle2,
  AlertCircle,
  FileText,
  Briefcase,
  Plus,
  Trash2,
  Layers,
  ArrowRight,
  RefreshCw,
  Search,
  Check,
  Play,
  Info,
  Filter,
  Tag,
  BookOpen,
  Wrench,
  Cpu,
  BookmarkCheck,
  ShieldAlert,
  RotateCcw,
  RotateCcwClock,
  RotateCw,
  Brain,
  Bell,
  BellRing,
  BellOff,
} from 'lucide-react';
import {
  getDocumentExtractionPreview,
  saveDocumentOccupationsBatch,
  startSkillExtraction,
  getExtractionJobStatus,
  saveDocumentSkills,
  getGeminiModels,
  getDocumentExtractionStatus,
  getJobDescriptionTextPreview,
  startJobDescriptionSkillExtraction,
  getJobDescriptionExtractionStatus,
  saveJobDescriptionSkills,
} from '@/lib/adminAuth';
import {
  getNotificationPermission,
  getNotificationPreference,
  setNotificationPreference,
  toggleSkillExtractionNotifications,
  isNotificationSupported,
  notifySkillExtractionTerminalState,
} from '@/lib/skillExtractionNotification';
import NotificationTutorialModal from './NotificationTutorialModal';

import geminiLogo from '/logos/gemini.svg';
import groqLogo from '/logos/groq.svg';

const getProviderLogo = (model) => {
  if (!model) return geminiLogo;
  const prov = String(model.provider || '').toLowerCase();
  const mId = String(model.model_id || '').toLowerCase();
  const mKey = String(model.model_key || '').toLowerCase();
  const isGroq =
    prov === 'groq' ||
    mId.startsWith('openai/') ||
    mId.includes('groq') ||
    mKey.includes('groq') ||
    mKey.includes('gpt');
  return isGroq ? groqLogo : geminiLogo;
};

const getProviderAlt = (model) => {
  if (!model) return 'Google Gemini logo';
  const prov = String(model.provider || '').toLowerCase();
  const mId = String(model.model_id || '').toLowerCase();
  const mKey = String(model.model_key || '').toLowerCase();
  const isGroq =
    prov === 'groq' ||
    mId.startsWith('openai/') ||
    mId.includes('groq') ||
    mKey.includes('groq') ||
    mKey.includes('gpt');
  return isGroq ? 'Groq logo' : 'Google Gemini logo';
};

const FALLBACK_GEMINI_MODELS = [
  {
    model_key: 'gemini-3.1-flash-lite',
    model_id: 'gemini-3.1-flash-lite',
    provider: 'Google Gemini',
    display_name: 'Gemini 3.1 Flash-Lite',
    tag: '(Standard)',
    description: 'Standard primary extraction option optimized for rapid document processing, balanced consistency, and low latency.',
    is_enabled: true,
  },
  {
    model_key: 'gemini-3.5-flash-lite',
    model_id: 'gemini-3.5-flash-lite',
    provider: 'Google Gemini',
    display_name: 'Gemini 3.5 Flash-Lite',
    tag: 'Most Reliable',
    description: 'Most reliable extraction model offering strict negative constraint adherence, comprehensive extraction accuracy, and high quality.',
    is_enabled: true,
  },
  {
    model_key: 'gpt-oss-120b',
    model_id: 'openai/gpt-oss-120b',
    provider: 'Groq',
    display_name: 'GPT-OSS 120B',
    tag: 'Faster',
    description: 'Faster open-weight reasoning model via Groq LPU inference for high-speed technical skill extraction.',
    is_enabled: true,
  },
];

const ALLOWED_SKILL_TYPES = new Set(['tool', 'technique', 'concept', 'domain_knowledge']);

const getJdEvidenceIssues = (skill) => {
  if (!skill) return ['Missing skill data.'];
  const issues = [];
  if (skill.needs_review) {
    issues.push('Flagged for manual review (needs_review=true) by backend verification.');
  }
  const qStatus = skill.quote_validation_status;
  if (qStatus !== 'exact_page_match' && qStatus !== 'page_mismatch') {
    issues.push('Supporting evidence quote is unverified against the PDF text.');
  }
  if (!String(skill.raw_phrase || '').trim()) {
    issues.push('Original evidence phrase (raw_phrase) is empty.');
  }
  if (!String(skill.evidence_quote || '').trim()) {
    issues.push('Supporting evidence quote is empty.');
  }
  return issues;
};

const getInitialJdSelectionId = (canonicalMatch) => {
  if (!canonicalMatch) return null;
  if (canonicalMatch.match_status === 'ambiguous' || canonicalMatch.match_status === 'new') {
    return null;
  }
  if (
    (canonicalMatch.match_status === 'exact' ||
      canonicalMatch.match_status === 'variant' ||
      canonicalMatch.match_status === 'alias') &&
    canonicalMatch.matched_skill_id
  ) {
    return Number(canonicalMatch.matched_skill_id);
  }
  return null;
};

const mapExtractedSkillItem = (s, idx, fallbackExtMethod, modelKey, isJdMode) => {
  const canonicalMatch = s?.canonical_match || null;
  const rawType = String(s?.skill_type || 'tool').toLowerCase();
  const normalizedType = ALLOWED_SKILL_TYPES.has(rawType) ? rawType : isJdMode ? '' : rawType;

  return {
    temp_id:
      s?.temp_id || `skill_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    skill_name: String(s?.skill_name || ''),
    skill_type: normalizedType,
    skill_category: String(s?.skill_category || ''),
    description: String(s?.description || ''),
    depth_cue: String(s?.depth_cue || ''),
    raw_phrase: String(s?.raw_phrase || ''),
    evidence_quote: String(s?.evidence_quote || ''),
    page_number: s?.page_number ?? 1,
    verified_page_number: s?.verified_page_number ?? s?.page_number ?? 1,
    quote_validation_status: String(s?.quote_validation_status || (isJdMode ? 'unverified' : 'exact_page_match')),
    section_name: String(s?.section_name || ''),
    confidence: s?.confidence ?? null,
    confidence_score: typeof s?.confidence_score === 'number' ? s.confidence_score : (typeof s?.confidence === 'number' ? s.confidence : 0.0),
    aliases: Array.isArray(s?.aliases) ? s.aliases : [],
    extraction_method:
      s?.extraction_method || fallbackExtMethod || `llm/${modelKey || 'gemini-3.1-flash-lite'}/v2`,
    needs_review: Boolean(s?.needs_review),
    validation_warnings: Array.isArray(s?.validation_warnings) ? s.validation_warnings : [],
    canonical_match: canonicalMatch,
    // JD explicit approval state (unapproved by default; never auto-select ambiguous candidates)
    decision: null,
    selected_skill_id: isJdMode ? getInitialJdSelectionId(canonicalMatch) : null,
    custom_skill_id_input: '',
  };
};

export default function ExtractSkillsModal({
  doc,
  document: docProp,
  mode = 'qualification_file',
  isOpen,
  onClose,
  onSuccess,
}) {
  const docItem = doc || docProp;
  const isJdMode = mode === 'job_description';
  const targetDocId = isJdMode ? docItem?.job_description_id : docItem?.document_id;
  const docDisplayTitle = isJdMode
    ? `${docItem?.employer_name || 'Employer'} — ${docItem?.job_title || docItem?.original_filename || 'Job Description'}`
    : docItem?.document_name || '';

  // Active Tab: 'skills' (Extracted Skills), 'occupations' (Occupation/Role - QF only), 'text' (Complete Extracted Text)
  const [activeTab, setActiveTab] = useState(isJdMode ? 'skills' : 'occupations');

  // Loading & Error States for Initial Preview (Part 3)
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  // Extracted Data (Part 3)
  const [pages, setPages] = useState([]);
  const [totalCharacters, setTotalCharacters] = useState(0);
  const [totalPages, setTotalPages] = useState(0);

  // Editable Occupations State (Part 3)
  const [occupations, setOccupations] = useState([]);

  // Submission & Validation States for Occupations (Part 3)
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [submitSuccess, setSubmitSuccess] = useState(null);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [isOccupationsSaved, setIsOccupationsSaved] = useState(false);
  const [validationErrors, setValidationErrors] = useState({});

  // Part 4: Gemini Skill Extraction & Temporary Review States
  const [isExtractingSkills, setIsExtractingSkills] = useState(false);
  const [extractionJobId, setExtractionJobId] = useState(null);
  const [extractionProgress, setExtractionProgress] = useState({
    windows_done: 0,
    total_windows: 0,
    current_step: '',
  });
  const [extractionError, setExtractionError] = useState(null);
  const [extractionErrorCategory, setExtractionErrorCategory] = useState(null);
  const [extractedSkills, setExtractedSkills] = useState([]);
  const [isSkillsExtracted, setIsSkillsExtracted] = useState(false);

  // Multi-Model AI Extraction States (Gemini & Groq)
  const [availableModels, setAvailableModels] = useState(FALLBACK_GEMINI_MODELS);
  const [selectedModel, setSelectedModel] = useState('gemini-3.1-flash-lite'); // Gemini 3.1 Flash-Lite (Standard) (Primary/Default) default
  const [activeJobModelDisplayName, setActiveJobModelDisplayName] = useState(null);

  // Part 5: Transactional Skill Saving States
  const [isSavingSkills, setIsSavingSkills] = useState(false);
  const [saveSkillsSuccess, setSaveSkillsSuccess] = useState(null);
  const [saveSkillsError, setSaveSkillsError] = useState(null);
  const [isSkillsSaved, setIsSkillsSaved] = useState(false);
  const [saveSummary, setSaveSummary] = useState(null);

  // Part 4 Filters & Search in Skill Review Interface
  const [skillSearchQuery, setSkillSearchQuery] = useState('');
  const [skillTypeFilter, setSkillTypeFilter] = useState('all');
  const [jdDecisionFilter, setJdDecisionFilter] = useState('all');

  // Text Filter / Search inside Complete Extracted Text
  const [textSearchQuery, setTextSearchQuery] = useState('');
  const [selectedPageFilter, setSelectedPageFilter] = useState('all');

  // Polling & concurrent submit protection refs
  const pollingRef = useRef(null);
  const inFlightSaveRef = useRef(false);
  const saveAlertRef = useRef(null);

  // Desktop Notification State for Skill Extraction Completion
  const [notificationPermission, setNotificationPermission] = useState(getNotificationPermission());
  const [isNotificationEnabled, setIsNotificationEnabled] = useState(getNotificationPreference());
  const [notificationFeedback, setNotificationFeedback] = useState(null);
  const [isTutorialOpen, setIsTutorialOpen] = useState(false);

  const isNotificationActive = notificationPermission === 'granted' && isNotificationEnabled;

  // Real-time permission checking when returning to this tab
  useEffect(() => {
    const handleRecheckPermission = () => {
      const current = getNotificationPermission();
      setNotificationPermission((prevPerm) => {
        if (prevPerm !== current) {
          if (current === 'granted') {
            setNotificationPreference(true);
            setIsNotificationEnabled(true);
            setNotificationFeedback('Chrome desktop notifications are now active!');
            setTimeout(() => setNotificationFeedback(null), 5000);
          }
          return current;
        }
        return prevPerm;
      });
      setIsNotificationEnabled(getNotificationPreference());
    };

    window.addEventListener('focus', handleRecheckPermission);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleRecheckPermission();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('focus', handleRecheckPermission);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const handleToggleNotification = async () => {
    // If notifications are blocked in browser, clicking opens the step-by-step tutorial!
    if (notificationPermission === 'denied') {
      setIsTutorialOpen(true);
      return;
    }

    const res = await toggleSkillExtractionNotifications();
    if (res.permission === 'denied') {
      setIsTutorialOpen(true);
      setNotificationPermission('denied');
      setIsNotificationEnabled(false);
      return;
    }

    setNotificationPermission(res.permission);
    setIsNotificationEnabled(res.active);
    if (res.message) {
      setNotificationFeedback(res.message);
      setTimeout(() => {
        setNotificationFeedback((prev) => (prev === res.message ? null : prev));
      }, 6000);
    }
  };

  const startPollingJob = (jobId, fallbackModelDisplayName = null, fallbackExtMethod = null) => {
    if (pollingRef.current) clearInterval(pollingRef.current);

    pollingRef.current = setInterval(async () => {
      try {
        const statusRes = await getExtractionJobStatus(jobId);

        if (statusRes.progress) {
          setExtractionProgress(statusRes.progress);
        }
        if (statusRes.selected_model) {
          setActiveJobModelDisplayName(statusRes.selected_model);
        }

        if (
          statusRes.status === 'completed' ||
          statusRes.status === 'completed_with_warnings' ||
          statusRes.status === 'done'
        ) {
          clearInterval(pollingRef.current);
          pollingRef.current = null;
          setIsExtractingSkills(false);
          setIsSkillsExtracted(true);

          const finalModelName = statusRes.selected_model || fallbackModelDisplayName || 'Gemini';
          const finalExtMethod = statusRes.extraction_method || fallbackExtMethod;
          if (finalModelName) setActiveJobModelDisplayName(finalModelName);

          const rawSkills = statusRes.extracted_skills || [];
          const mappedSkills = rawSkills.map((s, idx) =>
            mapExtractedSkillItem(s, idx, finalExtMethod, statusRes.model_key, isJdMode)
          );

          setExtractedSkills(mappedSkills);
          setIsSkillsSaved(false);
          setSaveSummary(null);

          // Trigger native Windows desktop notification on terminal success / partial completion
          notifySkillExtractionTerminalState({
            jobId,
            status: statusRes.status,
            documentName: docDisplayTitle,
            documentId: targetDocId,
            extractedCount: mappedSkills.length,
            failedWindowsCount: statusRes.summary?.windows_failed || 0,
            totalWindows: statusRes.summary?.windows_total || statusRes.progress?.total_windows || 0,
            onNotificationClick: () => {
              try { window.focus(); } catch { /* ignore focus errors */ }
              setActiveTab('skills');
              window.dispatchEvent(
                new CustomEvent('syllo:open-extraction-review', {
                  detail: { documentId: targetDocId, jobId, mode },
                })
              );
            },
          });
        } else if (statusRes.status === 'failed') {
          clearInterval(pollingRef.current);
          pollingRef.current = null;
          setIsExtractingSkills(false);
          const failureMessage = statusRes.error || 'Skill extraction failed. Please retry.';
          setExtractionError(failureMessage);
          setExtractionErrorCategory(statusRes.error_category || null);

          // Trigger native Windows desktop notification on terminal failure
          notifySkillExtractionTerminalState({
            jobId,
            status: 'failed',
            documentName: docDisplayTitle,
            documentId: targetDocId,
            errorMessage: failureMessage,
            onNotificationClick: () => {
              try { window.focus(); } catch { /* ignore focus errors */ }
              setActiveTab('skills');
              window.dispatchEvent(
                new CustomEvent('syllo:open-extraction-review', {
                  detail: { documentId: targetDocId, jobId, mode },
                })
              );
            },
          });
        }
      } catch (pollErr) {
        console.error('Error polling extraction job:', pollErr);
      }
    }, 2000);
  };

  // Clear polling interval on unmount
  useEffect(() => {
    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, []);

  // Fetch extraction preview, allowlisted models, and existing job status on modal open
  useEffect(() => {
    if (!isOpen || !targetDocId) return undefined;
    let isMounted = true;
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }

    async function loadExtractionData() {
      setIsLoading(true);
      setFetchError(null);
      setSubmitError(null);
      setSubmitSuccess(null);

      try {
        if (isJdMode) {
          const res = await getJobDescriptionTextPreview(targetDocId);
          if (!isMounted) return;

          const previewPages = (res.pages || []).map((p) => ({
            ...p,
            text: p.text ?? p.page_text ?? '',
          }));
          const computedChars =
            typeof res.total_characters === 'number'
              ? res.total_characters
              : previewPages.reduce(
                  (acc, p) => acc + (typeof p.char_count === 'number' ? p.char_count : String(p.text || '').length),
                  0
                );
          setPages(previewPages);
          setTotalPages(res.total_pages || previewPages.length);
          setTotalCharacters(computedChars);
          setOccupations([]);
          setIsSubmitted(true);
          setIsOccupationsSaved(true);
        } else {
          const res = await getDocumentExtractionPreview(targetDocId);
          if (!isMounted) return;

          setPages(res.pages || []);
          setTotalPages(res.total_pages || (res.pages ? res.pages.length : 0));
          setTotalCharacters(res.total_characters || 0);

          // Map occupations with unique local client IDs for editing
          const mappedOccs = (res.occupations || []).map((o, idx) => ({
            id: `occ_${Date.now()}_${idx}_${Math.random().toString(36).substr(2, 4)}`,
            occupation_code: String(o.occupation_code || ''),
            occupation_name: String(o.occupation_name || ''),
            source_page: o.source_page ?? null,
          }));

          setOccupations(mappedOccs);

          // If occupations were already submitted previously in DB, mark complete to enable Extract Skills
          if (res.is_already_submitted) {
            setIsSubmitted(true);
            setIsOccupationsSaved(true);
          } else {
            setIsSubmitted(false);
            setIsOccupationsSaved(false);
          }
        }
      } catch (err) {
        if (!isMounted) return;
        setFetchError(
          err.message ||
            'Failed to extract text from the PDF document. It may be empty or scanned.'
        );
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }

    loadExtractionData();

    // Fetch allowlisted models from backend
    getGeminiModels()
      .then((res) => {
        if (isMounted && res && res.models && res.models.length > 0) {
          setAvailableModels(res.models);
        }
      })
      .catch((err) => {
        console.warn('Could not load Gemini models from backend, using defaults:', err);
      });

    // Check if an extraction job is active or completed for this document
    const statusPromise = isJdMode
      ? getJobDescriptionExtractionStatus(targetDocId)
      : getDocumentExtractionStatus(targetDocId);

    statusPromise
      .then((statusRes) => {
        if (!isMounted) return;
        const latest = statusRes?.latest_job;
        if (latest) {
          const mName = latest.summary_data?.selected_model || latest.selected_model;
          const mKey = latest.summary_data?.model_key || latest.model_key;
          const extMethod = latest.summary_data?.extraction_method || latest.extraction_method;
          if (mName) setActiveJobModelDisplayName(mName);
          if (mKey) setSelectedModel(mKey);
          if (latest.job_id) setExtractionJobId(latest.job_id);

          if (latest.status === 'in_progress' || latest.status === 'running') {
            setIsExtractingSkills(true);
            setExtractionJobId(latest.job_id);
            setActiveTab('skills');
            startPollingJob(latest.job_id, mName, extMethod);
          } else if (
            (latest.status === 'completed' || latest.status === 'completed_with_warnings' || latest.status === 'done') &&
            latest.extraction_data &&
            latest.extraction_data.length > 0
          ) {
            setIsSkillsExtracted(true);
            const rawSkills = latest.extraction_data || [];
            const mappedSkills = rawSkills.map((s, idx) =>
              mapExtractedSkillItem(s, idx, extMethod, mKey, isJdMode)
            );
            setExtractedSkills(mappedSkills);
          } else if (latest.status === 'failed' && isJdMode) {
            setExtractionError(latest.error || 'Previous skill extraction failed. You can retry below.');
            setExtractionErrorCategory(latest.error_category || null);
          }
        }
      })
      .catch((err) => {
        console.warn('Could not check extraction status:', err);
      });

    return () => {
      isMounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, targetDocId, isJdMode]);

  // Handle Input Changes for Occupations (Part 3)
  const handleOccupationChange = (id, field, value) => {
    setOccupations((prev) =>
      prev.map((occ) => (occ.id === id ? { ...occ, [field]: value } : occ))
    );
    setValidationErrors((prev) => {
      if (!prev[id]) return prev;
      const updated = { ...prev };
      delete updated[id]?.[field];
      return updated;
    });
    setSubmitError(null);
    setIsOccupationsSaved(false);
  };

  // Add a new empty occupation row (Part 3)
  const handleAddOccupation = () => {
    const newId = `occ_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`;
    setOccupations((prev) => [
      ...prev,
      {
        id: newId,
        occupation_code: '',
        occupation_name: '',
        source_page: null,
      },
    ]);
    setSubmitError(null);
    setIsOccupationsSaved(false);
  };

  // Remove an occupation row (Part 3)
  const handleRemoveOccupation = (id) => {
    setOccupations((prev) => prev.filter((occ) => occ.id !== id));
    setValidationErrors((prev) => {
      const updated = { ...prev };
      delete updated[id];
      return updated;
    });
    setSubmitError(null);
    setIsOccupationsSaved(false);
  };

  // Validate occupations before submission (Part 3)
  const validateForm = () => {
    const errors = {};
    let hasError = false;

    if (occupations.length === 0) {
      setSubmitError('At least one occupation or target role must be listed.');
      return false;
    }

    const seenCodes = new Set();

    occupations.forEach((occ) => {
      const rowErrors = {};
      const code = String(occ.occupation_code || '').trim();
      const name = String(occ.occupation_name || '').trim();

      if (!code) {
        rowErrors.occupation_code = 'Occupation Code is required.';
        hasError = true;
      } else if (code.length > 50) {
        rowErrors.occupation_code = 'Max 50 characters allowed.';
        hasError = true;
      } else if (seenCodes.has(code.toLowerCase())) {
        rowErrors.occupation_code = 'Duplicate code in table.';
        hasError = true;
      } else {
        seenCodes.add(code.toLowerCase());
      }

      if (name.length > 255) {
        rowErrors.occupation_name = 'Max 255 characters allowed.';
        hasError = true;
      }

      if (Object.keys(rowErrors).length > 0) {
        errors[occ.id] = rowErrors;
      }
    });

    setValidationErrors(errors);

    if (hasError) {
      setSubmitError(
        'Please correct the highlighted errors in the occupation table before submitting.'
      );
      return false;
    }

    return true;
  };

  // Submit Occupations to Backend (Part 3)
  const handleSubmitOccupations = async () => {
    if (isSubmitting || (isSubmitted && isOccupationsSaved)) return;
    setSubmitError(null);
    setSubmitSuccess(null);

    if (!validateForm()) return;

    setIsSubmitting(true);
    try {
      const payload = occupations.map((occ) => ({
        occupation_code: String(occ.occupation_code).trim(),
        occupation_name: String(occ.occupation_name).trim(),
        source_page: occ.source_page ?? null,
      }));

      const res = await saveDocumentOccupationsBatch(
        docItem.document_id,
        payload
      );

      setSubmitSuccess(
        res.message || 'Occupations and associations saved successfully!'
      );
      setIsSubmitted(true);
      setIsOccupationsSaved(true);

      if (onSuccess) onSuccess();
    } catch (err) {
      setSubmitError(err.message || 'Failed to save occupations. Please retry.');
      setIsOccupationsSaved(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  // =========================================================================
  // PART 4: GEMINI SKILL EXTRACTION & REVIEW HANDLERS
  // =========================================================================

  const handleStartSkillExtraction = async () => {
    if (isExtractingSkills) return;
    if (!isJdMode && !isSubmitted) return;

    if (!selectedModel) {
      setActiveTab('skills');
      setExtractionError('Please select an AI extraction model before starting.');
      return;
    }

    // Switch to skills tab immediately
    setActiveTab('skills');
    setIsExtractingSkills(true);
    setExtractionError(null);
    setExtractionErrorCategory(null);
    setIsSkillsSaved(false);
    setSaveSummary(null);
    setSaveSkillsSuccess(null);
    setSaveSkillsError(null);
    setExtractionProgress({
      windows_done: 0,
      total_windows: 0,
      current_step: 'Initiating AI skill extraction...',
    });

    try {
      const chosenModelObj = availableModels.find((m) => m.model_key === selectedModel);
      const chosenName = chosenModelObj?.display_name || selectedModel;
      setActiveJobModelDisplayName(chosenName);

      // Start skill extraction background job with admin-selected model
      const startRes = isJdMode
        ? await startJobDescriptionSkillExtraction(targetDocId, false, selectedModel)
        : await startSkillExtraction(targetDocId, false, selectedModel);
      const jobId = startRes.job_id;
      setExtractionJobId(jobId);

      const jobModelName = startRes.selected_model || chosenName;
      const jobExtMethod = startRes.extraction_method;
      setActiveJobModelDisplayName(jobModelName);

      startPollingJob(jobId, jobModelName, jobExtMethod);
    } catch (err) {
      if (isJdMode && err.status === 409) {
        try {
          const statusRes = await getJobDescriptionExtractionStatus(targetDocId);
          const latest = statusRes?.latest_job;
          if (latest && (latest.status === 'in_progress' || latest.status === 'running') && latest.job_id) {
            setExtractionJobId(latest.job_id);
            startPollingJob(latest.job_id, latest.selected_model, latest.extraction_method);
            return;
          }
        } catch {
          // Fall through to showing conflict error message
        }
      }
      setIsExtractingSkills(false);
      setExtractionError(
        err.message || 'Failed to start skill extraction. Please retry.'
      );
    }
  };

  // Update a single skill field in the editable review state
  const handleSkillChange = (tempId, field, value) => {
    setExtractedSkills((prev) =>
      prev.map((skill) => {
        if (skill.temp_id !== tempId) return skill;
        return {
          ...skill,
          [field]: value,
        };
      })
    );
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
  };

  // JD-specific explicit decision handlers
  const handleJdDecisionChange = (tempId, nextDecision, selectedIdOverride = undefined) => {
    setExtractedSkills((prev) =>
      prev.map((skill) => {
        if (skill.temp_id !== tempId) return skill;
        const issues = getJdEvidenceIssues(skill);
        if ((nextDecision === 'use_existing' || nextDecision === 'create_new') && issues.length > 0) {
          return skill;
        }
        let nextSelectedId = skill.selected_skill_id;
        if (selectedIdOverride !== undefined) {
          nextSelectedId = selectedIdOverride;
        } else if (nextDecision === 'use_existing' && !nextSelectedId) {
          nextSelectedId = getInitialJdSelectionId(skill.canonical_match);
        }
        return {
          ...skill,
          decision: nextDecision,
          selected_skill_id: nextSelectedId,
        };
      })
    );
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
    setSaveSkillsSuccess(null);
  };

  const handleJdSelectCandidate = (tempId, skillId) => {
    const parsedId = Number(skillId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) return;
    setExtractedSkills((prev) =>
      prev.map((skill) => {
        if (skill.temp_id !== tempId) return skill;
        if (getJdEvidenceIssues(skill).length > 0) return skill;
        return {
          ...skill,
          decision: 'use_existing',
          selected_skill_id: parsedId,
          custom_skill_id_input: '',
        };
      })
    );
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
    setSaveSkillsSuccess(null);
  };

  const handleJdCustomSkillIdChange = (tempId, rawValue) => {
    const trimmed = String(rawValue || '').trim();
    const numericId = trimmed && /^\d+$/.test(trimmed) ? Number(trimmed) : null;
    setExtractedSkills((prev) =>
      prev.map((skill) => {
        if (skill.temp_id !== tempId) return skill;
        return {
          ...skill,
          custom_skill_id_input: rawValue,
          selected_skill_id: numericId && numericId > 0 ? numericId : null,
        };
      })
    );
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
    setSaveSkillsSuccess(null);
  };

  const handleJdApproveCleanExactMatches = () => {
    setExtractedSkills((prev) =>
      prev.map((skill) => {
        if (skill.decision !== null) return skill;
        if (getJdEvidenceIssues(skill).length > 0) return skill;
        const cm = skill.canonical_match;
        if (
          cm &&
          cm.match_status === 'exact' &&
          !cm.alias_conflict &&
          cm.matched_skill_id
        ) {
          return {
            ...skill,
            decision: 'use_existing',
            selected_skill_id: Number(cm.matched_skill_id),
          };
        }
        return skill;
      })
    );
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
  };

  const handleJdExcludeInvalidItems = () => {
    setExtractedSkills((prev) =>
      prev.map((skill) => {
        if (getJdEvidenceIssues(skill).length > 0 && skill.decision !== 'exclude') {
          return {
            ...skill,
            decision: 'exclude',
          };
        }
        return skill;
      })
    );
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
  };

  // Remove a skill completely from the review state (QF mode)
  const handleRemoveSkill = (tempId) => {
    setExtractedSkills((prev) => prev.filter((skill) => skill.temp_id !== tempId));
    setIsSkillsSaved(false);
    setSaveSkillsError(null);
  };

  // Part 5 / Phase 2B: Save Reviewed Skills and Evidence to Database
  const handleSaveSkills = async () => {
    if (inFlightSaveRef.current || isSavingSkills) return;
    if (!isJdMode && isSkillsSaved) return;

    setSaveSkillsError(null);
    setSaveSkillsSuccess(null);

    if (isJdMode) {
      const decidedSkills = extractedSkills.filter(
        (s) => s.decision === 'use_existing' || s.decision === 'create_new' || s.decision === 'exclude'
      );

      if (decidedSkills.length === 0) {
        setSaveSkillsError(
          'No items have been approved or excluded yet. Select Use Existing, Create New, or Exclude before saving.'
        );
        return;
      }

      for (let i = 0; i < decidedSkills.length; i++) {
        const s = decidedSkills[i];
        const cardIndex = extractedSkills.findIndex((item) => item.temp_id === s.temp_id) + 1;
        if (s.decision === 'exclude') continue;

        const issues = getJdEvidenceIssues(s);
        if (issues.length > 0) {
          setSaveSkillsError(
            `Skill #${cardIndex} ('${s.skill_name || 'Unnamed'}') failed evidence validation (${issues[0]}). Exclude it instead of approving.`
          );
          return;
        }

        if (s.decision === 'use_existing') {
          if (!s.selected_skill_id || !Number.isInteger(Number(s.selected_skill_id)) || Number(s.selected_skill_id) <= 0) {
            setSaveSkillsError(
              `Skill #${cardIndex} ('${s.skill_name}') requires selecting an existing canonical skill ID.`
            );
            return;
          }
        } else if (s.decision === 'create_new') {
          if (!String(s.skill_name || '').trim()) {
            setSaveSkillsError(`Skill #${cardIndex} (Create New) requires a canonical skill name.`);
            return;
          }
          if (!ALLOWED_SKILL_TYPES.has(String(s.skill_type || '').trim().toLowerCase())) {
            setSaveSkillsError(
              `Skill #${cardIndex} ('${s.skill_name}') has invalid skill type '${s.skill_type}'. Allowed: tool, technique, concept, domain_knowledge.`
            );
            return;
          }
          if (!String(s.skill_category || '').trim()) {
            setSaveSkillsError(`Skill #${cardIndex} ('${s.skill_name}') requires a skill category.`);
            return;
          }
          if (!String(s.description || '').trim()) {
            setSaveSkillsError(`Skill #${cardIndex} ('${s.skill_name}') requires a description.`);
            return;
          }
        }
      }

      const decisionItems = decidedSkills.map((s) => {
        const reviewedSection =
          typeof s.section_name === 'string' && s.section_name.trim()
            ? s.section_name.trim()
            : null;
        const base = {
          temp_id: s.temp_id,
          job_id: extractionJobId || null,
          decision: s.decision,
          section_name: reviewedSection,
        };
        if (s.decision === 'use_existing') {
          return {
            ...base,
            selected_skill_id: Number(s.selected_skill_id),
            aliases: Array.isArray(s.aliases) ? s.aliases : [],
          };
        }
        if (s.decision === 'create_new') {
          return {
            ...base,
            skill_name: String(s.skill_name).trim(),
            skill_type: String(s.skill_type).trim().toLowerCase(),
            skill_category: String(s.skill_category).trim(),
            description: String(s.description).trim(),
            aliases: Array.isArray(s.aliases) ? s.aliases : [],
          };
        }
        return base;
      });

      inFlightSaveRef.current = true;
      setIsSavingSkills(true);
      try {
        const res = await saveJobDescriptionSkills(targetDocId, decisionItems, extractionJobId);
        const allDecided = decidedSkills.length === extractedSkills.length;
        setIsSkillsSaved(allDecided);
        setSaveSummary(res);

        const warningSuffix =
          Array.isArray(res.warnings) && res.warnings.length > 0
            ? ` Warnings: ${res.warnings.join(' | ')}`
            : '';

        setSaveSkillsSuccess(
          `Saved JD decisions! (${res.evidence_inserted ?? 0} evidence inserted, ${res.reused_skills_count ?? 0} existing skills reused, ${res.new_skills_created ?? 0} new canonical skills created, ${res.duplicates_skipped ?? 0} duplicates skipped, ${res.excluded_count ?? 0} excluded).${warningSuffix}`
        );

        if (onSuccess) onSuccess();
      } catch (err) {
        setSaveSkillsError(err.message || 'Failed to save job description skills and evidence. Please retry.');
      } finally {
        inFlightSaveRef.current = false;
        setIsSavingSkills(false);
      }
      return;
    }

    if (extractedSkills.length === 0) {
      setSaveSkillsError('No skills available to save.');
      return;
    }

    // Client-side pre-validation (Qualification File mode)
    let hasValidationError = false;
    for (let i = 0; i < extractedSkills.length; i++) {
      const s = extractedSkills[i];
      if (!s.skill_name || !s.skill_name.trim()) {
        setSaveSkillsError(`Skill #${i + 1} has an empty skill name. Please provide a name.`);
        hasValidationError = true;
        break;
      }
      if (!s.evidence_quote || !s.evidence_quote.trim()) {
        setSaveSkillsError(`Skill #${i + 1} ('${s.skill_name}') is missing supporting evidence.`);
        hasValidationError = true;
        break;
      }
    }

    if (hasValidationError) return;

    inFlightSaveRef.current = true;
    setIsSavingSkills(true);
    try {
      const res = await saveDocumentSkills(docItem.document_id, extractedSkills);
      setIsSkillsSaved(true);
      setSaveSummary(res);
      setSaveSkillsSuccess(
        `Skills and evidence saved successfully! (${res.new_skills_created || 0} new skills created, ${res.reused_skills_count || 0} canonical skills reused, ${res.evidence_inserted || 0} evidence rows saved).`
      );

      // Trigger parent file list refresh
      if (onSuccess) onSuccess();
    } catch (err) {
      setSaveSkillsError(err.message || 'Failed to save skills and evidence. Please retry.');
    } finally {
      inFlightSaveRef.current = false;
      setIsSavingSkills(false);
    }
  };

  // Handle Re-Extract: Return to the Extract Skills (model selection) page
  const handleReExtract = () => {
    setActiveTab('skills');
    setIsSkillsExtracted(false);
    setIsSkillsSaved(false);
    setSaveSkillsSuccess(null);
    setSaveSkillsError(null);
    setExtractionError(null);
    setExtractionErrorCategory(null);
  };

  // Filter skills by search query, skill_type, and (in JD mode) decision status
  const filteredSkills = extractedSkills.filter((skill) => {
    if (skillTypeFilter !== 'all' && skill.skill_type !== skillTypeFilter) {
      return false;
    }
    if (isJdMode && jdDecisionFilter !== 'all') {
      const hasIssues = getJdEvidenceIssues(skill).length > 0;
      if (jdDecisionFilter === 'pending' && skill.decision !== null) return false;
      if (jdDecisionFilter === 'invalid' && !hasIssues) return false;
      if (jdDecisionFilter === 'ambiguous' && skill.canonical_match?.match_status !== 'ambiguous') return false;
      if (jdDecisionFilter === 'decided' && skill.decision === null) return false;
    }
    if (skillSearchQuery.trim()) {
      const q = skillSearchQuery.trim().toLowerCase();
      const inName = skill.skill_name?.toLowerCase().includes(q);
      const inCanonicalName = skill.canonical_match?.matched_skill_name?.toLowerCase().includes(q);
      const inCategory = skill.skill_category?.toLowerCase().includes(q);
      const inDesc = skill.description?.toLowerCase().includes(q);
      const inPhrase = skill.raw_phrase?.toLowerCase().includes(q);
      const inEvidence = skill.evidence_quote?.toLowerCase().includes(q);
      const inAliases = (skill.aliases || []).some((a) => a.toLowerCase().includes(q));
      return inName || inCanonicalName || inCategory || inDesc || inPhrase || inEvidence || inAliases;
    }
    return true;
  });

  // Calculate counts for filters
  const skillCountsByType = {
    all: extractedSkills.length,
    tool: extractedSkills.filter((s) => s.skill_type === 'tool').length,
    technique: extractedSkills.filter((s) => s.skill_type === 'technique').length,
    concept: extractedSkills.filter((s) => s.skill_type === 'concept').length,
    domain_knowledge: extractedSkills.filter((s) => s.skill_type === 'domain_knowledge').length,
  };

  const jdStats = {
    pending: extractedSkills.filter((s) => s.decision === null).length,
    useExisting: extractedSkills.filter((s) => s.decision === 'use_existing').length,
    createNew: extractedSkills.filter((s) => s.decision === 'create_new').length,
    excluded: extractedSkills.filter((s) => s.decision === 'exclude').length,
    decided: extractedSkills.filter((s) => s.decision !== null).length,
    invalid: extractedSkills.filter((s) => getJdEvidenceIssues(s).length > 0).length,
    unexcludedInvalid: extractedSkills.filter(
      (s) => getJdEvidenceIssues(s).length > 0 && s.decision !== 'exclude'
    ).length,
    cleanExactPending: extractedSkills.filter(
      (s) =>
        s.decision === null &&
        getJdEvidenceIssues(s).length === 0 &&
        s.canonical_match?.match_status === 'exact' &&
        !s.canonical_match?.alias_conflict &&
        Boolean(s.canonical_match?.matched_skill_id)
    ).length,
  };

  if (!isOpen || !docItem || typeof window === 'undefined' || !window.document?.body) {
    return null;
  }

  // Filter pages for Complete Extracted Text tab
  const filteredPages = pages.filter((page) => {
    if (
      selectedPageFilter !== 'all' &&
      page.page_number !== Number(selectedPageFilter)
    ) {
      return false;
    }
    if (textSearchQuery.trim()) {
      return (
        page.text
          ?.toLowerCase()
          .includes(textSearchQuery.trim().toLowerCase()) ||
        String(page.page_number).includes(textSearchQuery.trim())
      );
    }
    return true;
  });

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-2 sm:p-5 bg-black/85 backdrop-blur-md animate-in fade-in duration-200">
      <div className="relative w-full max-w-5xl max-h-[94vh] flex flex-col rounded-3xl border border-[#850E35]/60 shadow-2xl text-left overflow-hidden bg-[#18030C]">
        {/* =========================================================
            1. MODAL TOP HEADER
        ========================================================== */}
        <div className="flex items-center justify-between p-4 sm:p-5 border-b border-[#850E35]/40 shrink-0 bg-[#200410]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#850E35] to-[#C73659] text-white shadow-md">
              <Sparkles size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 id="extract-skills-modal-title" className="text-base sm:text-lg font-bold text-white tracking-wide truncate">
                  {isJdMode ? 'JD Extraction & Canonical Review' : 'Extraction & Skill Review'}
                </h3>
                {isJdMode && (
                  <span className="px-2 py-0.5 rounded-md bg-[#36081B] border border-[#F5C563]/40 text-[#F5C563] text-[10px] font-bold uppercase tracking-wider">
                    Job Description
                  </span>
                )}
              </div>
              <p className="text-xs text-[#FFBAC7]/70 truncate font-mono mt-0.5">
                {docDisplayTitle}
                {isJdMode && docItem.original_filename ? ` • ${docItem.original_filename}` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 ml-3">
            {/* Desktop Notification Toggle Control */}
            {isNotificationSupported() ? (
              <button
                type="button"
                onClick={handleToggleNotification}
                className={`group relative inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs font-semibold tracking-wide transition-all duration-200 cursor-pointer shadow-sm active:scale-95 ${
                  isNotificationActive
                    ? 'bg-emerald-950/70 hover:bg-emerald-900/80 border-emerald-500/50 hover:border-emerald-400 text-emerald-300'
                    : notificationPermission === 'denied'
                    ? 'bg-rose-950/50 hover:bg-rose-900/60 border-rose-500/40 hover:border-rose-500/70 text-rose-300'
                    : notificationPermission === 'granted'
                    ? 'bg-[#200410] hover:bg-[#2F0619] border-[#850E35]/60 hover:border-[#850E35] text-[#FFBAC7]/70 hover:text-white'
                    : 'bg-[#2D0717] hover:bg-[#3D0A1E] border-[#F5C563]/40 hover:border-[#F5C563] text-[#F5C563]'
                }`}
                title={
                  isNotificationActive
                    ? 'Windows desktop notifications: ON. Click to turn OFF.'
                    : notificationPermission === 'denied'
                    ? 'Notifications are blocked in your browser. Click for instructions to allow them.'
                    : notificationPermission === 'granted'
                    ? 'Windows desktop notifications: OFF. Click to turn ON.'
                    : 'Click to enable Windows desktop notifications when skill extraction finishes'
                }
              >
                {isNotificationActive ? (
                  <BellRing size={13} className="text-emerald-400 shrink-0" />
                ) : notificationPermission === 'denied' ? (
                  <BellOff size={13} className="text-rose-400 shrink-0" />
                ) : (
                  <Bell
                    size={13}
                    className={
                      notificationPermission === 'granted'
                        ? 'text-[#FFBAC7]/60 shrink-0'
                        : 'text-[#F5C563] shrink-0'
                    }
                  />
                )}

                <span className="hidden sm:inline">
                  {isNotificationActive
                    ? 'Notifications ON'
                    : notificationPermission === 'denied'
                    ? 'Notifications Blocked'
                    : notificationPermission === 'granted'
                    ? 'Notifications OFF'
                    : 'Enable Notifications'}
                </span>
                <span className="sm:hidden">
                  {isNotificationActive ? 'ON' : notificationPermission === 'denied' ? 'Blocked' : 'Notify'}
                </span>

                {/* Animated toggle pill switch */}
                {notificationPermission !== 'denied' && (
                  <span
                    className={`inline-flex items-center h-4 w-7 rounded-full p-0.5 transition-colors ${
                      isNotificationActive ? 'bg-emerald-500/40' : 'bg-white/10'
                    }`}
                  >
                    <span
                      className={`h-3 w-3 rounded-full transition-transform transform shadow-sm ${
                        isNotificationActive
                          ? 'translate-x-3 bg-emerald-400'
                          : 'translate-x-0 bg-[#FFBAC7]/60'
                      }`}
                    />
                  </span>
                )}
              </button>
            ) : null}

            <button
              type="button"
              onClick={onClose}
              className="rounded-xl p-2 text-[#FFBAC7]/60 hover:text-white hover:bg-[#36081B] transition-colors cursor-pointer"
              title="Close Review"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Notification feedback / instructions banner */}
        {notificationFeedback && (
          <div
            className={`px-5 py-2.5 flex items-center justify-between gap-3 text-xs border-b transition-colors shrink-0 ${
              notificationPermission === 'denied'
                ? 'bg-rose-950/90 border-rose-500/40 text-rose-200'
                : isNotificationActive
                ? 'bg-emerald-950/70 border-emerald-500/30 text-emerald-200'
                : 'bg-[#250514] border-[#850E35]/40 text-[#FFBAC7]'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {notificationPermission === 'denied' ? (
                <ShieldAlert size={15} className="text-rose-400 shrink-0" />
              ) : isNotificationActive ? (
                <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />
              ) : (
                <Info size={15} className="text-[#F5C563] shrink-0" />
              )}
              <span className="leading-snug">{notificationFeedback}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotificationFeedback(null)}
              className="text-[#FFBAC7]/60 hover:text-white p-1 rounded-md transition-colors shrink-0 cursor-pointer"
              title="Dismiss"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* =========================================================
            2. THREE-TAB SWITCHER BAR
        ========================================================== */}
        <div className="flex items-center justify-between px-5 pt-3 border-b border-[#850E35]/30 bg-[#16020A] shrink-0 overflow-x-auto">
          <div className="flex items-center gap-2">

          {/* Tab 1: Complete Extracted Text (Part 3) */}
            <button
              type="button"
              onClick={() => setActiveTab('text')}
              className={`flex items-center gap-2 px-4 py-2.5 border-b-2 text-xs sm:text-sm font-bold tracking-wide transition-colors cursor-pointer ${
                activeTab === 'text'
                  ? 'border-[#C73659] text-white bg-[#220412]/50 rounded-t-lg'
                  : 'border-transparent text-[#FFBAC7]/60 hover:text-[#FFBAC7] hover:bg-[#200410]/30 rounded-t-lg'
              }`}
            >
              <FileText size={15} />
              <span>Complete Extracted Text</span>
              <span className="px-2 py-0.5 rounded-full bg-[#36081B] text-[11px] font-mono text-[#FFA8B8]">
                {totalPages} pgs
              </span>
            </button>
          </div>
            {/* Tab 2: Occupation / Role (Qualification File Mode Only) */}
            {!isJdMode && (
              <button
                type="button"
                onClick={() => setActiveTab('occupations')}
                className={`flex items-center gap-2 px-4 py-2.5 border-b-2 text-xs sm:text-sm font-bold tracking-wide transition-colors cursor-pointer ${
                  activeTab === 'occupations'
                    ? 'border-[#C73659] text-white bg-[#220412]/50 rounded-t-lg'
                    : 'border-transparent text-[#FFBAC7]/60 hover:text-[#FFBAC7] hover:bg-[#200410]/30 rounded-t-lg'
                }`}
              >
                <Briefcase size={15} />
                <span>Occupation / Role</span>
                <span className="px-2 py-0.5 rounded-full bg-[#36081B] text-[11px] font-mono text-[#FFA8B8]">
                  {occupations.length}
                </span>
              </button>
            )}

          {/* Tab 3: Extracted Skills (Part 4) */}
            <button
              type="button"
              onClick={() => setActiveTab('skills')}
              className={`flex items-center gap-2 px-4 py-2.5 border-b-2 text-xs sm:text-sm font-bold tracking-wide transition-colors cursor-pointer ${
                activeTab === 'skills'
                  ? 'border-[#F5C563] text-white bg-[#220412]/50 rounded-t-lg'
                  : 'border-transparent text-[#FFBAC7]/60 hover:text-[#FFBAC7] hover:bg-[#200410]/30 rounded-t-lg'
              }`}
            >
              <Sparkles
                size={15}
                className={isExtractingSkills ? 'text-[#F5C563]' : ''}
              />
              <span>Skill Extraction</span>
              <span className="px-2 py-0.5 rounded-full bg-[#36081B] text-[11px] font-mono text-[#F5C563]">
                {isExtractingSkills ? '...' : extractedSkills.length}
              </span>
            </button>

          {/* Submission / Extraction Status Pill */}
          <div className="hidden sm:flex items-center gap-2 pb-2">
            {isSkillsExtracted ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 text-xs font-semibold">
                <CheckCircle2 size={13} className="text-emerald-400" />
                {isJdMode
                  ? `${jdStats.decided}/${extractedSkills.length} Decided`
                  : `${extractedSkills.length} Skills Extracted`}
              </span>
            ) : isJdMode ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-950/60 border border-amber-500/40 text-amber-200 text-xs font-medium">
                {isExtractingSkills ? 'Extracting JD Skills...' : 'Ready for JD Skill Extraction'}
              </span>
            ) : isSubmitted ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-950/60 border border-amber-500/40 text-amber-200 text-xs font-medium">
                Occupations Saved
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#200410] border border-[#850E35]/50 text-[#FFBAC7]/60 text-xs">
                Pending Occupation Submit
              </span>
            )}
          </div>
        </div>

        {/* =========================================================
            3. MAIN CONTENT BODY (TABS)
        ========================================================== */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {/* Loading Initial State (Part 3) */}
          {isLoading && (
            <div className="flex flex-col items-center justify-center p-14 space-y-4 text-center">
              <Loader2 size={36} className="text-[#C73659] animate-spin" />
              <div className="space-y-1">
                <p className="text-sm font-bold text-white">
                  {isJdMode
                    ? 'Loading job description text & extraction status...'
                    : 'Extracting PDF text & identifying occupations...'}
                </p>
                <p className="text-xs text-[#FFBAC7]/60">
                  {isJdMode
                    ? 'Fetching cleaned PyMuPDF page text without invoking any LLM.'
                    : 'Parsing pages with PyMuPDF and executing deterministic section matching without LLM.'}
                </p>
              </div>
            </div>
          )}

          {/* Initial Fetch Error State */}
          {!isLoading && fetchError && (
            <div className="rounded-2xl border border-rose-500/50 bg-rose-950/80 p-6 space-y-3">
              <div className="flex items-center gap-2.5 text-rose-200 font-bold text-sm">
                <AlertCircle size={18} className="text-rose-400 shrink-0" />
                <span>Text Extraction Failed</span>
              </div>
              <p className="text-xs text-rose-200/90 leading-relaxed font-mono">
                {fetchError}
              </p>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="px-4 py-2 rounded-xl bg-rose-900/60 hover:bg-rose-900 border border-rose-500/50 text-xs font-bold text-white transition-colors cursor-pointer"
                >
                  Reload Document
                </button>
              </div>
            </div>
          )}

          {!isLoading && !fetchError && (
            <>
              {/* Global Error/Success Alerts */}
              {submitError && (
                <div className="flex items-center gap-2.5 p-3.5 rounded-xl border border-rose-500/50 bg-rose-950/80 text-rose-200 text-xs font-medium animate-in fade-in duration-200">
                  <AlertCircle size={16} className="text-rose-400 shrink-0" />
                  <span>{submitError}</span>
                </div>
              )}

              {submitSuccess && (
                <div className="flex items-center gap-2.5 p-3.5 rounded-xl border border-emerald-500/50 bg-emerald-950/80 text-emerald-200 text-xs font-medium animate-in fade-in duration-200">
                  <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
                  <span>{submitSuccess}</span>
                </div>
              )}

              {/* =====================================================
                  TAB 1: EXTRACTED SKILLS (PART 4 & PART 5)
              ====================================================== */}
              {activeTab === 'skills' && (
                <div className="space-y-4">
                  {/* Save Skills Success Alert (Part 5) */}
                  {saveSkillsSuccess && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex items-center gap-2.5 p-3.5 rounded-xl border border-emerald-500/50 bg-emerald-950/80 text-emerald-200 text-xs font-medium animate-in fade-in duration-200"
                    >
                      <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
                      <span>{saveSkillsSuccess}</span>
                    </div>
                  )}

                  {/* Save Skills Error Alert (Part 5) */}
                  {saveSkillsError && (
                    <div
                      ref={saveAlertRef}
                      role="alert"
                      aria-live="polite"
                      className="flex items-center gap-2.5 p-3.5 rounded-xl border border-rose-500/50 bg-rose-950/80 text-rose-200 text-xs font-medium animate-in fade-in duration-200"
                    >
                      <AlertCircle size={16} className="text-rose-400 shrink-0" />
                      <span>{saveSkillsError}</span>
                    </div>
                  )}

                  {/* State 1: In-Flight Skill Extraction Progress */}
                  {isExtractingSkills && (
                    <div className="p-8 rounded-3xl bg-[#200410] border border-[#F5C563]/40 space-y-6 text-center shadow-xl">
                      <div className="flex h-14 w-14 mx-auto items-center justify-center rounded-2xl bg-gradient-to-br from-[#F5C563] to-[#D99B26] text-[#2B0712] shadow-lg ">
                        <RotateCw
                          size={30}
                          className={isExtractingSkills ? 'animate-spin text-[#200410]' : ''}
                        />
                      </div>

                      <div className="space-y-2 max-w-lg mx-auto">
                        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#36081B] border border-[#F5C563]/40 text-[#F5C563] text-xs font-semibold mx-auto">
                          <Brain size={13} />
                          <span>Active Model: <strong>{activeJobModelDisplayName || availableModels.find((m) => m.model_key === selectedModel)?.display_name || 'AI Model'}</strong></span>
                        </div>
                        <h4 className="text-base font-bold text-white tracking-wide">
                          Extracting Technical Skills
                        </h4>
                        <p className="text-xs text-[#FFBAC7]/70 leading-relaxed font-mono">
                          {extractionProgress.current_step ||
                            'Analyzing PDF page windows and verifying source evidence...'}
                        </p>
                      </div>

                      {/* Progress Bar */}
                      <div className="max-w-md mx-auto space-y-2">
                        <div className="h-2.5 w-full bg-[#120208] rounded-full overflow-hidden border border-[#850E35]/40 p-0.5">
                          <div
                            className="h-full bg-gradient-to-r from-[#F5C563] to-[#E8B145] rounded-full transition-all duration-300 shadow-sm"
                            style={{
                              width: `${
                                extractionProgress.total_windows > 0
                                  ? Math.min(
                                      100,
                                      Math.round(
                                        (extractionProgress.windows_done /
                                          extractionProgress.total_windows) *
                                          100
                                      )
                                    )
                                  : 10
                              }%`,
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] font-mono text-[#FFBAC7]/60">
                          <span>
                            Window {extractionProgress.windows_done} of{' '}
                            {extractionProgress.total_windows || '?'}
                          </span>
                          <span>
                            {extractionProgress.total_windows > 0
                              ? `${Math.round(
                                  (extractionProgress.windows_done /
                                    extractionProgress.total_windows) *
                                    100
                                )}%`
                              : 'Starting...'}
                          </span>
                        </div>
                      </div>
                      <p className="text-[11px] text-[#FFBAC7]/50 italic">
                        Model locked for this extraction job. Preserving exact quotations, character matching, and confidence.
                      </p>
                    </div>
                  )}

                  {/* State 2: Extraction Failure with Retry Button */}
                  {!isExtractingSkills && extractionError && (
                    <div className="rounded-2xl border border-rose-500/50 bg-rose-950/80 p-6 space-y-4 text-left shadow-xl shadow-rose-950/20">
                      <div className="flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 text-rose-200 font-bold text-sm">
                          <AlertCircle size={18} className="text-rose-400 shrink-0" />
                          <span>Skill Extraction Failed</span>
                        </div>
                        {extractionErrorCategory && (
                          <span className="px-2.5 py-0.5 rounded-full bg-rose-900/60 border border-rose-500/40 text-[10px] font-semibold text-rose-300 uppercase tracking-wider">
                            {extractionErrorCategory.replace(/_/g, ' ')}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-rose-100/90 leading-relaxed bg-black/30 p-3.5 rounded-xl border border-rose-500/20">
                        {extractionError}
                      </p>
                      <div className="pt-1 flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          onClick={handleStartSkillExtraction}
                          className="px-4 py-2 rounded-xl bg-gradient-to-r from-[#F5C563] to-[#D99B26] hover:brightness-105 text-[#2B0712] text-xs font-bold transition-all cursor-pointer shadow-md inline-flex items-center gap-1.5"
                        >
                          <RefreshCw size={13} />
                          <span>Retry Extraction</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setExtractionError(null);
                            setExtractionErrorCategory(null);
                          }}
                          className="px-4 py-2 rounded-xl bg-[#200410] border border-[#850E35]/60 hover:bg-[#36081B] text-xs font-semibold text-white transition-colors cursor-pointer inline-flex items-center gap-1.5"
                        >
                          <Cpu size={13} className="text-[#F5C563]" />
                          <span>Choose Another Model</span>
                        </button>
                        {!isJdMode && (
                          <button
                            type="button"
                            onClick={() => setActiveTab('occupations')}
                            className="px-4 py-2 rounded-xl bg-[#200410] border border-[#850E35]/60 hover:bg-[#36081B] text-xs font-semibold text-[#FFBAC7]/80 transition-colors cursor-pointer"
                          >
                            Review Occupations
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* State 3: Admin-Selectable Multi-Model AI Extraction */}
                  {!isExtractingSkills && !extractionError && !isSkillsExtracted && (
                    <div className="p-6 sm:p-8 rounded-3xl bg-[#200410] border border-[#850E35]/40 space-y-6 text-left shadow-lg">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#850E35]/40 pb-5">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 text-white font-bold text-base">
                            <Cpu size={18} className="text-[#F5C563]" />
                            <h4>Select AI Extraction Model</h4>
                          </div>
                          <p className="text-xs text-[#FFBAC7]/70">
                            Select one of the supported AI models below before starting technical skill extraction.
                          </p>
                        </div>
                      </div>

                      {/* 3 Selectable Radio Cards */}
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                        {availableModels.map((model) => {
                          const isSelected = selectedModel === model.model_key;
                          return (
                            <div
                              key={model.model_key}
                              onClick={() => {
                                if (!isExtractingSkills) {
                                  setSelectedModel(model.model_key);
                                  setExtractionError(null);
                                }
                              }}
                              className={`relative flex flex-col justify-between p-4 sm:p-5 rounded-2xl border transition-all cursor-pointer select-none ${
                                isSelected
                                  ? 'bg-gradient-to-b from-[#3D0A1E] to-[#260513] border-[#F5C563] shadow-lg shadow-[#F5C563]/10 ring-1 ring-[#F5C563]'
                                  : 'bg-[#18030C]/90 hover:bg-[#250514] border-[#850E35]/40 hover:border-[#C73659]/70 text-[#FFBAC7]/70'
                              }`}
                            >
                              <div className="space-y-2.5">
                                <div className="flex items-center justify-between">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {(() => {
                                      if (!model.tag) return null;
                                      const raw = String(model.tag).trim();
                                      const parenMatches = raw.match(/\(([^)]+)\)/g);
                                      const tagList = parenMatches && parenMatches.length > 0
                                        ? parenMatches.map((m) => m.replace(/[()]/g, '').trim())
                                        : [raw.replace(/[()]/g, '').trim()];

                                      return tagList.map((tagText, tIdx) => {
                                        const isPrimaryDefault = /primary|default/i.test(tagText);
                                        const isMostReliable = /reliable/i.test(tagText);
                                        const isFaster = /fast/i.test(tagText);
                                        const isStandard = /standard/i.test(tagText);

                                        let colorClass = 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300';
                                        if (isPrimaryDefault) {
                                          colorClass = 'bg-[#F5C563]/20 border-[#F5C563]/60 text-[#F5C563]';
                                        } else if (isMostReliable) {
                                          colorClass = 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300';
                                        } else if (isFaster) {
                                          colorClass = 'bg-purple-500/20 border-purple-500/50 text-purple-300';
                                        } else if (isStandard) {
                                          colorClass = 'bg-sky-500/20 border-sky-500/50 text-sky-300';
                                        }

                                        return (
                                          <span
                                            key={tIdx}
                                            className={`text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-md border ${colorClass}`}
                                          >
                                            {tagText}
                                          </span>
                                        );
                                      });
                                    })()}
                                  </div>
                                  <div
                                    className={`h-4 w-4 rounded-full border flex items-center justify-center transition-all ${
                                      isSelected
                                        ? 'border-[#F5C563] bg-[#F5C563]'
                                        : 'border-[#FFBAC7]/40 bg-[#120208]'
                                    }`}
                                  >
                                    {isSelected && (
                                      <div className="h-1.5 w-1.5 rounded-full bg-[#200410]" />
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center gap-3 pt-0.5">
                                  <div className="w-8 h-8 rounded-xl bg-[#260514] border border-[#850E35]/50 flex items-center justify-center p-1.5 shrink-0 shadow-inner">
                                    <img
                                      src={getProviderLogo(model)}
                                      alt={getProviderAlt(model)}
                                      className="w-full h-full object-contain"
                                      loading="lazy"
                                    />
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <h5
                                      className={`text-sm font-bold tracking-wide transition-colors truncate ${
                                        isSelected ? 'text-white' : 'text-[#FFBAC7]'
                                      }`}
                                    >
                                      {model.display_name}
                                    </h5>
                                    <p className="text-[11px] font-mono text-[#FFBAC7]/50 mt-0.5 truncate">
                                      {model.model_id}
                                    </p>
                                  </div>
                                </div>

                                <p className="text-xs text-[#FFBAC7]/70 leading-relaxed">
                                  {model.description}
                                </p>
                              </div>

                              <div className="pt-4 mt-3 border-t border-[#850E35]/30 flex items-center justify-between text-[11px]">
                                <span
                                  className={
                                    isSelected
                                      ? 'text-[#F5C563] font-semibold'
                                      : 'text-[#FFBAC7]/40'
                                  }
                                >
                                  {isSelected ? 'Selected Model' : 'Click to Select'}
                                </span>
                                {isSelected && <Check size={14} className="text-[#F5C563]" />}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {/* Informative Selection Status Banner */}
                      {!selectedModel ? (
                        <div className="flex items-center gap-2 p-3 rounded-xl bg-[#2E0818]/70 border border-[#850E35]/50 text-xs text-[#FFA8B8]">
                          <Info size={15} className="text-[#F5C563] shrink-0" />
                          <span>
                            Please select one of the AI models above to unlock skill extraction. No model is preselected by default.
                          </span>
                        </div>
                      ) : (
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 rounded-xl bg-[#2D0717] border border-[#F5C563]/40 text-xs text-[#F5C563]">
                          <div className="flex items-center gap-2">
                            <img
                              src={getProviderLogo(availableModels.find((m) => m.model_key === selectedModel))}
                              alt=""
                              aria-hidden="true"
                              className="w-4 h-4 object-contain shrink-0"
                            />
                            <span>
                              Ready to extract with{' '}
                              <strong>
                                {
                                  availableModels.find(
                                    (m) => m.model_key === selectedModel
                                  )?.display_name
                                }
                              </strong>
                            </span>
                          </div>
                          <span className="font-mono text-[11px] text-[#FFBAC7]/70">
                            llm/
                            {
                              availableModels.find((m) => m.model_key === selectedModel)
                                ?.model_id
                            }
                            /v2
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* State 4: Extraction Succeeded - Editable Review Interface */}
                  {!isExtractingSkills && isSkillsExtracted && (
                    <div className="space-y-4">
                      {/* Filter & Search Bar */}
                      <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3 p-3.5 rounded-2xl bg-[#200410] border border-[#850E35]/40 text-xs">
                        {/* Search Input */}
                        <div className="relative flex-1">
                          <Search
                            size={14}
                            className="absolute left-3 top-2.5 text-[#FFBAC7]/50 pointer-events-none"
                          />
                          <input
                            type="text"
                            value={skillSearchQuery}
                            onChange={(e) => setSkillSearchQuery(e.target.value)}
                            placeholder="Filter skills by name, evidence, category, or alias..."
                            className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-white placeholder:text-[#FFBAC7]/40 text-xs focus:outline-none focus:border-[#C73659]"
                          />
                        </div>

                        {/* Type Filter Pills */}
                        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 lg:pb-0">
                          {[
                            { key: 'all', label: 'All', count: skillCountsByType.all },
                            { key: 'tool', label: 'Tool', count: skillCountsByType.tool },
                            { key: 'technique', label: 'Technique', count: skillCountsByType.technique },
                            { key: 'concept', label: 'Concept', count: skillCountsByType.concept },
                            { key: 'domain_knowledge', label: 'Domain', count: skillCountsByType.domain_knowledge },
                          ].map((t) => (
                            <button
                              key={t.key}
                              type="button"
                              onClick={() => setSkillTypeFilter(t.key)}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                                skillTypeFilter === t.key
                                  ? 'bg-[#C73659] text-white shadow-sm'
                                  : 'bg-[#18030C] text-[#FFBAC7]/60 hover:text-white border border-[#850E35]/40'
                              }`}
                            >
                              {t.label}{' '}
                              <span className="opacity-75 font-mono text-[10px]">
                                ({t.count})
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Review State Summary Header */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-1 text-xs text-[#FFBAC7]/70">
                        <span>
                          Showing <strong className="text-white">{filteredSkills.length}</strong> of{' '}
                          <strong className="text-white">{extractedSkills.length}</strong> extracted skills
                        </span>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full bg-[#36081B] border border-[#F5C563]/50 text-[#F5C563] text-[11px] font-semibold">
                            <Brain size={12} />
                            <span>Extracted via {activeJobModelDisplayName || availableModels.find((m) => m.model_key === selectedModel)?.display_name || 'AI Model'}</span>
                          </span>
                          <span className="text-[11px] font-mono text-[#F5C563] bg-[#2E0818] border border-[#850E35]/50 px-2.5 py-0.5 rounded-full">
                            {isJdMode ? 'JD Canonical Review' : 'Temporary Review State'}
                          </span>
                        </div>
                      </div>

                      {/* JD Mode Decision Summary & Quick Filters */}
                      {isJdMode && extractedSkills.length > 0 && (
                        <div className="rounded-2xl border border-[#850E35]/40 bg-[#1B030E] p-3.5 space-y-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {[
                                { key: 'all', label: 'All Decisions', count: extractedSkills.length },
                                { key: 'pending', label: 'Pending', count: jdStats.pending },
                                { key: 'decided', label: 'Decided', count: jdStats.decided },
                                {
                                  key: 'ambiguous',
                                  label: 'Ambiguous',
                                  count: extractedSkills.filter(
                                    (s) => s.canonical_match?.match_status === 'ambiguous'
                                  ).length,
                                },
                                { key: 'invalid', label: 'Needs Review', count: jdStats.invalid },
                              ].map((f) => (
                                <button
                                  key={f.key}
                                  type="button"
                                  onClick={() => setJdDecisionFilter(f.key)}
                                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                                    jdDecisionFilter === f.key
                                      ? 'bg-[#850E35] text-white border border-[#C73659]/60'
                                      : 'bg-[#140209] text-[#FFBAC7]/70 hover:text-white border border-[#850E35]/40'
                                  }`}
                                >
                                  {f.label} <span className="font-mono opacity-80">({f.count})</span>
                                </button>
                              ))}
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              {jdStats.cleanExactPending > 0 && (
                                <button
                                  type="button"
                                  onClick={handleJdApproveCleanExactMatches}
                                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-emerald-950/80 hover:bg-emerald-900/90 border border-emerald-500/50 text-emerald-200 text-[11px] font-bold transition-colors cursor-pointer"
                                >
                                  <CheckCircle2 size={12} className="text-emerald-400" />
                                  <span>Approve Clean Exact Matches ({jdStats.cleanExactPending})</span>
                                </button>
                              )}
                              {jdStats.unexcludedInvalid > 0 && (
                                <button
                                  type="button"
                                  onClick={handleJdExcludeInvalidItems}
                                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-950/80 hover:bg-rose-900/90 border border-rose-500/50 text-rose-200 text-[11px] font-bold transition-colors cursor-pointer"
                                >
                                  <ShieldAlert size={12} className="text-rose-400" />
                                  <span>Exclude Blocked ({jdStats.unexcludedInvalid})</span>
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#FFBAC7]/75 font-mono pt-1 border-t border-[#850E35]/25">
                            <span>Use Existing: <strong className="text-emerald-300">{jdStats.useExisting}</strong></span>
                            <span>Create New: <strong className="text-[#F5C563]">{jdStats.createNew}</strong></span>
                            <span>Excluded: <strong className="text-rose-300">{jdStats.excluded}</strong></span>
                            <span>Pending: <strong className="text-white">{jdStats.pending}</strong></span>
                          </div>
                        </div>
                      )}

                      {/* Empty Skills State */}
                      {filteredSkills.length === 0 && (
                        <div className="p-10 rounded-2xl bg-[#200410]/70 border border-[#850E35]/30 text-center space-y-2">
                          <p className="text-sm font-semibold text-white">
                            No skills found matching your filter criteria.
                          </p>
                          <p className="text-xs text-[#FFBAC7]/50">
                            Clear your search term or switch to another skill type filter.
                          </p>
                        </div>
                      )}

                      {/* Editable Skills Cards List */}
                      <div className="space-y-4">
                        {filteredSkills.map((skill, index) => {
                          const typeBadgeColor = {
                            tool: 'bg-cyan-950/70 border-cyan-500/50 text-cyan-300',
                            technique: 'bg-emerald-950/70 border-emerald-500/50 text-emerald-300',
                            concept: 'bg-purple-950/70 border-purple-500/50 text-purple-300',
                            domain_knowledge: 'bg-amber-950/70 border-amber-500/50 text-amber-300',
                          }[skill.skill_type] || 'bg-[#36081B] border-[#850E35]/60 text-[#FFA8B8]';

                          if (isJdMode) {
                            const evidenceIssues = getJdEvidenceIssues(skill);
                            const hasEvidenceBlock = evidenceIssues.length > 0;
                            const cm = skill.canonical_match || {
                              match_status: 'new',
                              matched_skill_id: null,
                              matched_skill_name: null,
                              match_candidates: [],
                              matched_via: null,
                              alias_conflict: false,
                              conflicting_aliases: [],
                            };
                            const candidates = Array.isArray(cm.match_candidates) ? cm.match_candidates : [];
                            const isExistingSelected = skill.decision === 'use_existing';
                            const isCreateNewSelected = skill.decision === 'create_new';
                            const isExcluded = skill.decision === 'exclude';

                            const matchBadgeConfig = {
                              exact: {
                                label: 'Exact Canonical Match',
                                cls: 'bg-emerald-950/80 border-emerald-500/50 text-emerald-300',
                              },
                              variant: {
                                label: 'Variant Match',
                                cls: 'bg-cyan-950/80 border-cyan-500/50 text-cyan-300',
                              },
                              alias: {
                                label: 'Canonical Alias Match',
                                cls: 'bg-sky-950/80 border-sky-500/50 text-sky-300',
                              },
                              ambiguous: {
                                label: 'Ambiguous Match — Select Candidate',
                                cls: 'bg-amber-950/80 border-amber-500/60 text-amber-300',
                              },
                              new: {
                                label: 'New Skill',
                                cls: 'bg-purple-950/80 border-purple-500/50 text-purple-200',
                              },
                            }[cm.match_status] || {
                              label: 'New Skill',
                              cls: 'bg-[#36081B] border-[#850E35]/60 text-[#FFA8B8]',
                            };

                            const confidenceDisplay =
                              typeof skill.confidence_score === 'number' && skill.confidence_score > 0
                                ? `${(skill.confidence_score * 100).toFixed(1)}%`
                                : skill.confidence
                                ? String(skill.confidence).toUpperCase()
                                : null;

                            return (
                              <div
                                key={skill.temp_id}
                                className={`rounded-2xl border p-4 sm:p-5 space-y-3.5 shadow-md transition-all text-left ${
                                  isExcluded
                                    ? 'border-rose-500/30 bg-[#140209]/70 opacity-70'
                                    : isExistingSelected
                                    ? 'border-emerald-500/60 bg-[#200410]'
                                    : isCreateNewSelected
                                    ? 'border-[#F5C563]/60 bg-[#200410]'
                                    : 'border-[#850E35]/50 bg-[#200410] hover:border-[#C73659]/70'
                                }`}
                              >
                                {/* JD Card Header */}
                                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pb-3 border-b border-[#850E35]/30">
                                  <div className="flex-1 w-full flex items-center gap-2 min-w-0">
                                    <span className="text-xs font-mono text-[#FFBAC7]/40 w-6 shrink-0">
                                      #{index + 1}
                                    </span>
                                    <input
                                      type="text"
                                      value={skill.skill_name}
                                      readOnly={isExistingSelected}
                                      onChange={(e) =>
                                        handleSkillChange(skill.temp_id, 'skill_name', e.target.value)
                                      }
                                      aria-invalid={
                                        isCreateNewSelected && !String(skill.skill_name || '').trim()
                                          ? 'true'
                                          : 'false'
                                      }
                                      placeholder="Canonical Skill Name"
                                      className={`flex-1 px-3 py-1.5 rounded-xl bg-[#140209] border text-white font-bold text-sm tracking-wide focus:outline-none ${
                                        isExistingSelected
                                          ? 'border-[#850E35]/30 text-white/75 cursor-not-allowed'
                                          : isCreateNewSelected && !String(skill.skill_name || '').trim()
                                          ? 'border-rose-500 focus:border-rose-400'
                                          : 'border-[#850E35]/60 focus:border-[#C73659]'
                                      }`}
                                    />
                                  </div>

                                  <div className="flex items-center gap-2 w-full sm:w-auto justify-end flex-wrap">
                                    <select
                                      value={skill.skill_type}
                                      disabled={isExistingSelected}
                                      onChange={(e) =>
                                        handleSkillChange(skill.temp_id, 'skill_type', e.target.value)
                                      }
                                      aria-invalid={
                                        isCreateNewSelected && !ALLOWED_SKILL_TYPES.has(skill.skill_type)
                                          ? 'true'
                                          : 'false'
                                      }
                                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold border focus:outline-none ${
                                        isExistingSelected ? 'opacity-65 cursor-not-allowed' : 'cursor-pointer'
                                      } ${typeBadgeColor}`}
                                    >
                                      {!ALLOWED_SKILL_TYPES.has(skill.skill_type) && (
                                        <option value="" className="bg-[#18030C] text-rose-300">
                                          Select valid type...
                                        </option>
                                      )}
                                      <option value="tool" className="bg-[#18030C] text-cyan-300">
                                        tool
                                      </option>
                                      <option value="technique" className="bg-[#18030C] text-emerald-300">
                                        technique
                                      </option>
                                      <option value="concept" className="bg-[#18030C] text-purple-300">
                                        concept
                                      </option>
                                      <option value="domain_knowledge" className="bg-[#18030C] text-amber-300">
                                        domain_knowledge
                                      </option>
                                    </select>

                                    <span className="px-2.5 py-1 rounded-xl bg-[#18030C] border border-[#850E35]/50 text-[#FFBAC7] text-[11px] font-mono">
                                      p.{skill.verified_page_number ?? skill.page_number}
                                    </span>

                                    {confidenceDisplay && (
                                      <div
                                        title="Extraction confidence (Read-only)"
                                        className="px-2.5 py-1 rounded-xl bg-[#280516] border border-[#850E35]/60 text-[#F5C563] text-xs font-mono font-bold shrink-0 select-none"
                                      >
                                        {confidenceDisplay}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                {/* Evidence Validation Warnings Box */}
                                {(hasEvidenceBlock || skill.validation_warnings.length > 0) && (
                                  <div className="rounded-xl border border-amber-500/50 bg-amber-950/40 p-3 space-y-1.5 text-xs">
                                    <div className="flex items-center gap-2 font-bold text-amber-200">
                                      <ShieldAlert size={14} className="text-amber-400 shrink-0" />
                                      <span>
                                        {hasEvidenceBlock
                                          ? 'Evidence Validation Blocked — Only Exclude Permitted'
                                          : 'Extraction Validation Warnings'}
                                      </span>
                                    </div>
                                    {evidenceIssues.map((issue, issueIdx) => (
                                      <p key={`issue-${issueIdx}`} className="text-[11px] text-rose-200 pl-5">
                                        • {issue}
                                      </p>
                                    ))}
                                    {skill.validation_warnings.map((warn, wIdx) => (
                                      <p key={`warn-${wIdx}`} className="text-[11px] text-amber-200/90 pl-5">
                                        • {warn}
                                      </p>
                                    ))}
                                  </div>
                                )}

                                {/* Canonical Match & Admin Approval Decision Panel */}
                                <div className="rounded-xl border border-[#850E35]/50 bg-[#16020B] p-3.5 space-y-3">
                                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className={`px-2.5 py-0.5 rounded-md border text-[11px] font-bold ${matchBadgeConfig.cls}`}>
                                        {matchBadgeConfig.label}
                                      </span>
                                      {cm.matched_skill_id && cm.matched_skill_name && (
                                        <span className="text-xs font-mono text-white bg-[#280516] border border-[#850E35]/60 px-2.5 py-0.5 rounded-md">
                                          Canonical #{cm.matched_skill_id} — {cm.matched_skill_name}
                                        </span>
                                      )}
                                      {cm.matched_via && (
                                        <span className="text-[10px] font-mono text-[#FFBAC7]/60">
                                          via {cm.matched_via}
                                        </span>
                                      )}
                                    </div>

                                    <span
                                      className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full border self-start sm:self-auto ${
                                        isExistingSelected
                                          ? 'bg-emerald-950/80 border-emerald-500/50 text-emerald-300'
                                          : isCreateNewSelected
                                          ? 'bg-amber-950/80 border-[#F5C563]/60 text-[#F5C563]'
                                          : isExcluded
                                          ? 'bg-rose-950/80 border-rose-500/50 text-rose-300'
                                          : 'bg-[#200410] border-[#850E35]/50 text-[#FFBAC7]/70'
                                      }`}
                                    >
                                      {isExistingSelected
                                        ? `Approved: Use Existing (#${skill.selected_skill_id || '?'})`
                                        : isCreateNewSelected
                                        ? 'Approved: Create New Canonical Skill'
                                        : isExcluded
                                        ? 'Decision: Excluded'
                                        : 'Pending Admin Decision'}
                                    </span>
                                  </div>

                                  {cm.alias_conflict && (
                                    <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-950/50 border border-amber-500/40 text-[11px] text-amber-200">
                                      <AlertCircle size={13} className="text-amber-400 shrink-0 mt-0.5" />
                                      <span>
                                        Alias conflict detected
                                        {Array.isArray(cm.conflicting_aliases) && cm.conflicting_aliases.length > 0
                                          ? `: extracted alias(es) [${cm.conflicting_aliases.join(', ')}] map to other canonical skills.`
                                          : '.'}{' '}
                                        Verify canonical selection before approving.
                                      </span>
                                    </div>
                                  )}

                                  {cm.match_status === 'ambiguous' && (
                                    <p className="text-[11px] text-amber-200 font-medium">
                                      Multiple canonical skills matched. Select one candidate below or explicitly choose Create New Skill.
                                    </p>
                                  )}

                                  {candidates.length > 0 && (
                                    <div className="space-y-1.5">
                                      <p className="text-[11px] font-semibold text-[#FFBAC7]/80">
                                        Canonical Candidates ({candidates.length}):
                                      </p>
                                      <div className="flex flex-wrap gap-2">
                                        {candidates.map((cand) => {
                                          const isChosen =
                                            isExistingSelected &&
                                            Number(skill.selected_skill_id) === Number(cand.skill_id);
                                          return (
                                            <button
                                              key={`${skill.temp_id}-cand-${cand.skill_id}`}
                                              type="button"
                                              disabled={hasEvidenceBlock}
                                              onClick={() => handleJdSelectCandidate(skill.temp_id, cand.skill_id)}
                                              className={`px-3 py-1.5 rounded-xl border text-left text-[11px] transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                                                isChosen
                                                  ? 'bg-emerald-950/90 border-emerald-400 text-emerald-200 ring-1 ring-emerald-400'
                                                  : 'bg-[#200410] hover:bg-[#2F0619] border-[#850E35]/60 text-[#FFBAC7]'
                                              }`}
                                            >
                                              <span className="font-mono font-bold text-white">
                                                #{cand.skill_id}
                                              </span>{' '}
                                              — <span className="font-semibold">{cand.skill_name}</span>
                                              {(cand.skill_type || cand.skill_category) && (
                                                <span className="text-[#FFBAC7]/60 ml-1">
                                                  ({[cand.skill_type, cand.skill_category].filter(Boolean).join(' · ')})
                                                </span>
                                              )}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  )}

                                  <div className="flex flex-wrap items-center gap-2 pt-1">
                                    <button
                                      type="button"
                                      disabled={hasEvidenceBlock}
                                      onClick={() => handleJdDecisionChange(skill.temp_id, 'use_existing')}
                                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                        isExistingSelected
                                          ? 'bg-emerald-600 border-emerald-400 text-slate-950'
                                          : 'bg-[#200410] hover:bg-emerald-950/60 border-[#850E35]/60 text-emerald-300'
                                      }`}
                                    >
                                      <Check size={13} />
                                      <span>
                                        {cm.matched_skill_id && cm.match_status !== 'ambiguous'
                                          ? `Confirm Existing (#${skill.selected_skill_id || cm.matched_skill_id})`
                                          : 'Use Existing Canonical Skill'}
                                      </span>
                                    </button>

                                    <button
                                      type="button"
                                      disabled={hasEvidenceBlock || cm.match_status === 'exact'}
                                      title={
                                        cm.match_status === 'exact'
                                          ? 'Exact canonical match already exists.'
                                          : 'Approve creation of a new canonical skill.'
                                      }
                                      onClick={() => handleJdDecisionChange(skill.temp_id, 'create_new')}
                                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                        isCreateNewSelected
                                          ? 'bg-[#F5C563] border-[#FCE19C] text-[#2B0712]'
                                          : 'bg-[#200410] hover:bg-[#36081B] border-[#850E35]/60 text-[#F5C563]'
                                      }`}
                                    >
                                      <Plus size={13} />
                                      <span>Create New Skill</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => handleJdDecisionChange(skill.temp_id, 'exclude')}
                                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all cursor-pointer ${
                                        isExcluded
                                          ? 'bg-rose-600 border-rose-400 text-white'
                                          : 'bg-[#200410] hover:bg-rose-950/60 border-[#850E35]/60 text-rose-300'
                                      }`}
                                    >
                                      <Trash2 size={13} />
                                      <span>Exclude</span>
                                    </button>

                                    {skill.decision !== null && (
                                      <button
                                        type="button"
                                        onClick={() => handleJdDecisionChange(skill.temp_id, null)}
                                        className="px-2.5 py-1.5 rounded-xl border border-[#850E35]/40 text-[11px] font-semibold text-[#FFBAC7]/70 hover:text-white hover:bg-[#290516] transition-colors cursor-pointer"
                                      >
                                        Clear Decision
                                      </button>
                                    )}
                                  </div>

                                  {isExistingSelected && (
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-[#850E35]/30 text-[11px]">
                                      <span className="text-emerald-200/85">
                                        Linked to canonical skill <strong>#{skill.selected_skill_id || 'Unselected'}</strong>. Existing canonical name, type, category, and description are preserved without overwriting.
                                      </span>
                                      <div className="flex items-center gap-2 shrink-0">
                                        <label className="text-[#FFBAC7]/70 whitespace-nowrap">
                                          Override Skill ID:
                                        </label>
                                        <input
                                          type="number"
                                          min={1}
                                          value={
                                            skill.custom_skill_id_input !== ''
                                              ? skill.custom_skill_id_input
                                              : skill.selected_skill_id || ''
                                          }
                                          onChange={(e) =>
                                            handleJdCustomSkillIdChange(skill.temp_id, e.target.value)
                                          }
                                          aria-invalid={!skill.selected_skill_id ? 'true' : 'false'}
                                          placeholder="Canonical ID"
                                          className="w-28 px-2.5 py-1 rounded-lg bg-[#140209] border border-[#850E35]/60 text-white font-mono text-xs focus:outline-none focus:border-emerald-400"
                                        />
                                      </div>
                                    </div>
                                  )}
                                </div>

                                {/* Category & Optional Section Name */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  <div>
                                    <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                      Skill Category {isCreateNewSelected && <span className="text-rose-400">*</span>}
                                    </label>
                                    <input
                                      type="text"
                                      value={skill.skill_category || ''}
                                      readOnly={isExistingSelected}
                                      onChange={(e) =>
                                        handleSkillChange(skill.temp_id, 'skill_category', e.target.value)
                                      }
                                      aria-invalid={
                                        isCreateNewSelected && !String(skill.skill_category || '').trim()
                                          ? 'true'
                                          : 'false'
                                      }
                                      placeholder={
                                        isExistingSelected
                                          ? 'Preserved from existing canonical skill'
                                          : 'e.g. Cloud Infrastructure'
                                      }
                                      className={`w-full px-3 py-1.5 rounded-xl bg-[#140209] border text-xs focus:outline-none ${
                                        isExistingSelected
                                          ? 'border-[#850E35]/30 text-[#FFBAC7]/60 cursor-not-allowed'
                                          : isCreateNewSelected && !String(skill.skill_category || '').trim()
                                          ? 'border-rose-500 text-[#FFA8B8]'
                                          : 'border-[#850E35]/40 text-[#FFA8B8] focus:border-[#C73659]'
                                      }`}
                                    />
                                  </div>

                                  <div>
                                    <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                      Section Name (Optional, reviewed)
                                    </label>
                                    <input
                                      type="text"
                                      maxLength={255}
                                      value={skill.section_name || ''}
                                      onChange={(e) =>
                                        handleSkillChange(skill.temp_id, 'section_name', e.target.value)
                                      }
                                      placeholder="e.g. Requirements, Responsibilities (optional)"
                                      className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                    />
                                  </div>
                                </div>

                                {/* Description */}
                                <div>
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Description {isCreateNewSelected && <span className="text-rose-400">*</span>}
                                  </label>
                                  <textarea
                                    rows={2}
                                    value={skill.description || ''}
                                    readOnly={isExistingSelected}
                                    onChange={(e) =>
                                      handleSkillChange(skill.temp_id, 'description', e.target.value)
                                    }
                                    aria-invalid={
                                      isCreateNewSelected && !String(skill.description || '').trim()
                                        ? 'true'
                                        : 'false'
                                    }
                                    placeholder={
                                      isExistingSelected
                                        ? 'Preserved from existing canonical skill'
                                        : 'Concise canonical skill description...'
                                    }
                                    className={`w-full px-3 py-1.5 rounded-xl bg-[#140209] border text-xs leading-relaxed resize-y focus:outline-none ${
                                      isExistingSelected
                                        ? 'border-[#850E35]/30 text-white/60 cursor-not-allowed'
                                        : isCreateNewSelected && !String(skill.description || '').trim()
                                        ? 'border-rose-500 text-white/90'
                                        : 'border-[#850E35]/40 text-white/90 focus:border-[#C73659]'
                                    }`}
                                  />
                                </div>

                                {/* Aliases */}
                                <div>
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Aliases (comma-separated; non-conflicting aliases only)
                                  </label>
                                  <input
                                    type="text"
                                    value={(skill.aliases || []).join(', ')}
                                    onChange={(e) => {
                                      const parsed = e.target.value
                                        .split(',')
                                        .map((a) => a.trim())
                                        .filter(Boolean);
                                      handleSkillChange(skill.temp_id, 'aliases', parsed);
                                    }}
                                    placeholder="e.g. K8s, Docker Engine"
                                    className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>

                                {/* Preserved Read-Only Source Evidence */}
                                <div className="space-y-2 pt-1 border-t border-[#850E35]/25">
                                  <div>
                                    <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                      Original Evidence Phrase (Preserved Read-Only)
                                    </label>
                                    <div className="px-3 py-1.5 rounded-xl bg-[#120208] border border-[#850E35]/40 text-xs text-[#FFA8B8] font-mono">
                                      {skill.raw_phrase ? (
                                        skill.raw_phrase
                                      ) : (
                                        <span className="italic text-rose-300">(Empty raw_phrase)</span>
                                      )}
                                    </div>
                                  </div>

                                  <div className="space-y-1">
                                    <div className="flex items-center justify-between text-[11px]">
                                      <label className="font-semibold text-[#FFBAC7]/70">
                                        Supporting Evidence Quote (Preserved Read-Only)
                                      </label>
                                      {skill.quote_validation_status === 'page_mismatch' ||
                                      (skill.verified_page_number &&
                                        skill.verified_page_number !== skill.page_number) ? (
                                        <span className="inline-flex items-center gap-1 text-amber-300 font-mono text-[10px] bg-amber-950/60 border border-amber-500/40 px-2 py-0.5 rounded-md">
                                          <Info size={11} />
                                          Stated: p.{skill.page_number} → Verified: p.{skill.verified_page_number}
                                        </span>
                                      ) : skill.quote_validation_status === 'exact_page_match' ? (
                                        <span className="inline-flex items-center gap-1 text-emerald-300 font-mono text-[10px] bg-emerald-950/60 border border-emerald-500/40 px-2 py-0.5 rounded-md">
                                          <CheckCircle2 size={11} />
                                          Verified on p.{skill.verified_page_number ?? skill.page_number}
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1 text-rose-300 font-mono text-[10px] bg-rose-950/60 border border-rose-500/40 px-2 py-0.5 rounded-md">
                                          <AlertCircle size={11} />
                                          Quote unverified in text
                                        </span>
                                      )}
                                    </div>
                                    <blockquote className="px-3 py-2 rounded-xl bg-[#120208] border border-[#850E35]/45 text-xs text-white/90 font-mono leading-relaxed select-text">
                                      {skill.evidence_quote ? (
                                        skill.evidence_quote
                                      ) : (
                                        <span className="italic text-rose-300">(Empty evidence_quote)</span>
                                      )}
                                    </blockquote>
                                  </div>
                                </div>
                              </div>
                            );
                          }

                          return (
                            <div
                              key={skill.temp_id}
                              className="rounded-2xl border border-[#850E35]/50 bg-[#200410] p-4 sm:p-5 space-y-3.5 shadow-md hover:border-[#C73659]/70 transition-all text-left"
                            >
                              {/* Header Row: Skill Name, Skill Type Selector, Read-Only Confidence, Delete Action */}
                              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pb-3 border-b border-[#850E35]/30">
                                <div className="flex-1 w-full flex items-center gap-2">
                                  <span className="text-xs font-mono text-[#FFBAC7]/40 w-6 shrink-0">
                                    #{index + 1}
                                  </span>
                                  <input
                                    type="text"
                                    value={skill.skill_name}
                                    onChange={(e) =>
                                      handleSkillChange(skill.temp_id, 'skill_name', e.target.value)
                                    }
                                    placeholder="Canonical Skill Name"
                                    className="flex-1 px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/60 text-white font-bold text-sm tracking-wide focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>

                                <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                                  {/* Skill Type Dropdown (Strictly 4 Allowed Types) */}
                                  <div className="relative shrink-0">
                                    <select
                                      value={skill.skill_type}
                                      onChange={(e) =>
                                        handleSkillChange(skill.temp_id, 'skill_type', e.target.value)
                                      }
                                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold border focus:outline-none cursor-pointer ${typeBadgeColor}`}
                                    >
                                      <option value="tool" className="bg-[#18030C] text-cyan-300">
                                        tool
                                      </option>
                                      <option value="technique" className="bg-[#18030C] text-emerald-300">
                                        technique
                                      </option>
                                      <option value="concept" className="bg-[#18030C] text-purple-300">
                                        concept
                                      </option>
                                      <option value="domain_knowledge" className="bg-[#18030C] text-amber-300">
                                        domain_knowledge
                                      </option>
                                    </select>
                                  </div>

                                  {/* Read-Only Confidence Score Badge */}
                                  <div
                                    title="Temporary review confidence score from LLM (Read-only)"
                                    className="px-2.5 py-1 rounded-xl bg-[#280516] border border-[#850E35]/60 text-[#F5C563] text-xs font-mono font-bold shrink-0 select-none cursor-default"
                                  >
                                    {(skill.confidence_score * 100).toFixed(1)}%
                                  </div>

                                  {/* Delete Skill Action (No approve/reject buttons) */}
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveSkill(skill.temp_id)}
                                    title="Remove this skill entirely"
                                    className="p-1.5 rounded-lg text-[#FFBAC7]/40 hover:text-rose-300 hover:bg-rose-950/60 transition-colors cursor-pointer shrink-0"
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                </div>
                              </div>

                              {/* Details Grid: Skill Category, Depth Cue, Raw Phrase */}
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                <div>
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Skill Category
                                  </label>
                                  <input
                                    type="text"
                                    value={skill.skill_category || ''}
                                    onChange={(e) =>
                                      handleSkillChange(skill.temp_id, 'skill_category', e.target.value)
                                    }
                                    placeholder="e.g. Network Security"
                                    className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>

                                <div>
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Depth Cue (Action Verb)
                                  </label>
                                  <input
                                    type="text"
                                    value={skill.depth_cue || ''}
                                    onChange={(e) =>
                                      handleSkillChange(skill.temp_id, 'depth_cue', e.target.value)
                                    }
                                    placeholder="e.g. configure, implement"
                                    className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>

                                <div>
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Raw Phrase in Source
                                  </label>
                                  <input
                                    type="text"
                                    value={skill.raw_phrase || ''}
                                    onChange={(e) =>
                                      handleSkillChange(skill.temp_id, 'raw_phrase', e.target.value)
                                    }
                                    placeholder="e.g. configuring Docker containers"
                                    className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>
                              </div>

                              {/* Description */}
                              <div>
                                <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                  Description
                                </label>
                                <textarea
                                  rows={2}
                                  value={skill.description || ''}
                                  onChange={(e) =>
                                    handleSkillChange(skill.temp_id, 'description', e.target.value)
                                  }
                                  placeholder="Brief technical description of what this skill entails..."
                                  className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-white/90 focus:outline-none focus:border-[#C73659] leading-relaxed resize-y"
                                />
                              </div>

                              {/* Aliases */}
                              <div>
                                <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                  Aliases (comma-separated acronyms / technical synonyms)
                                </label>
                                <input
                                  type="text"
                                  value={(skill.aliases || []).join(', ')}
                                  onChange={(e) => {
                                    const parsed = e.target.value
                                      .split(',')
                                      .map((a) => a.trim())
                                      .filter(Boolean);
                                    handleSkillChange(skill.temp_id, 'aliases', parsed);
                                  }}
                                  placeholder="e.g. K8s, Kube, Container Orchestration"
                                  className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                />
                              </div>

                              {/* Supporting Evidence Quote & Verification Status */}
                              <div className="space-y-1.5 pt-1">
                                <div className="flex items-center justify-between text-[11px]">
                                  <label className="font-semibold text-[#FFBAC7]/70">
                                    Supporting Evidence Quote
                                  </label>

                                  {/* Verification Status Pill */}
                                  {skill.quote_validation_status === 'page_mismatch' ||
                                  (skill.verified_page_number &&
                                    skill.verified_page_number !== skill.page_number) ? (
                                    <span className="inline-flex items-center gap-1 text-amber-300 font-mono text-[10px] bg-amber-950/60 border border-amber-500/40 px-2 py-0.5 rounded-md">
                                      <Info size={11} />
                                      Stated: p.{skill.page_number} → Verified: p.{skill.verified_page_number}
                                    </span>
                                  ) : skill.quote_validation_status === 'exact_page_match' ? (
                                    <span className="inline-flex items-center gap-1 text-emerald-300 font-mono text-[10px] bg-emerald-950/60 border border-emerald-500/40 px-2 py-0.5 rounded-md">
                                      <CheckCircle2 size={11} />
                                      Verified on p.{skill.page_number}
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-rose-300 font-mono text-[10px] bg-rose-950/60 border border-rose-500/40 px-2 py-0.5 rounded-md">
                                      <AlertCircle size={11} />
                                      Quote unverified in text
                                    </span>
                                  )}
                                </div>

                                <textarea
                                  rows={2}
                                  value={skill.evidence_quote}
                                  onChange={(e) =>
                                    handleSkillChange(skill.temp_id, 'evidence_quote', e.target.value)
                                  }
                                  placeholder="Exact contiguous quotation from source PDF..."
                                  className="w-full px-3 py-1.5 rounded-xl bg-[#120208] border border-[#850E35]/50 text-xs text-white font-mono leading-relaxed focus:outline-none focus:border-[#C73659] resize-y"
                                />
                              </div>

                              {/* Source Page & Section Name */}
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                                <div>
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Source Page
                                  </label>
                                  <input
                                    type="number"
                                    min={1}
                                    max={totalPages || 999}
                                    value={skill.page_number}
                                    onChange={(e) =>
                                      handleSkillChange(
                                        skill.temp_id,
                                        'page_number',
                                        Number(e.target.value) || 1
                                      )
                                    }
                                    className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-white font-mono focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>

                                <div className="sm:col-span-2">
                                  <label className="block text-[11px] font-semibold text-[#FFBAC7]/70 mb-1">
                                    Section / NOS Name
                                  </label>
                                  <input
                                    type="text"
                                    value={skill.section_name || ''}
                                    onChange={(e) =>
                                      handleSkillChange(skill.temp_id, 'section_name', e.target.value)
                                    }
                                    placeholder="e.g. NOS 1: Network Configuration | Knowledge"
                                    className="w-full px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659]"
                                  />
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* =====================================================
                  TAB 2: COMPLETE EXTRACTED TEXT (PART 3)
              ====================================================== */}
              {activeTab === 'text' && (
                <div className="space-y-4">
                  {/* Controls Bar: Search & Page Filter */}
                  <div className="flex flex-col sm:flex-row items-center justify-between gap-3 p-3 rounded-2xl bg-[#200410] border border-[#850E35]/40 text-xs">
                    <div className="flex items-center gap-3 w-full sm:w-auto">
                      <div className="relative flex-1 sm:w-64">
                        <Search
                          size={14}
                          className="absolute left-3 top-2.5 text-[#FFBAC7]/50 pointer-events-none"
                        />
                        <input
                          type="text"
                          value={textSearchQuery}
                          onChange={(e) => setTextSearchQuery(e.target.value)}
                          placeholder="Search in extracted text..."
                          className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-white placeholder:text-[#FFBAC7]/40 text-xs focus:outline-none focus:border-[#C73659]"
                        />
                      </div>

                      <select
                        value={selectedPageFilter}
                        onChange={(e) => setSelectedPageFilter(e.target.value)}
                        className="px-3 py-1.5 rounded-xl bg-[#140209] border border-[#850E35]/40 text-xs text-[#FFA8B8] focus:outline-none focus:border-[#C73659] cursor-pointer"
                      >
                        <option value="all">All Pages ({totalPages})</option>
                        {pages.map((p) => (
                          <option key={p.page_number} value={p.page_number}>
                            Page {p.page_number} ({p.char_count} chars)
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="text-[11px] font-mono text-[#FFBAC7]/60">
                      Total Characters:{' '}
                      <strong className="text-white">
                        {totalCharacters.toLocaleString()}
                      </strong>
                    </div>
                  </div>

                  {/* Page-by-page display */}
                  <div className="space-y-4 max-h-[55vh] overflow-y-auto pr-1">
                    {filteredPages.length === 0 ? (
                      <div className="p-8 rounded-2xl bg-[#200410]/60 border border-[#850E35]/30 text-center space-y-2">
                        <p className="text-sm font-semibold text-white">
                          No matching text found.
                        </p>
                        <p className="text-xs text-[#FFBAC7]/50">
                          Try searching for a different word or select 'All Pages'.
                        </p>
                      </div>
                    ) : (
                      filteredPages.map((page) => (
                        <div
                          key={page.page_number}
                          className="rounded-2xl border border-[#850E35]/40 bg-[#1F0412] overflow-hidden"
                        >
                          <div className="flex items-center justify-between px-4 py-2 border-b border-[#850E35]/30 bg-[#260516]">
                            <div className="flex items-center gap-2">
                              <span className="flex h-5 w-5 items-center justify-center rounded-md bg-[#850E35] text-[10px] font-bold text-white">
                                {page.page_number}
                              </span>
                              <span className="text-xs font-bold text-white">
                                Page {page.page_number}
                              </span>
                            </div>
                            <span className="text-[11px] font-mono text-[#FFBAC7]/60">
                              {page.char_count} chars
                            </span>
                          </div>

                          <div className="p-4 text-xs font-mono text-white/90 leading-relaxed whitespace-pre-wrap max-h-72 overflow-y-auto select-text">
                            {page.text || (
                              <span className="italic text-[#FFBAC7]/40">
                                (Empty page or no printable text detected)
                              </span>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* =====================================================
                  TAB 3: OCCUPATION / ROLE (PART 3 - QF ONLY)
              ====================================================== */}
              {!isJdMode && activeTab === 'occupations' && (
                <div className="space-y-4">
                  <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3.5 rounded-2xl bg-[#200410] border border-[#850E35]/40 text-xs">
                    <div className="space-y-0.5">
                      <h4 className="font-bold text-white tracking-wide">
                        Extracted Occupations & Classification Codes
                      </h4>
                      <p className="text-[11px] text-[#FFBAC7]/70">
                        {docItem.document_type === 'job_description'
                          ? 'Extracted job title/target roles for this document. Verify or add codes.'
                          : 'Deterministic extraction from Section 1, Field 14 (NCO/ISCO codes).'}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={handleAddOccupation}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#850E35] hover:bg-[#A81545] border border-[#C73659]/60 text-white text-xs font-bold transition-all active:scale-95 cursor-pointer shrink-0"
                    >
                      <Plus size={14} />
                      <span>Add Occupation</span>
                    </button>
                  </div>

                  {/* Occupations Table */}
                  <div className="overflow-x-auto rounded-2xl border border-[#850E35]/40 bg-[#1D0310]">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[#2B0617] border-b border-[#850E35]/40 text-[#FFA8B8] font-bold uppercase tracking-wider text-[10px]">
                        <tr>
                          <th className="py-3 px-3 w-12 text-center">#</th>
                          <th className="py-3 px-4 w-44">
                            Occupation Code <span className="text-rose-400">*</span>
                          </th>
                          <th className="py-3 px-4">Occupation Name / Title</th>
                          <th className="py-3 px-3 w-16 text-center">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#850E35]/25">
                        {occupations.length === 0 ? (
                          <tr>
                            <td
                              colSpan={5}
                              className="py-8 text-center text-xs text-[#FFBAC7]/60"
                            >
                              No occupations found. Click{' '}
                              <strong className="text-white">Add Occupation</strong> to
                              insert one.
                            </td>
                          </tr>
                        ) : (
                          occupations.map((occ, idx) => {
                            const rowErrors = validationErrors[occ.id] || {};
                            return (
                              <tr
                                key={occ.id}
                                className="hover:bg-[#250414] transition-colors"
                              >
                                <td className="py-2.5 px-3 text-center text-[#FFBAC7]/50 font-mono text-[11px]">
                                  {idx + 1}
                                </td>

                                {/* Occupation Code */}
                                <td className="py-2.5 px-4 align-top">
                                  <input
                                    type="text"
                                    value={occ.occupation_code}
                                    onChange={(e) =>
                                      handleOccupationChange(
                                        occ.id,
                                        'occupation_code',
                                        e.target.value
                                      )
                                    }
                                    placeholder="e.g. 2522.0201"
                                    className={`w-full px-2.5 py-1.5 rounded-lg bg-[#140209] border text-xs font-mono font-bold text-white focus:outline-none transition-colors ${
                                      rowErrors.occupation_code
                                        ? 'border-rose-500 bg-rose-950/20'
                                        : 'border-[#850E35]/50 focus:border-[#C73659]'
                                    }`}
                                  />
                                  {rowErrors.occupation_code && (
                                    <p className="text-[10px] text-rose-400 mt-1 font-sans">
                                      {rowErrors.occupation_code}
                                    </p>
                                  )}
                                </td>

                                {/* Occupation Name */}
                                <td className="py-2.5 px-4 align-top">
                                  <input
                                    type="text"
                                    value={occ.occupation_name}
                                    onChange={(e) =>
                                      handleOccupationChange(
                                        occ.id,
                                        'occupation_name',
                                        e.target.value
                                      )
                                    }
                                    placeholder="e.g. Security Analyst (or leave empty if unresolved)"
                                    className={`w-full px-2.5 py-1.5 rounded-lg bg-[#140209] border text-xs text-white focus:outline-none transition-colors ${
                                      rowErrors.occupation_name
                                        ? 'border-rose-500 bg-rose-950/20'
                                        : 'border-[#850E35]/50 focus:border-[#C73659]'
                                    }`}
                                  />
                                  {rowErrors.occupation_name && (
                                    <p className="text-[10px] text-rose-400 mt-1 font-sans">
                                      {rowErrors.occupation_name}
                                    </p>
                                  )}
                                </td>

                                {/* Action */}
                                <td className="py-2.5 px-3 text-center align-middle">
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveOccupation(occ.id)}
                                    title="Remove this occupation row"
                                    className="p-1.5 rounded-lg text-[#FFBAC7]/40 hover:text-rose-300 hover:bg-rose-950/60 transition-colors cursor-pointer"
                                  >
                                    <Trash2 size={15} />
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* =========================================================
            4. MODAL FOOTER BAR WITH CONTEXTUAL ACTIONS
        ========================================================== */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 p-4 sm:p-5 border-t border-[#850E35]/40 bg-[#200410] shrink-0">
          {/* Status info on the left */}
          <div className="flex items-center gap-2 text-xs text-[#FFBAC7]/70">
            {activeTab === 'skills' ? (
              isJdMode ? (
                saveSummary ? (
                  <span className="flex items-center gap-1.5 text-emerald-300 font-semibold">
                    <CheckCircle2 size={14} className="text-emerald-400" />
                    <span>
                      Saved: {saveSummary.evidence_inserted ?? 0} evidence • {saveSummary.reused_skills_count ?? 0} reused • {saveSummary.new_skills_created ?? 0} new • {saveSummary.duplicates_skipped ?? 0} skipped • {saveSummary.excluded_count ?? 0} excluded
                    </span>
                  </span>
                ) : isSkillsExtracted ? (
                  <span className="flex items-center gap-1.5 text-[#F5C563] font-semibold">
                    <BookmarkCheck size={14} className="text-[#F5C563]" />
                    <span>
                      {jdStats.decided} decided ({jdStats.pending} pending review)
                    </span>
                  </span>
                ) : isExtractingSkills ? (
                  <span className="flex items-center gap-1.5 text-[#F5C563] font-semibold">
                    <Loader2 size={14} className="animate-spin text-[#F5C563]" />
                    <span>Extraction in progress...</span>
                  </span>
                ) : (
                  <span>Select an AI model to extract JD skills.</span>
                )
              ) : isSkillsSaved ? (
                <span className="flex items-center gap-1.5 text-emerald-300 font-semibold">
                  <CheckCircle2 size={14} className="text-emerald-400" />
                  <span>
                    Saved: {saveSummary?.new_skills_created ?? 0} new • {saveSummary?.reused_skills_count ?? 0} reused • {saveSummary?.evidence_inserted ?? 0} evidence
                  </span>
                </span>
              ) : isSkillsExtracted ? (
                <span className="flex items-center gap-1.5 text-[#F5C563] font-semibold">
                  <BookmarkCheck size={14} className="text-[#F5C563]" />
                  <span>Reviewing {extractedSkills.length} skills • Ready to save</span>
                </span>
              ) : isExtractingSkills ? (
                <span className="flex items-center gap-1.5 text-[#F5C563] font-semibold">
                  <Loader2 size={14} className="animate-spin text-[#F5C563]" />
                  <span>Extraction in progress...</span>
                </span>
              ) : (
                <span>Submit occupations to unlock skill extraction.</span>
              )
            ) : isJdMode ? (
              <span>Viewing cleaned Job Description PDF text (read-only).</span>
            ) : isSubmitted ? (
              isOccupationsSaved ? (
                <span className="flex items-center gap-1.5 text-emerald-300 font-semibold">
                  <CheckCircle2 size={14} className="text-emerald-400" />
                  <span>Occupations saved • Ready for Skill Extraction</span>
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-amber-300 font-semibold">
                  <AlertCircle size={14} className="text-amber-400" />
                  <span>Unsaved occupation changes • Ready to update</span>
                </span>
              )
            ) : (
              <span>Submit reviewed occupations to unlock Skill Extraction.</span>
            )}
          </div>

          {/* Action buttons on the right */}
          <div className="flex items-center gap-3 w-full sm:w-auto justify-end">
            {activeTab === 'skills' ? (
              <>
                {!isSkillsExtracted && !isExtractingSkills ? (
                  <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                    {extractedSkills.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setIsSkillsExtracted(true)}
                        className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#200410] border border-[#850E35]/60 hover:bg-[#36081B] text-xs font-semibold text-[#FFA8B8] hover:text-white transition-colors cursor-pointer"
                      >
                        <ArrowRight size={14} className="rotate-180" />
                        <span>Return to Current Review ({extractedSkills.length} skills)</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={handleStartSkillExtraction}
                      disabled={(!isJdMode && !isSubmitted) || !selectedModel || isExtractingSkills}
                      title={
                        !isJdMode && !isSubmitted
                          ? 'Submit reviewed occupations first'
                          : !selectedModel
                          ? 'Select an AI model above to enable extraction'
                          : `Start skill extraction with ${availableModels.find((m) => m.model_key === selectedModel)?.display_name}`
                      }
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-xl bg-gradient-to-r from-[#F5C563] via-[#E8B145] to-[#D99B26] hover:brightness-105 border border-[#FCE19C]/60 text-[#2B0712] text-xs font-extrabold tracking-wide shadow-md transition-all active:scale-95 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Play size={15} />
                      <span>
                        {selectedModel
                          ? `Start Extraction with ${
                              availableModels.find(
                                (m) => m.model_key === selectedModel
                              )?.display_name
                            }`
                          : 'Select Model to Extract Skills'}
                      </span>
                    </button>
                  </div>
                ) : (
                  <>
                    {extractionError && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleStartSkillExtraction}
                          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-gradient-to-r from-[#F5C563] to-[#D99B26] hover:brightness-105 text-[#2B0712] text-xs font-bold transition-all cursor-pointer shadow-md"
                        >
                          <RefreshCw size={14} />
                          <span>Retry Extraction</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setExtractionError(null);
                            setExtractionErrorCategory(null);
                          }}
                          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-[#850E35]/60 bg-[#200410] hover:bg-[#36081B] text-[#FFA8B8] hover:text-white text-xs font-bold transition-all shadow-sm cursor-pointer"
                        >
                          <Cpu size={14} className="text-[#F5C563]" />
                          <span>Change Model</span>
                        </button>
                      </div>
                    )}

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleReExtract}
                        disabled={isSavingSkills || isExtractingSkills}
                        title="Return to the Extract Skills page to select a model and re-run extraction"
                        className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl border border-[#850E35]/60 bg-[#200410] hover:bg-[#36081B] text-[#FFA8B8] hover:text-white text-xs font-bold transition-all shadow-sm active:scale-95 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <RotateCcw size={14} />
                        <span>Re-Extract</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleSaveSkills}
                        disabled={
                          isJdMode
                            ? isSavingSkills || !isSkillsExtracted || jdStats.decided === 0
                            : isSavingSkills ||
                              isSkillsSaved ||
                              !isSkillsExtracted ||
                              extractedSkills.length === 0
                        }
                        title={
                          isJdMode
                            ? jdStats.decided === 0
                              ? 'Approve or exclude at least one item before saving.'
                              : `Save ${jdStats.decided} reviewed JD decision(s) to database`
                            : isSkillsSaved
                            ? 'All reviewed skills and evidence have been saved to the database.'
                            : 'Save reviewed skills and evidence to database'
                        }
                        className={`inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-xl text-xs font-extrabold tracking-wide shadow-md transition-all ${
                          !isJdMode && isSkillsSaved
                            ? 'bg-emerald-950/70 border border-emerald-500/50 text-emerald-300 opacity-90 cursor-not-allowed pointer-events-none shadow-none'
                            : isSavingSkills
                            ? 'bg-emerald-600/80 border border-emerald-400/60 text-white opacity-70 cursor-not-allowed'
                            : 'bg-gradient-to-r from-emerald-500 via-teal-500 to-emerald-600 hover:brightness-110 border border-emerald-300/60 text-slate-950 shadow-emerald-950/40 active:scale-95 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
                        }`}
                      >
                        {isSavingSkills ? (
                          <>
                            <Loader2 size={15} className="animate-spin text-white" />
                            <span>Saving Skills...</span>
                          </>
                        ) : !isJdMode && isSkillsSaved ? (
                          <>
                            <CheckCircle2 size={15} className="text-emerald-400" />
                            <span>Saved to Database</span>
                          </>
                        ) : (
                          <>
                            <Check size={15} />
                            <span>
                              {isJdMode ? `Save Approved Decisions (${jdStats.decided})` : 'Save Skills'}
                            </span>
                          </>
                        )}
                      </button>
                    </div>
                  </>
                )}
              </>
            ) : isJdMode ? (
              <button
                type="button"
                onClick={() => setActiveTab('skills')}
                className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-[#F5C563] via-[#E8B145] to-[#D99B26] hover:brightness-105 border border-[#FCE19C]/60 text-[#2B0712] text-xs font-extrabold tracking-wide transition-all shadow-md active:scale-95 cursor-pointer"
              >
                <Sparkles size={15} className="text-[#590922]" />
                <span>Go to Skill Extraction</span>
              </button>
            ) : (
              <>
                {/* Primary Action 1: Submit / Update Occupations */}
                <button
                  type="button"
                  onClick={handleSubmitOccupations}
                  disabled={
                    isSubmitting ||
                    isLoading ||
                    Boolean(fetchError) ||
                    (isSubmitted && isOccupationsSaved)
                  }
                  title={
                    isSubmitted && isOccupationsSaved
                      ? 'Occupations are saved to database. Make changes to update.'
                      : isSubmitted
                      ? 'Update occupations in database'
                      : 'Submit reviewed occupations to database'
                  }
                  className={`flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold tracking-wide shadow-md transition-all ${
                    isSubmitted && isOccupationsSaved
                      ? 'bg-emerald-950/70 border border-emerald-500/50 text-emerald-300 opacity-90 cursor-not-allowed pointer-events-none shadow-none'
                      : isSubmitting
                      ? 'bg-[#850E35]/80 border border-[#C73659]/60 text-white opacity-70 cursor-not-allowed'
                      : 'bg-[#850E35] hover:bg-[#A81545] border border-[#C73659]/60 text-white shadow-md active:scale-95 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
                  }`}
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 size={15} className="animate-spin text-white" />
                      <span>Saving Occupations...</span>
                    </>
                  ) : isSubmitted && isOccupationsSaved ? (
                    <>
                      <CheckCircle2 size={15} className="text-emerald-400" />
                      <span>Occupations Saved</span>
                    </>
                  ) : (
                    <>
                      <Check size={15} />
                      <span>{isSubmitted ? 'Update Occupations' : 'Submit'}</span>
                    </>
                  )}
                </button>

                {/* Primary Action 2: Start Skill Extraction */}
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('skills');
                    if (selectedModel) {
                      handleStartSkillExtraction();
                    }
                  }}
                  disabled={!isSubmitted || isSubmitting || isExtractingSkills}
                  title={
                    !isSubmitted
                      ? 'Please Submit reviewed occupations first to enable this action'
                      : !selectedModel
                      ? 'Proceed to select AI extraction model'
                      : `Start extraction with ${availableModels.find((m) => m.model_key === selectedModel)?.display_name}`
                  }
                  className={`flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-extrabold tracking-wide transition-all shadow-md active:scale-95 ${
                    isSubmitted
                      ? 'bg-gradient-to-r from-[#F5C563] via-[#E8B145] to-[#D99B26] hover:brightness-105 border border-[#FCE19C]/60 text-[#2B0712] cursor-pointer'
                      : 'bg-[#2E0818] border border-[#850E35]/40 text-[#FFBAC7]/40 cursor-not-allowed opacity-60'
                  }`}
                >
                  <Play
                    size={15}
                    className={isSubmitted ? 'text-[#590922]' : 'text-[#FFBAC7]/30'}
                  />
                  <span>
                    {isSubmitted && selectedModel
                      ? `Extract with ${
                          availableModels.find((m) => m.model_key === selectedModel)
                            ?.display_name
                        }`
                      : 'Start Skill Extraction'}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Interactive Step-by-Step Tutorial for Blocked Notifications */}
        <NotificationTutorialModal
          isOpen={isTutorialOpen}
          onClose={() => setIsTutorialOpen(false)}
          onPermissionGranted={() => {
            setNotificationPermission('granted');
            setIsNotificationEnabled(true);
            setNotificationFeedback('Chrome desktop notifications are now active!');
            setTimeout(() => setNotificationFeedback(null), 5000);
          }}
        />
      </div>
    </div>,
    window.document.body
  );
}
