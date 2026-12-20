import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  UploadCloud,
  FileText,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Loader2,
  Download,
  RefreshCw,
  Filter,
  ChevronLeft,
  ChevronRight,
  Sparkles,
  Trash2,
  Search,
  Building2,
  Briefcase,
  Database,
  X,
} from 'lucide-react';
import { useAdminAuth } from '@/context/AdminAuthContext';
import AdminNavbar from './AdminNavbar';
import { CardGlare } from '@/components/CardGlare';
import { Button2 } from '@/components/Button2';
import { FileTypeBadge, getReadableFileSize } from '@/components/FileUpload';
import {
  ALLOWED_INDUSTRY_CATEGORIES,
  uploadIndustryFile,
  listIndustryFiles,
  getIndustryFileDownloadUrl,
  getRegisteredIndustryDocuments,
  uploadJobDescription,
  listJobDescriptions,
  getJobDescriptionDownloadUrl,
  deleteJobDescription,
  ingestQualificationFile,
  ingestJobDescription,
} from '@/lib/adminAuth';
import ExtractSkillsModal from './ExtractSkillsModal';
import { cn } from '@/lib/utils';
import { motion, AnimatePresence } from 'motion/react';

// Format category values into human-readable strings (strictly 2 categories)
const CATEGORY_LABELS = {
  qualification_file: 'Qualification File',
  job_description: 'Job Description',
};

// Theme-aligned badge classes for category visualization
const CATEGORY_STYLES = {
  qualification_file: 'bg-[#3A1024] text-[#FFA8B8] border-[#850E35]/60',
  job_description: 'bg-[#290F38] text-[#E9D5FF] border-[#7E22CE]/40',
};

// Strips redundant repeated .pdf extensions (e.g., file.pdf.pdf -> file.pdf)
const cleanFileName = (filename) => {
  if (!filename) return '';
  return filename.replace(/(?:\.pdf)+$/i, '') + '.pdf';
};

// Formats storage totals consistently in MB or GB (displaying "0 MB" when empty)
const formatStorageUsage = (bytes) => {
  const numericBytes = Number(bytes);
  if (!Number.isFinite(numericBytes) || numericBytes <= 0) {
    return '0 MB';
  }
  const mb = numericBytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${mb.toFixed(2)} MB`;
};

// Shared date formatter for Qualification File and Job Description repositories
const formatUploadDate = (isoDate) => {
  if (!isoDate) return 'Unknown';
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return 'Unknown';
  return (
    parsed.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }) +
    ' ' +
    parsed.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    })
  );
};

const JD_METADATA_MAX_LENGTH = 255;
const inFlightKbKeys = new Set();

function KbStatusBadge({ statusEntry, storedChunkCount, isRegistered = true }) {
  if (!isRegistered) {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#18030C] border border-[#850E35]/30 text-[#FFBAC7]/55 text-[10px] font-semibold">
        Unregistered
      </span>
    );
  }

  if (statusEntry?.state === 'processing') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-950/70 border border-amber-500/40 text-amber-200 text-[10px] font-semibold">
        <Loader2 size={11} className="animate-spin" />
        <span>Processing...</span>
      </span>
    );
  }

  if (statusEntry?.state === 'failed') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-rose-950/70 border border-rose-500/45 text-rose-200 text-[10px] font-semibold"
        title={statusEntry.errorMessage || 'Chunk generation or storage failed.'}
      >
        <AlertCircle size={11} />
        <span>Failed</span>
      </span>
    );
  }

  const effectiveCount =
    typeof statusEntry?.chunkCount === 'number'
      ? statusEntry.chunkCount
      : typeof storedChunkCount === 'number'
        ? storedChunkCount
        : null;

  if (typeof effectiveCount === 'number' && effectiveCount > 0) {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-950/70 border border-emerald-500/45 text-emerald-200 text-[10px] font-semibold whitespace-nowrap">
        <CheckCircle2 size={11} />
        <span>
          Stored in KB · {effectiveCount} {effectiveCount === 1 ? 'chunk' : 'chunks'}
        </span>
      </span>
    );
  }

  if (effectiveCount === 0) {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#18030C] border border-[#850E35]/35 text-[#FFBAC7]/75 text-[10px] font-semibold whitespace-nowrap">
        Not processed
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#18030C] border border-[#850E35]/30 text-[#FFBAC7]/55 text-[10px] font-semibold whitespace-nowrap">
      Status unavailable
    </span>
  );
}

function GenerateChunksButton({ onClick, isProcessing, isFailed, disabled, title }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#3A1024] hover:bg-[#521533] border border-[#C73659]/50 text-[#FFF5E4] text-xs font-bold tracking-wide shadow-sm transition-all active:scale-95 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      title={title}
    >
      {isProcessing ? (
        <Loader2 size={13} className="animate-spin text-[#FFA8B8]" />
      ) : (
        <Database size={13} className="text-[#FFA8B8]" />
      )}
      <span>
        {isProcessing
          ? 'Processing...'
          : isFailed
            ? 'Retry Chunks'
            : 'Generate & Store Chunks'}
      </span>
    </button>
  );
}

// Parses `Company Name--Job Title.pdf` for Job Description filename preview & validation
const parseJobDescriptionFilename = (rawFilename) => {
  try {
    const fileName = String(rawFilename || '').replace(/\\/g, '/').split('/').pop().trim();
    if (!fileName || !fileName.toLowerCase().endsWith('.pdf')) {
      return { valid: false, error: 'Please select a PDF file.' };
    }

    const stem = fileName.replace(/\.pdf$/i, '');
    const delimiterMatches = stem.match(/--/g);
    const delimiterCount = delimiterMatches ? delimiterMatches.length : 0;

    if (delimiterCount === 0) {
      return {
        valid: false,
        error:
          'Unable to identify the employer name and job title. Please rename your PDF using Company Name--Job Title.pdf.',
      };
    }

    if (delimiterCount > 1) {
      return {
        valid: false,
        error: 'Invalid filename: only one "--" separator is allowed.',
      };
    }

    const separatorIdx = stem.indexOf('--');
    const employerName = stem.slice(0, separatorIdx).trim();
    const jobTitle = stem.slice(separatorIdx + 2).trim();

    if (!employerName) {
      return {
        valid: false,
        error: 'Employer name is missing from the filename.',
      };
    }

    if (!jobTitle) {
      return {
        valid: false,
        error: 'Job title is missing from the filename.',
      };
    }

    if (employerName.length > JD_METADATA_MAX_LENGTH || jobTitle.length > JD_METADATA_MAX_LENGTH) {
      return {
        valid: false,
        error: 'Employer name and job title must each be no longer than 255 characters.',
      };
    }

    return {
      valid: true,
      employerName,
      jobTitle,
      originalFilename: fileName,
    };
  } catch {
    return {
      valid: false,
      unexpectedError: true,
      error:
        "We couldn't extract the Job Description metadata from this filename. No file was uploaded. Please rename the PDF and retry.",
    };
  }
};

export default function AdminDashboard() {
  const { admin } = useAdminAuth();

  // Upload Form State
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [selectedCategory, setSelectedCategory] = useState('qualification_file');
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadSuccessDoc, setUploadSuccessDoc] = useState(null);
  const [errorMessage, setErrorMessage] = useState(null);

  const isConfirmingAnyDuplicate = useMemo(
    () => selectedFiles.some((f) => Boolean(f.confirmingDuplicate)),
    [selectedFiles]
  );

  // Active Repository Switcher ('qualification_file' | 'job_description')
  const [activeRepo, setActiveRepo] = useState('qualification_file');

  // Qualification Files List State (Industry_Docs/qualification_file only)
  const [files, setFiles] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalSizeBytes, setTotalSizeBytes] = useState(0);
  const [isLoadingFiles, setIsLoadingFiles] = useState(true);
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  // Job Descriptions Repository State (GET /api/admin/job-descriptions)
  const [jobDescriptions, setJobDescriptions] = useState([]);
  const [jdTotalCount, setJdTotalCount] = useState(0);
  const [jdTotalSizeBytes, setJdTotalSizeBytes] = useState(0);
  const [jdPage, setJdPage] = useState(1);
  const [jdTotalPages, setJdTotalPages] = useState(1);
  const jdPageSize = 10;
  const [jdSearchInput, setJdSearchInput] = useState('');
  const [jdAppliedSearch, setJdAppliedSearch] = useState('');
  const [isLoadingJds, setIsLoadingJds] = useState(true);
  const [downloadingJdId, setDownloadingJdId] = useState(null);
  const [confirmDeleteJdId, setConfirmDeleteJdId] = useState(null);
  const [deletingJdId, setDeletingJdId] = useState(null);

  // Registered Documents State (used for Qualification File extraction mapping)
  const [registeredDocs, setRegisteredDocs] = useState([]);

  // Active Download Action State
  const [downloadingPath, setDownloadingPath] = useState(null);

  // Extract Skills Modal State (Qualification Files only)
  const [docToExtractSkills, setDocToExtractSkills] = useState(null);

  // Extract Skills Modal State (Job Descriptions)
  const [jdToExtractSkills, setJdToExtractSkills] = useState(null);

  // Knowledge Base Ingestion State (QF + JD, Admin-only)
  const [qfKbStatusMap, setQfKbStatusMap] = useState({});
  const [jdKbStatusMap, setJdKbStatusMap] = useState({});
  const [kbNotification, setKbNotification] = useState(null);

  const fileInputRef = useRef(null);
  const progressIntervalRef = useRef(null);

  // ---------------------------------------------------------------------------
  // Load Qualification Files from Industry_Docs/qualification_file/
  // ---------------------------------------------------------------------------
  const fetchFiles = useCallback(async () => {
    setIsLoadingFiles(true);
    try {
      const res = await listIndustryFiles({ category: 'qualification_file' });

      if (res && res.success) {
        const allFiles = Array.isArray(res.files) ? res.files : [];
        setFiles(allFiles);
        setTotalCount(typeof res.total_count === 'number' ? res.total_count : allFiles.length);
        setTotalSizeBytes(res.total_size_bytes || 0);
      }
    } catch (err) {
      console.error('Failed to load stored qualification files:', err);
      setErrorMessage(err.message || 'Failed to fetch stored qualification files from Supabase storage.');
    } finally {
      setIsLoadingFiles(false);
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Load registered qualification documents with linked occupations
  // ---------------------------------------------------------------------------
  const fetchRegisteredDocs = useCallback(async () => {
    try {
      const docs = await getRegisteredIndustryDocuments();
      const qfDocs = Array.isArray(docs)
        ? docs.filter((d) => !d.document_type || d.document_type === 'qualification_file')
        : [];
      setRegisteredDocs(qfDocs);
    } catch (err) {
      console.error('Failed to load registered documents:', err);
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Load Job Descriptions from dedicated /api/admin/job-descriptions endpoint
  // ---------------------------------------------------------------------------
  const fetchJobDescriptions = useCallback(
    async (targetPage = 1, searchTerm = '') => {
      setIsLoadingJds(true);
      try {
        const res = await listJobDescriptions({
          page: targetPage,
          pageSize: jdPageSize,
          search: searchTerm,
        });
        if (res && res.success) {
          setJobDescriptions(Array.isArray(res.job_descriptions) ? res.job_descriptions : []);
          setJdTotalCount(typeof res.total_count === 'number' ? res.total_count : 0);
          if (typeof res.total_size_bytes === 'number') {
            setJdTotalSizeBytes(res.total_size_bytes);
          }
          setJdPage(typeof res.page === 'number' ? res.page : targetPage);
          setJdTotalPages(typeof res.total_pages === 'number' ? Math.max(1, res.total_pages) : 1);
        }
      } catch (err) {
        console.error('Failed to load job descriptions:', err);
        setErrorMessage(err.message || 'Failed to load job descriptions.');
      } finally {
        setIsLoadingJds(false);
      }
    },
    [jdPageSize]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      fetchFiles();
    }, 0);
    return () => clearTimeout(id);
  }, [fetchFiles]);

  useEffect(() => {
    const id = setTimeout(() => {
      fetchRegisteredDocs();
    }, 0);
    return () => clearTimeout(id);
  }, [fetchRegisteredDocs]);

  useEffect(() => {
    const id = setTimeout(() => {
      fetchJobDescriptions(1, '');
    }, 0);
    return () => clearTimeout(id);
  }, [fetchJobDescriptions]);

  // Handle opening review screen when user clicks an extraction desktop notification
  useEffect(() => {
    const handleOpenReview = async (event) => {
      const docId = event.detail?.documentId;
      if (!docId) return;

      let targetDoc = registeredDocs.find((d) => d.document_id === docId);
      if (!targetDoc) {
        try {
          const docs = await getRegisteredIndustryDocuments();
          const qfDocs = Array.isArray(docs)
            ? docs.filter((d) => !d.document_type || d.document_type === 'qualification_file')
            : [];
          setRegisteredDocs(qfDocs);
          targetDoc = qfDocs.find((d) => d.document_id === docId);
        } catch (err) {
          console.warn('Could not refresh documents on notification click:', err);
        }
      }

      if (targetDoc) {
        setDocToExtractSkills(targetDoc);
      }
    };

    window.addEventListener('syllo:open-extraction-review', handleOpenReview);
    return () => {
      window.removeEventListener('syllo:open-extraction-review', handleOpenReview);
    };
  }, [registeredDocs]);

  // Clean up progress timer on unmount
  useEffect(() => {
    return () => {
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    };
  }, []);

  // Auto-dismiss upload/delete success notification after 3.5 seconds
  useEffect(() => {
    if (!uploadSuccessDoc) return;
    const timer = setTimeout(() => {
      setUploadSuccessDoc(null);
    }, 3500);
    return () => clearTimeout(timer);
  }, [uploadSuccessDoc]);

  // Auto-dismiss Knowledge Base ingestion notification
  useEffect(() => {
    if (!kbNotification) return;
    const delayMs = kbNotification.variant === 'error' ? 7500 : 5500;
    const timer = setTimeout(() => {
      setKbNotification(null);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [kbNotification]);

  // Map of registered storage paths -> document record for O(1) row lookup (QF only)
  const registeredDocMap = useMemo(
    () => new Map(registeredDocs.map((d) => [d.storage_path, d])),
    [registeredDocs]
  );

  // ---------------------------------------------------------------------------
  // Category Switch & File Validation Handlers
  // ---------------------------------------------------------------------------
  const handleCategoryChange = (newCategory) => {
    if (isUploading || isConfirmingAnyDuplicate) return;
    setSelectedCategory(newCategory);
    setSelectedFiles([]);
    setErrorMessage(null);
    setUploadProgress(0);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDragIn = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(true);
  };

  const handleDragOut = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);

    const droppedFiles = e.dataTransfer?.files;
    if (droppedFiles && droppedFiles.length > 0) {
      validateAndAddFiles(Array.from(droppedFiles));
    }
  };

  const handleFileSelect = (e) => {
    const pickedFiles = e.target?.files;
    if (pickedFiles && pickedFiles.length > 0) {
      validateAndAddFiles(Array.from(pickedFiles));
    }
  };

  const validateAndAddFiles = (filesList) => {
    setErrorMessage(null);
    setUploadSuccessDoc(null);

    const isJdMode = selectedCategory === 'job_description';
    const maxBytes = 5 * 1024 * 1024; // 5 MB
    const validationErrors = [];
    const validItems = [];
    const seenNames = new Set(selectedFiles.map((f) => f.name.toLowerCase()));

    for (const file of filesList) {
      const fileName = file.name || 'document.pdf';
      const fileLower = fileName.toLowerCase();

      // 1. Validate PDF extension and MIME type
      const isPdfExtension = fileLower.endsWith('.pdf');
      const isPdfMime = file.type === 'application/pdf' || file.type === '';

      if (!isPdfExtension || !isPdfMime) {
        validationErrors.push(
          isJdMode
            ? filesList.length === 1
              ? 'Please select a PDF file.'
              : `"${fileName}": Please select a PDF file.`
            : `"${fileName}": Unsupported format. Only PDF files (.pdf) are allowed.`
        );
        continue;
      }

      // 2. Reject empty files
      if (file.size === 0) {
        validationErrors.push(`"${fileName}": File is empty (0 bytes).`);
        continue;
      }

      // 3. Validate maximum file size (5 MB limit)
      if (file.size > maxBytes) {
        validationErrors.push(`"${fileName}" (${getReadableFileSize(file.size)}): Exceeds strict 5 MB limit.`);
        continue;
      }

      // 4. Prevent duplicate files within the same batch / queue
      if (seenNames.has(fileLower)) {
        validationErrors.push(`"${fileName}": Duplicate file already in upload queue.`);
        continue;
      }

      // 5. For Job Descriptions, extract and validate filename metadata independently
      let jdMeta = null;
      if (isJdMode) {
        jdMeta = parseJobDescriptionFilename(fileName);
        if (!jdMeta.valid && jdMeta.error) {
          validationErrors.push(
            filesList.length === 1 ? jdMeta.error : `"${fileName}": ${jdMeta.error}`
          );
        }
      }

      seenNames.add(fileLower);
      validItems.push({
        id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        name: file.name,
        size: file.size,
        jdMeta,
        status: isJdMode && jdMeta && !jdMeta.valid ? 'invalid_filename' : 'ready',
        error: isJdMode && jdMeta && !jdMeta.valid ? jdMeta.error : null,
        result: null,
        duplicateWarning: null,
        confirmingDuplicate: false,
      });
    }

    if (validationErrors.length > 0) {
      setErrorMessage(validationErrors.join(' • '));
    }

    if (validItems.length > 0) {
      setSelectedFiles((prev) => [...prev, ...validItems]);
      setUploadProgress(0);
    }

    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleClearSelection = () => {
    if (isUploading || isConfirmingAnyDuplicate) return;
    setSelectedFiles([]);
    setUploadProgress(0);
    setIsUploading(false);
    setErrorMessage(null);
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleRemoveFile = (fileId) => {
    if (isUploading || isConfirmingAnyDuplicate) return;
    setSelectedFiles((prev) => {
      const updated = prev.filter((f) => f.id !== fileId);
      if (updated.length === 0) {
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
      return updated;
    });
  };

  // ---------------------------------------------------------------------------
  // Separated Upload Submit Handlers (Qualification File vs Job Description)
  // ---------------------------------------------------------------------------
  const handleJobDescriptionUploadSubmit = async () => {
    if (isUploading) return;

    // Validate & partition queue items without resetting existing successful or duplicate items
    const uploadQueue = [];
    const precheckUpdates = new Map();

    for (const item of selectedFiles) {
      if (item.status === 'success' || item.status === 'duplicate' || item.status === 'uploading') {
        continue;
      }

      const parsed = parseJobDescriptionFilename(item.file?.name || item.name);
      if (!parsed.valid) {
        const parseError =
          parsed.error ||
          "We couldn't extract the Job Description metadata from this filename. No file was uploaded. Please rename the PDF and retry.";
        precheckUpdates.set(item.id, {
          status: 'invalid_filename',
          error: parseError,
          jdMeta: parsed,
        });
        continue;
      }

      if (item.status === 'ready' || item.status === 'error') {
        precheckUpdates.set(item.id, { jdMeta: parsed });
        uploadQueue.push({ ...item, jdMeta: parsed });
      }
    }

    if (precheckUpdates.size > 0) {
      setSelectedFiles((prev) =>
        prev.map((f) => (precheckUpdates.has(f.id) ? { ...f, ...precheckUpdates.get(f.id) } : f))
      );
    }

    if (uploadQueue.length === 0) {
      setErrorMessage('No valid Job Description PDFs ready to upload.');
      return;
    }

    setIsUploading(true);
    setErrorMessage(null);
    setUploadProgress(0);

    // Bounded concurrency pool: maximum 2 concurrent JD uploads
    const concurrency = 2;
    const queue = [...uploadQueue];
    let successCount = 0;
    let duplicateCount = 0;
    let lastUploadedJd = null;
    const errors = [];

    const runWorker = async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;

        setSelectedFiles((prev) =>
          prev.map((f) =>
            f.id === item.id
              ? { ...f, status: 'uploading', error: null, duplicateWarning: null }
              : f
          )
        );

        try {
          const res = await uploadJobDescription(item.file, false);

          if (res?.duplicate_warning) {
            duplicateCount += 1;
            setSelectedFiles((prev) =>
              prev.map((f) =>
                f.id === item.id
                  ? {
                      ...f,
                      status: 'duplicate',
                      error: null,
                      duplicateWarning: {
                        message: res.message,
                        existingDuplicates: Array.isArray(res.existing_duplicates)
                          ? res.existing_duplicates
                          : [],
                      },
                    }
                  : f
              )
            );
            continue;
          }

          if (res?.success && res?.job_description) {
            successCount += 1;
            lastUploadedJd = res.job_description;
            setSelectedFiles((prev) =>
              prev.map((f) =>
                f.id === item.id
                  ? {
                      ...f,
                      status: 'success',
                      result: res.job_description,
                      error: null,
                      duplicateWarning: null,
                    }
                  : f
              )
            );
          } else {
            const fallbackErr = res?.message || 'Job description upload failed.';
            errors.push(`"${item.name}": ${fallbackErr}`);
            setSelectedFiles((prev) =>
              prev.map((f) =>
                f.id === item.id ? { ...f, status: 'error', error: fallbackErr } : f
              )
            );
          }
        } catch (err) {
          const errReason = err.message || 'Job description upload failed.';
          errors.push(`"${item.name}": ${errReason}`);
          setSelectedFiles((prev) =>
            prev.map((f) =>
              f.id === item.id ? { ...f, status: 'error', error: errReason } : f
            )
          );
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, queue.length) },
      () => runWorker()
    );
    await Promise.all(workers);

    setIsUploading(false);

    // Refresh JD repository once after the batch finishes if any uploads succeeded
    if (successCount > 0) {
      await fetchJobDescriptions(1, jdAppliedSearch);

      if (successCount === 1 && lastUploadedJd) {
        setUploadSuccessDoc({
          document_name: `${lastUploadedJd.job_title} (${lastUploadedJd.employer_name})`,
          actionText: 'uploaded successfully!',
        });
      } else {
        setUploadSuccessDoc({
          document_name: `${successCount} job descriptions`,
          actionText: 'uploaded successfully!',
        });
      }

      // Preserve existing clean single-file behavior when 1 file was selected and succeeded cleanly
      if (selectedFiles.length === 1 && errors.length === 0 && duplicateCount === 0) {
        setSelectedFiles([]);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }

    if (errors.length > 0) {
      setErrorMessage(
        selectedFiles.length === 1 && errors.length === 1
          ? errors[0].replace(/^"[^"]+":\s*/, '')
          : `${errors.length} file(s) failed: ${errors.join(' • ')}`
      );
    }
  };

  const handleRetrySingleJd = async (itemId) => {
    const targetItem = selectedFiles.find((f) => f.id === itemId);
    if (
      !targetItem ||
      isUploading ||
      targetItem.confirmingDuplicate ||
      targetItem.status === 'uploading' ||
      targetItem.status === 'success'
    ) {
      return;
    }

    const parsed = parseJobDescriptionFilename(targetItem.file?.name || targetItem.name);
    if (!parsed.valid) {
      const parseError =
        parsed.error ||
        "We couldn't extract the Job Description metadata from this filename. No file was uploaded. Please rename the PDF and retry.";
      setErrorMessage(parseError);
      setSelectedFiles((prev) =>
        prev.map((f) =>
          f.id === itemId
            ? { ...f, status: 'invalid_filename', error: parseError, jdMeta: parsed }
            : f
        )
      );
      return;
    }

    setErrorMessage(null);
    setSelectedFiles((prev) =>
      prev.map((f) =>
        f.id === itemId
          ? { ...f, status: 'uploading', error: null, duplicateWarning: null, jdMeta: parsed }
          : f
      )
    );

    try {
      const res = await uploadJobDescription(targetItem.file, false);

      if (res?.duplicate_warning) {
        setSelectedFiles((prev) =>
          prev.map((f) =>
            f.id === itemId
              ? {
                  ...f,
                  status: 'duplicate',
                  error: null,
                  duplicateWarning: {
                    message: res.message,
                    existingDuplicates: Array.isArray(res.existing_duplicates)
                      ? res.existing_duplicates
                      : [],
                  },
                }
              : f
          )
        );
        return;
      }

      if (res?.success && res?.job_description) {
        const uploadedJd = res.job_description;
        setSelectedFiles((prev) =>
          prev.map((f) =>
            f.id === itemId
              ? { ...f, status: 'success', result: uploadedJd, error: null, duplicateWarning: null }
              : f
          )
        );
        setUploadSuccessDoc({
          document_name: `${uploadedJd.job_title} (${uploadedJd.employer_name})`,
          actionText: 'uploaded successfully!',
        });
        await fetchJobDescriptions(1, jdAppliedSearch);

        if (selectedFiles.length === 1) {
          setSelectedFiles([]);
          if (fileInputRef.current) fileInputRef.current.value = '';
        }
      }
    } catch (err) {
      const errReason = err.message || 'Job description upload failed.';
      setErrorMessage(errReason);
      setSelectedFiles((prev) =>
        prev.map((f) => (f.id === itemId ? { ...f, status: 'error', error: errReason } : f))
      );
    }
  };

  const handleConfirmDuplicateJdUpload = async (itemId) => {
    const targetItem = selectedFiles.find((f) => f.id === itemId);
    if (!targetItem || !targetItem.duplicateWarning || targetItem.confirmingDuplicate) return;

    setErrorMessage(null);
    setSelectedFiles((prev) =>
      prev.map((f) =>
        f.id === itemId
          ? { ...f, confirmingDuplicate: true, status: 'uploading', error: null }
          : f
      )
    );

    try {
      const res = await uploadJobDescription(targetItem.file, true);
      if (res?.success && res?.job_description) {
        const uploadedJd = res.job_description;
        setSelectedFiles((prev) =>
          prev.map((f) =>
            f.id === itemId
              ? {
                  ...f,
                  confirmingDuplicate: false,
                  status: 'success',
                  result: uploadedJd,
                  duplicateWarning: null,
                  error: null,
                }
              : f
          )
        );
        setUploadSuccessDoc({
          document_name: `${uploadedJd.job_title} (${uploadedJd.employer_name})`,
          actionText: 'uploaded successfully!',
        });
        await fetchJobDescriptions(1, jdAppliedSearch);

        if (selectedFiles.length === 1) {
          setSelectedFiles([]);
          if (fileInputRef.current) fileInputRef.current.value = '';
        }
      }
    } catch (err) {
      const errReason = err.message || 'Confirmed job description upload failed.';
      setErrorMessage(errReason);
      setSelectedFiles((prev) =>
        prev.map((f) =>
          f.id === itemId
            ? {
                ...f,
                confirmingDuplicate: false,
                status: 'error',
                duplicateWarning: null,
                error: errReason,
              }
            : f
        )
      );
    }
  };

  const handleCancelDuplicateJdUpload = (itemId) => {
    const targetItem = selectedFiles.find((f) => f.id === itemId);
    if (!targetItem || targetItem.confirmingDuplicate) return;
    setSelectedFiles((prev) =>
      prev.map((f) =>
        f.id === itemId ? { ...f, status: 'ready', duplicateWarning: null, error: null } : f
      )
    );
  };

  const handleUploadSubmit = async () => {
    if (selectedCategory === 'job_description') {
      await handleJobDescriptionUploadSubmit();
      return;
    }

    const pendingItems = selectedFiles.filter((item) => item.status !== 'success');
    if (pendingItems.length === 0 || isUploading) return;

    setIsUploading(true);
    setErrorMessage(null);
    setUploadProgress(10);

    let completedCount = 0;
    const totalToUpload = pendingItems.length;
    const errors = [];
    const successes = [];

    // Bounded concurrency pool: at most 2 parallel uploads for Qualification Files
    const concurrency = 2;
    const queue = [...pendingItems];

    const runWorker = async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;

        setSelectedFiles((prev) =>
          prev.map((f) => (f.id === item.id ? { ...f, status: 'uploading', error: null } : f))
        );

        try {
          const res = await uploadIndustryFile(item.file, 'qualification_file');
          successes.push({ item, res });
          setSelectedFiles((prev) =>
            prev.map((f) => (f.id === item.id ? { ...f, status: 'success', result: res, error: null } : f))
          );
        } catch (err) {
          const errReason = err.message || 'Upload failed.';
          errors.push(`"${item.name}": ${errReason}`);
          setSelectedFiles((prev) =>
            prev.map((f) => (f.id === item.id ? { ...f, status: 'error', error: errReason } : f))
          );
        } finally {
          completedCount += 1;
          const pct = Math.round((completedCount / totalToUpload) * 100);
          setUploadProgress(pct);
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, pendingItems.length) }, () => runWorker());
    await Promise.all(workers);

    setIsUploading(false);

    // Refresh Qualification Files repository and registered docs
    if (successes.length > 0) {
      setCurrentPage(1);
    }
    await fetchFiles();
    await fetchRegisteredDocs();

    if (errors.length === 0 && successes.length > 0) {
      if (successes.length === 1) {
        const single = successes[0];
        setUploadSuccessDoc({
          document_id: single.res.document_id,
          document_name: cleanFileName(single.res.document_name || single.item.name),
          actionText: 'uploaded successfully!',
        });
      } else {
        setUploadSuccessDoc({
          document_id: successes[0].res.document_id,
          document_name: `${successes.length} documents`,
          actionText: 'uploaded successfully!',
        });
      }
      setSelectedFiles([]);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } else if (errors.length > 0 && successes.length > 0) {
      setUploadSuccessDoc({
        document_id: successes[0].res.document_id,
        document_name: `${successes.length} of ${totalToUpload} documents`,
        actionText: 'uploaded successfully.',
      });
      setErrorMessage(`${errors.length} file(s) failed: ${errors.join(' • ')}`);
      // Keep only failed files in selectedFiles for retry
      setSelectedFiles((prev) => prev.filter((f) => f.status === 'error'));
    } else if (errors.length > 0 && successes.length === 0) {
      setErrorMessage(errors.join(' • '));
    }
  };

  // ---------------------------------------------------------------------------
  // Secure Signed Download Handler (Qualification Files, 60s TTL)
  // ---------------------------------------------------------------------------
  const handleDownload = async (storagePath, displayName) => {
    setDownloadingPath(storagePath);
    try {
      const signedUrl = await getIndustryFileDownloadUrl(storagePath);
      if (!signedUrl) throw new Error('Signed URL was not returned by server.');

      const link = document.createElement('a');
      link.href = signedUrl;
      link.setAttribute('download', displayName || 'document.pdf');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      console.error('Download error:', err);
      setErrorMessage(err.message || 'Failed to obtain temporary download URL.');
    } finally {
      setDownloadingPath(null);
    }
  };

  // ---------------------------------------------------------------------------
  // Dedicated Job Description Download & Delete Handlers
  // ---------------------------------------------------------------------------
  const handleDownloadJd = async (jd) => {
    setDownloadingJdId(jd.job_description_id);
    setErrorMessage(null);
    try {
      const signedUrl = await getJobDescriptionDownloadUrl(jd.job_description_id);
      if (!signedUrl) throw new Error('Signed URL was not returned by server.');

      const link = document.createElement('a');
      link.href = signedUrl;
      link.setAttribute('download', jd.original_filename || 'job_description.pdf');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      console.error('JD download error:', err);
      setErrorMessage(err.message || 'Failed to obtain job description download URL.');
    } finally {
      setDownloadingJdId(null);
    }
  };

  const handleConfirmDeleteJd = async (jd) => {
    if (!jd?.job_description_id || deletingJdId !== null) return;
    setDeletingJdId(jd.job_description_id);
    setErrorMessage(null);
    try {
      await deleteJobDescription(jd.job_description_id);
      if (jdToExtractSkills?.job_description_id === jd.job_description_id) {
        setJdToExtractSkills(null);
      }
      setConfirmDeleteJdId(null);
      setUploadSuccessDoc({
        document_name: `${jd.job_title} (${jd.employer_name})`,
        actionText: 'deleted successfully!',
      });
      const nextPage = jobDescriptions.length <= 1 && jdPage > 1 ? jdPage - 1 : jdPage;
      await fetchJobDescriptions(nextPage, jdAppliedSearch);
    } catch (err) {
      console.error('JD delete error:', err);
      setErrorMessage(err.message || 'Failed to delete job description.');
    } finally {
      setDeletingJdId(null);
    }
  };

  const handleJdSearchSubmit = (e) => {
    e.preventDefault();
    const nextSearch = jdSearchInput.trim();
    setJdAppliedSearch(nextSearch);
    fetchJobDescriptions(1, nextSearch);
  };

  const handleClearJdSearch = () => {
    setJdSearchInput('');
    setJdAppliedSearch('');
    fetchJobDescriptions(1, '');
  };

  // ---------------------------------------------------------------------------
  // Admin Knowledge Base Chunking & Storage Handlers (QF & JD)
  // ---------------------------------------------------------------------------
  const runKbIngestion = useCallback(
    async ({ key, docId, docName, ingestFn, refreshFn, setStatusMap }) => {
      if (!docId || inFlightKbKeys.has(key)) return;
      inFlightKbKeys.add(key);
      setErrorMessage(null);
      setStatusMap((prev) => ({
        ...prev,
        [docId]: { ...(prev[docId] || {}), state: 'processing', errorMessage: null },
      }));

      try {
        const res = await ingestFn(docId, false);
        const resStatus = res?.status || 'completed';
        const chunksGenerated =
          typeof res?.chunks_generated === 'number' ? res.chunks_generated : 0;
        const chunksInserted =
          typeof res?.chunks_inserted === 'number' ? res.chunks_inserted : 0;
        const embeddingSkipped = Boolean(res?.embedding_skipped);
        const dbReplacementSkipped = Boolean(res?.db_replacement_skipped);

        setStatusMap((prev) => {
          const prevCount = prev[docId]?.chunkCount;
          const nextCount =
            resStatus === 'completed'
              ? chunksInserted
              : resStatus === 'skipped_unchanged'
                ? chunksGenerated > 0
                  ? chunksGenerated
                  : prevCount
                : prevCount;
          return {
            ...prev,
            [docId]: {
              state: 'stored',
              chunkCount: nextCount,
              lastStatus: resStatus,
              errorMessage: null,
            },
          };
        });

        setKbNotification({
          variant: resStatus === 'skipped_unchanged' ? 'unchanged' : 'completed',
          documentName: docName,
          headline:
            resStatus === 'skipped_unchanged'
              ? 'Knowledge-base chunks are already up to date.'
              : 'Chunks successfully generated and stored.',
          status: resStatus,
          chunksGenerated,
          chunksInserted,
          embeddingSkipped,
          dbReplacementSkipped,
        });

        await refreshFn();
      } catch (err) {
        console.error(`Knowledge-base ingestion error (${key}):`, err);
        const safeMsg =
          err?.message || 'Chunk generation or storage failed. Please try again.';
        setStatusMap((prev) => ({
          ...prev,
          [docId]: { ...(prev[docId] || {}), state: 'failed', errorMessage: safeMsg },
        }));
        setKbNotification({
          variant: 'error',
          documentName: docName,
          headline: 'Chunk generation or storage failed.',
          errorMessage: safeMsg,
        });
        if (err?.status === 401 || err?.status === 403) {
          setErrorMessage(safeMsg);
        }
      } finally {
        inFlightKbKeys.delete(key);
      }
    },
    []
  );

  const handleIngestQf = useCallback(
    (registeredDoc, displayName) => {
      if (!registeredDoc?.document_id) return;
      runKbIngestion({
        key: `qf:${registeredDoc.document_id}`,
        docId: registeredDoc.document_id,
        docName: cleanFileName(displayName || registeredDoc.document_name),
        ingestFn: ingestQualificationFile,
        refreshFn: fetchRegisteredDocs,
        setStatusMap: setQfKbStatusMap,
      });
    },
    [fetchRegisteredDocs, runKbIngestion]
  );

  const handleIngestJd = useCallback(
    (jd) => {
      if (!jd?.job_description_id) return;
      runKbIngestion({
        key: `jd:${jd.job_description_id}`,
        docId: jd.job_description_id,
        docName: `${jd.job_title} (${jd.employer_name})`,
        ingestFn: ingestJobDescription,
        refreshFn: () => fetchJobDescriptions(jdPage, jdAppliedSearch),
        setStatusMap: setJdKbStatusMap,
      });
    },
    [fetchJobDescriptions, jdAppliedSearch, jdPage, runKbIngestion]
  );

  const adminName =
    admin?.full_name?.split(' ')[0] ||
    admin?.email?.split('@')[0] ||
    'Administrator';

  const filteredCount = files.length;
  const totalPages = Math.max(1, Math.ceil(filteredCount / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const startIndex = filteredCount === 0 ? 0 : (safeCurrentPage - 1) * pageSize + 1;
  const endIndex = Math.min(filteredCount, safeCurrentPage * pageSize);

  const paginatedFiles = useMemo(() => {
    const start = (safeCurrentPage - 1) * pageSize;
    return files.slice(start, start + pageSize);
  }, [files, safeCurrentPage, pageSize]);

  // Shared renderer for per-file HTTP 409 duplicate confirmation card
  const renderJdDuplicateWarningCard = (item) => {
    if (!item?.duplicateWarning || item.status !== 'duplicate') return null;

    return (
      <div className="mt-3 rounded-2xl border border-amber-500/45 bg-amber-950/35 p-4 text-xs text-amber-100 shadow-lg animate-in fade-in duration-200 space-y-3">
        <div className="flex items-start gap-3">
          <AlertTriangle size={18} className="shrink-0 text-amber-300 mt-0.5" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-bold text-amber-200">
              Duplicate Job Description Detected
            </p>
            <p className="leading-relaxed text-amber-100/90">
              {item.duplicateWarning.message}
            </p>
          </div>
        </div>

        {item.duplicateWarning.existingDuplicates.length > 0 && (
          <div className="rounded-xl border border-amber-500/25 bg-[#18030C]/80 p-3 space-y-2">
            <p className="text-[11px] font-bold uppercase tracking-wider text-amber-300/90">
              Existing Matching Record(s)
            </p>
            <div className="divide-y divide-amber-500/15">
              {item.duplicateWarning.existingDuplicates.map((dup) => (
                <div
                  key={dup.job_description_id}
                  className="py-2 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 text-[11px]"
                >
                  <div className="min-w-0">
                    <span className="font-bold text-white">
                      #{dup.job_description_id} — {dup.job_title}
                    </span>{' '}
                    <span className="text-amber-200/80">
                      ({dup.employer_name})
                    </span>
                    <p className="text-[10px] font-mono text-[#FFBAC7]/70 truncate">
                      {dup.original_filename}
                    </p>
                  </div>
                  <span className="text-[#FFBAC7] font-medium shrink-0">
                    {getReadableFileSize(dup.file_size)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            onClick={() => handleCancelDuplicateJdUpload(item.id)}
            disabled={Boolean(item.confirmingDuplicate)}
            className="px-4 py-2 rounded-xl border border-[#850E35]/50 bg-[#18030C] text-xs font-semibold text-[#FFBAC7] hover:text-white hover:bg-[#2C0615] transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => handleConfirmDuplicateJdUpload(item.id)}
            disabled={Boolean(item.confirmingDuplicate)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-[#2B0712] text-xs font-extrabold shadow-md transition-colors cursor-pointer disabled:opacity-50"
          >
            {item.confirmingDuplicate ? (
              <>
                <Loader2 size={14} className="animate-spin" />
                <span>Uploading Copy...</span>
              </>
            ) : (
              <>
                <UploadCloud size={14} />
                <span>Proceed &amp; Upload Copy</span>
              </>
            )}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#1C040E] via-[#140209] to-[#0E0106] text-[#FFF5E4] pt-24 pb-16 selection:bg-[#C73659]/30 selection:text-white">
      {/* Top Fixed Admin Navigation */}
      <AdminNavbar />

      {/* Top Floating Notification (Auto-fades in 3.5 seconds) */}
      <AnimatePresence>
        {uploadSuccessDoc && (
          <div className="fixed top-24 inset-x-0 flex justify-center z-[100] pointer-events-none px-4">
            <motion.div
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -20, scale: 0.95 }}
              transition={{ duration: 0.35, ease: 'easeOut' }}
              className="flex items-center gap-2.5 px-5 py-2.5 rounded-full bg-emerald-950/95 border border-emerald-500/60 text-emerald-100 shadow-2xl backdrop-blur-md text-xs sm:text-sm font-semibold tracking-wide pointer-events-auto"
            >
              <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
              <span className="truncate max-w-sm sm:max-w-md">
                <strong>{uploadSuccessDoc.document_name}</strong>{' '}
                {uploadSuccessDoc.actionText || 'uploaded successfully!'}
              </span>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Top Floating Knowledge-Base Ingestion Notification */}
      <AnimatePresence>
        {kbNotification && (
          <div
            className={cn(
              'fixed inset-x-0 flex justify-center z-[105] pointer-events-none px-4',
              uploadSuccessDoc ? 'top-38' : 'top-24'
            )}
          >
            <motion.div
              role={kbNotification.variant === 'error' ? 'alert' : 'status'}
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -20, scale: 0.95 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
              className={cn(
                'flex items-start gap-3 px-5 py-3 rounded-2xl border shadow-2xl backdrop-blur-md text-xs pointer-events-auto max-w-xl w-full sm:w-auto',
                kbNotification.variant === 'completed' &&
                  'bg-emerald-950/95 border-emerald-500/60 text-emerald-100',
                kbNotification.variant === 'unchanged' &&
                  'bg-amber-950/95 border-amber-500/60 text-amber-100',
                kbNotification.variant === 'error' &&
                  'bg-rose-950/95 border-rose-500/60 text-rose-100'
              )}
            >
              {kbNotification.variant === 'completed' ? (
                <CheckCircle2 size={17} className="text-emerald-400 shrink-0 mt-0.5" />
              ) : kbNotification.variant === 'unchanged' ? (
                <Database size={17} className="text-amber-300 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle size={17} className="text-rose-400 shrink-0 mt-0.5" />
              )}

              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-bold tracking-wide text-xs sm:text-sm">
                  {kbNotification.headline}
                </p>
                <p className="text-[11px] opacity-90 truncate" title={kbNotification.documentName}>
                  {kbNotification.documentName}
                </p>
                {kbNotification.variant === 'error' ? (
                  <p className="text-[11px] text-rose-200/95">{kbNotification.errorMessage}</p>
                ) : (
                  <p className="text-[11px] font-mono opacity-90 flex flex-wrap gap-x-2.5 gap-y-0.5">
                    <span>status: {kbNotification.status}</span>
                    <span>generated: {kbNotification.chunksGenerated}</span>
                    <span>inserted: {kbNotification.chunksInserted}</span>
                    <span>
                      embedding: {kbNotification.embeddingSkipped ? 'skipped' : 'generated'}
                    </span>
                    <span>
                      db replace: {kbNotification.dbReplacementSkipped ? 'skipped' : 'applied'}
                    </span>
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => setKbNotification(null)}
                className="p-1 rounded-lg hover:bg-white/10 transition-colors cursor-pointer shrink-0"
                aria-label="Dismiss knowledge base notification"
              >
                <X size={14} />
              </button>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <div className="mx-auto max-w-[1450px] px-4 py-6 sm:px-6 lg:px-8 lg:py-9 space-y-8">
        {/* =========================================================
            1. WELCOME BANNER & REPOSITORY STORAGE METRICS
        ========================================================== */}
        <section id="admin-welcome">
          <CardGlare
            theme="dark"
            innerClassName="bg-[#240614]/95 p-6 sm:p-8 rounded-3xl flex flex-col justify-between gap-6 md:flex-row md:items-center border border-[#850E35]/40 shadow-xl"
            className="rounded-3xl border border-[#850E35]/40 shadow-[0_20px_50px_rgba(0,0,0,0.5)]"
          >
            <div className="flex-1 min-w-0">
              <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white drop-shadow-sm">
                Welcome to SylloMetry Administration, {adminName}.
              </h1>

              <p className="mt-2 text-xs sm:text-sm leading-relaxed text-[#FFBAC7]">
                Repository for industry curriculum datasets, qualification files, and competency benchmarks linked to national occupational standards.
              </p>
            </div>

            <div className="flex flex-col gap-3 shrink-0">
              <div className="px-4 py-2.5 rounded-xl bg-[#18030C] border border-[#850E35]/50 text-center min-w-[160px]">
                <p className="text-[10px] uppercase font-bold tracking-wider text-[#FFA8B8]">
                  Qualification Files Volume
                </p>
                <p className="text-xl text-center font-extrabold text-white">
                  {formatStorageUsage(totalSizeBytes)}
                </p>
              </div>

              <div className="px-4 py-2.5 rounded-xl bg-[#18030C] border border-[#850E35]/50 text-right min-w-[160px]">
                <p className="text-[10px] uppercase font-bold tracking-wider text-[#FFA8B8]">
                  Job Description Files Volume
                </p>
                <p className="text-xl text-center font-extrabold text-white">
                  {formatStorageUsage(jdTotalSizeBytes)}
                </p>
              </div>
            </div>
          </CardGlare>
        </section>

        {/* Global Error Notification */}
        {errorMessage && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-2xl border border-rose-500/40 bg-rose-950/80 p-4 text-xs text-rose-200 animate-in fade-in duration-200"
          >
            <div className="flex items-center gap-2.5">
              <AlertCircle size={17} className="text-rose-400 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="text-rose-300 hover:text-white text-xs font-bold underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}



        {/* =========================================================
            2. MAIN FEATURE: PDF UPLOAD INTERFACE
        ========================================================== */}
        <section id="admin-pdf-upload">
          <div className="rounded-3xl border border-[#850E35]/40 bg-[#240614]/95 p-6 sm:p-8 shadow-xl backdrop-blur-md">
            {/* Header */}
            <div className="mb-6 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
              <div className="flex items-start gap-3.5">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[#850E35] to-[#B8194E] text-white shadow-lg shadow-[#850E35]/35">
                  <UploadCloud size={22} />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white drop-shadow-sm">
                    Upload Industry PDF Document
                  </h2>
                  <p className="mt-1 text-xs text-[#FFBAC7] max-w-2xl leading-relaxed">
                    Store qualification files, job descriptions, and curricula in the private bucket. Documents are strictly preserved in their original form for extraction, skill mapping, and prompt reprocessing.
                  </p>
                </div>
              </div>
            </div>

            {/* Category Selector Dropdown */}
            <div className="mb-5">
              <label htmlFor="industry-category" className="block text-xs font-bold uppercase tracking-wider text-[#FFA8B8] mb-2">
                Document Classification Category <span className="text-rose-400">*</span>
              </label>
              <div className="relative max-w-md">
                <select
                  id="industry-category"
                  value={selectedCategory}
                  onChange={(e) => handleCategoryChange(e.target.value)}
                  disabled={isUploading || isConfirmingAnyDuplicate}
                  className="w-full appearance-none rounded-xl bg-[#18030C] border border-[#850E35]/60 px-4 py-2.5 text-xs sm:text-sm font-semibold text-white focus:border-[#C73659] focus:outline-hidden transition-colors cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: '#18030C' }}
                >
                  {ALLOWED_INDUSTRY_CATEGORIES.map((cat) => (
                    <option key={cat.value} value={cat.value} className="bg-[#1C040E] text-white">
                      {cat.label}
                    </option>
                  ))}
                </select>
                <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-3.5 text-[#FFA8B8]">
                  <Filter size={14} />
                </div>
              </div>
            </div>

            {/* Filename Naming Instruction (Job Descriptions Only) */}
            {selectedCategory === 'job_description' && (
              <div className="mb-5 rounded-2xl border border-[#850E35]/45 bg-[#18030C]/85 px-4 py-3.5 text-xs text-[#FFBAC7] space-y-1">
                <p className="font-bold text-white flex items-center gap-2">
                  <Briefcase size={14} className="text-[#FFA8B8]" />
                  <span>Automatic Filename Metadata Extraction</span>
                </p>
                <p className="text-[#FFBAC7]/85">
                  Employer Name and Job Title are extracted automatically from the selected PDF filename.
                </p>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 text-[11px]">
                  <span>
                    <strong className="text-[#FFA8B8]">Filename format:</strong>{' '}
                    <code className="font-mono text-white">Company Name--Job Title.pdf</code>
                  </span>
                  <span>
                    <strong className="text-[#FFA8B8]">Example:</strong>{' '}
                    <code className="font-mono text-white">Bosch--Senior CNC Programmer.pdf</code>
                  </span>
                </div>
              </div>
            )}

            {/* Hidden native input (supports batch selection for both QF and JD) */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".pdf,application/pdf"
              onChange={handleFileSelect}
              className="hidden"
              id="admin-pdf-input"
            />

            {/* Velvet DropZone */}
            {selectedFiles.length === 0 ? (
              <div
                onDragOver={handleDragIn}
                onDragEnter={handleDragIn}
                onDragLeave={handleDragOut}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                className={cn(
                  'group relative flex flex-col items-center justify-center gap-3.5 rounded-2xl border-2 border-dashed px-6 py-10 text-center transition-all duration-200 ease-out select-none cursor-pointer',
                  isDraggingOver
                    ? 'border-[#C73659] bg-[#36081B]/80 scale-[1.006] shadow-lg shadow-[#850E35]/25'
                    : 'border-[#850E35]/50 bg-[#18030C]/70 hover:border-[#C73659] hover:bg-[#200410]'
                )}
              >
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#850E35]/50 bg-[#2D0616] text-[#E36A6A] shadow-md group-hover:scale-105 transition-transform duration-200">
                  <UploadCloud size={24} />
                </div>

                <div className="space-y-1">
                  <p className="text-sm font-semibold text-white">
                    <span className="text-[#FFA8B8] underline underline-offset-4 hover:text-white">
                      Click to browse
                    </span>{' '}
                    {selectedCategory === 'job_description'
                      ? 'or drag and drop Job Description PDF(s) here'
                      : 'or drag and drop your PDFs here'}
                  </p>
                  <p className="text-xs text-[#FFBAC7]/70">
                    {selectedCategory === 'job_description'
                      ? 'Select one or more PDFs named Company Name--Job Title.pdf (up to 5 MB each, max 80 pages)'
                      : 'Supports official PDF documents up to 5 MB per file (application/pdf)'}
                  </p>
                </div>

                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-[#240614] border border-[#850E35]/40 text-[11px] font-medium text-[#FFBAC7]">
                  <span>Target Workflow:</span>
                  <span className="font-bold text-[#FFA8B8]">
                    {CATEGORY_LABELS[selectedCategory] || selectedCategory}
                  </span>
                </div>
              </div>
            ) : (
              /* Selected Files View (Single or Multiple) */
              <div className="space-y-4">
                {selectedFiles.length === 1 ? (
                  /* Single File View (Exact visual match) */
                  <div className="relative overflow-hidden rounded-2xl border border-[#850E35]/50 bg-[#18030C] p-4 sm:p-5 shadow-md">
                    {selectedCategory !== 'job_description' && (
                      <div
                        className="absolute inset-y-0 left-0 bg-[#850E35]/20 transition-all duration-150 ease-out pointer-events-none rounded-xl"
                        style={{ width: `${uploadProgress}%` }}
                      />
                    )}

                    <div className="relative flex items-center justify-between gap-4">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <FileTypeBadge ext="PDF" className="shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs sm:text-sm font-bold text-white truncate" title={selectedFiles[0].name}>
                            {cleanFileName(selectedFiles[0].name)}
                          </p>
                          <p className="text-[11px] text-[#FFBAC7]/70">
                            {getReadableFileSize(selectedFiles[0].size)} • Category:{' '}
                            <span className="text-[#FFA8B8] font-semibold">
                              {CATEGORY_LABELS[selectedCategory]}
                            </span>
                          </p>
                          {(selectedFiles[0].status === 'error' || selectedFiles[0].status === 'invalid_filename') &&
                            selectedFiles[0].error && (
                              <p className="text-[10px] text-rose-300 font-mono mt-0.5 truncate" title={selectedFiles[0].error}>
                                {selectedFiles[0].error}
                              </p>
                            )}
                        </div>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        {selectedFiles[0].status === 'uploading' ? (
                          <div className="flex items-center gap-2 text-xs font-semibold text-[#FFA8B8]">
                            <Loader2 size={14} className="animate-spin text-[#E36A6A]" />
                            <span>
                              {selectedCategory === 'job_description'
                                ? selectedFiles[0].confirmingDuplicate
                                  ? 'Saving copy...'
                                  : 'Uploading...'
                                : `${uploadProgress}%`}
                            </span>
                          </div>
                        ) : selectedFiles[0].status === 'success' ? (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-950/60 text-emerald-300 border border-emerald-500/40 text-xs font-bold">
                            <CheckCircle2 size={13} className="text-emerald-400" />
                            <span>Uploaded</span>
                          </div>
                        ) : selectedFiles[0].status === 'duplicate' ? (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-950/60 text-amber-300 border border-amber-500/40 text-xs font-bold">
                            <AlertTriangle size={13} className="text-amber-400" />
                            <span>Duplicate</span>
                          </div>
                        ) : selectedFiles[0].status === 'invalid_filename' ? (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-950/60 text-rose-300 border border-rose-500/40 text-xs font-bold">
                            <AlertCircle size={13} className="text-rose-400" />
                            <span>Invalid Filename</span>
                          </div>
                        ) : selectedFiles[0].status === 'error' ? (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-950/60 text-rose-300 border border-rose-500/40 text-xs font-bold">
                            <AlertCircle size={13} className="text-rose-400" />
                            <span>Failed</span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-950/60 text-emerald-300 border border-emerald-500/40 text-xs font-bold">
                            <CheckCircle2 size={13} className="text-emerald-400" />
                            <span>Ready</span>
                          </div>
                        )}

                        {selectedCategory === 'job_description' &&
                          selectedFiles[0].status === 'error' &&
                          !isUploading &&
                          !selectedFiles[0].confirmingDuplicate && (
                            <button
                              type="button"
                              onClick={() => handleRetrySingleJd(selectedFiles[0].id)}
                              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 bg-[#850E35]/70 hover:bg-[#A81546] text-white text-[11px] font-bold transition-colors cursor-pointer"
                              title={`Retry ${selectedFiles[0].name}`}
                            >
                              <RefreshCw size={12} />
                              <span>Retry</span>
                            </button>
                          )}

                        <button
                          type="button"
                          onClick={() => handleRemoveFile(selectedFiles[0].id)}
                          disabled={isUploading || isConfirmingAnyDuplicate}
                          className="rounded-lg p-1.5 text-[#FFBAC7]/60 hover:bg-[#36081B] hover:text-rose-300 transition-colors cursor-pointer disabled:opacity-50"
                          title="Remove selected file"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>

                    {(isUploading || selectedFiles[0].confirmingDuplicate) && (
                      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[#100108]">
                        {selectedCategory === 'job_description' ? (
                          <div className="h-full w-full rounded-full bg-gradient-to-r from-[#850E35] via-[#C73659] to-[#E36A6A] animate-pulse" />
                        ) : (
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-[#850E35] via-[#C73659] to-[#E36A6A] transition-all duration-150 ease-out"
                            style={{ width: `${uploadProgress}%` }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  /* Multiple Files View */
                  <div className="space-y-3">
                    {isUploading && (
                      <div className="relative overflow-hidden rounded-2xl border border-[#850E35]/50 bg-[#18030C] p-3 sm:p-4 shadow-md">
                        <div className="flex items-center justify-between text-xs font-semibold text-[#FFA8B8] mb-2">
                          <span className="flex items-center gap-2">
                            <Loader2 size={14} className="animate-spin text-[#E36A6A]" />
                            <span>
                              {selectedCategory === 'job_description'
                                ? 'Uploading Job Descriptions (up to 2 concurrent)...'
                                : 'Uploading documents to Supabase Storage...'}
                            </span>
                          </span>
                          {selectedCategory !== 'job_description' && <span>{uploadProgress}%</span>}
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#100108]">
                          {selectedCategory === 'job_description' ? (
                            <div className="h-full w-full rounded-full bg-gradient-to-r from-[#850E35] via-[#C73659] to-[#E36A6A] animate-pulse" />
                          ) : (
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-[#850E35] via-[#C73659] to-[#E36A6A] transition-all duration-150 ease-out"
                              style={{ width: `${uploadProgress}%` }}
                            />
                          )}
                        </div>
                      </div>
                    )}

                    <div className="max-h-96 overflow-y-auto space-y-2.5 pr-1">
                      {selectedFiles.map((item) => {
                        const parsedItemMeta =
                          selectedCategory === 'job_description'
                            ? item.jdMeta || parseJobDescriptionFilename(item.name)
                            : null;

                        return (
                          <div
                            key={item.id}
                            className="relative overflow-hidden rounded-2xl border border-[#850E35]/50 bg-[#18030C] p-3.5 sm:p-4 shadow-md transition-colors"
                          >
                            <div className="relative flex items-center justify-between gap-3">
                              <div className="flex items-center gap-3 min-w-0">
                                <FileTypeBadge ext="PDF" className="shrink-0" />
                                <div className="min-w-0">
                                  <p className="text-xs sm:text-sm font-bold text-white truncate" title={item.name}>
                                    {cleanFileName(item.name)}
                                  </p>
                                  <p className="text-[11px] text-[#FFBAC7]/70">
                                    {getReadableFileSize(item.size)} • Category:{' '}
                                    <span className="text-[#FFA8B8] font-semibold">
                                      {CATEGORY_LABELS[selectedCategory]}
                                    </span>
                                  </p>
                                  {selectedCategory === 'job_description' && parsedItemMeta?.valid && (
                                    <p className="text-[11px] text-emerald-300/90 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                      <span className="inline-flex items-center gap-1 font-semibold">
                                        <Building2 size={11} className="shrink-0" />
                                        <span>{parsedItemMeta.employerName}</span>
                                      </span>
                                      <span className="text-[#FFBAC7]/40">•</span>
                                      <span className="inline-flex items-center gap-1 font-semibold">
                                        <Briefcase size={11} className="shrink-0" />
                                        <span>{parsedItemMeta.jobTitle}</span>
                                      </span>
                                    </p>
                                  )}
                                  {(item.status === 'error' || item.status === 'invalid_filename') && item.error && (
                                    <p className="text-[10px] text-rose-300 font-mono mt-0.5 truncate" title={item.error}>
                                      {item.error}
                                    </p>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {item.status === 'uploading' && (
                                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#FFA8B8]">
                                    <Loader2 size={13} className="animate-spin text-[#E36A6A]" />
                                    <span className="hidden sm:inline">
                                      {item.confirmingDuplicate ? 'Saving copy' : 'Uploading'}
                                    </span>
                                  </div>
                                )}
                                {item.status === 'ready' && (
                                  <div className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-950/60 text-emerald-300 border border-emerald-500/40 text-xs font-bold">
                                    <CheckCircle2 size={13} className="text-emerald-400" />
                                    <span>Ready</span>
                                  </div>
                                )}
                                {item.status === 'success' && (
                                  <div className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-950/60 text-emerald-300 border border-emerald-500/40 text-xs font-bold">
                                    <CheckCircle2 size={13} className="text-emerald-400" />
                                    <span>Uploaded</span>
                                  </div>
                                )}
                                {item.status === 'duplicate' && (
                                  <div className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-950/60 text-amber-300 border border-amber-500/40 text-xs font-bold">
                                    <AlertTriangle size={13} className="text-amber-400" />
                                    <span>Duplicate</span>
                                  </div>
                                )}
                                {item.status === 'invalid_filename' && (
                                  <div className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-950/60 text-rose-300 border border-rose-500/40 text-xs font-bold">
                                    <AlertCircle size={13} className="text-rose-400" />
                                    <span>Invalid Filename</span>
                                  </div>
                                )}
                                {item.status === 'error' && (
                                  <>
                                    <div className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-950/60 text-rose-300 border border-rose-500/40 text-xs font-bold">
                                      <AlertCircle size={13} className="text-rose-400" />
                                      <span>Failed</span>
                                    </div>
                                    {selectedCategory === 'job_description' &&
                                      !isUploading &&
                                      !item.confirmingDuplicate && (
                                        <button
                                          type="button"
                                          onClick={() => handleRetrySingleJd(item.id)}
                                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 bg-[#850E35]/70 hover:bg-[#A81546] text-white text-[11px] font-bold transition-colors cursor-pointer"
                                          title={`Retry ${item.name}`}
                                        >
                                          <RefreshCw size={12} />
                                          <span>Retry</span>
                                        </button>
                                      )}
                                  </>
                                )}

                                {!isUploading && !item.confirmingDuplicate && (
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveFile(item.id)}
                                    className="rounded-lg p-1.5 text-[#FFBAC7]/60 hover:bg-[#36081B] hover:text-rose-300 transition-colors cursor-pointer"
                                    title={`Remove ${item.name}`}
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                )}
                              </div>
                            </div>

                            {selectedCategory === 'job_description' && renderJdDuplicateWarningCard(item)}
                          </div>
                        );
                      })}
                    </div>

                    {selectedCategory === 'job_description' && !isUploading && (
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={isConfirmingAnyDuplicate}
                        className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#FFA8B8] hover:text-white underline underline-offset-4 cursor-pointer disabled:opacity-50"
                      >
                        <UploadCloud size={14} />
                        <span>Add more Job Description PDFs</span>
                      </button>
                    )}
                  </div>
                )}

                {/* Job Description Filename Metadata Confirmation Preview (Single File) */}
                {selectedCategory === 'job_description' && selectedFiles.length === 1 && (() => {
                  const selectedJdFile = selectedFiles[0];
                  const parsedPreview = selectedJdFile.jdMeta || parseJobDescriptionFilename(selectedJdFile.name);

                  return parsedPreview.valid ? (
                    <div className="rounded-2xl border border-emerald-500/40 bg-emerald-950/20 p-4 sm:p-5 text-xs space-y-3 animate-in fade-in duration-200">
                      <div className="flex items-center gap-2 font-bold text-emerald-300">
                        <CheckCircle2 size={16} className="shrink-0 text-emerald-400" />
                        <span>Filename recognized. Metadata extracted successfully.</span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-xl border border-emerald-500/20 bg-[#18030C]/85 p-3.5">
                        <div className="min-w-0">
                          <p className="text-[10px] font-bold uppercase tracking-wider text-[#FFA8B8]/75 flex items-center gap-1.5">
                            <Building2 size={12} />
                            <span>Employer Name</span>
                          </p>
                          <p className="mt-1 text-xs sm:text-sm font-bold text-white truncate" title={parsedPreview.employerName}>
                            {parsedPreview.employerName}
                          </p>
                        </div>

                        <div className="min-w-0">
                          <p className="text-[10px] font-bold uppercase tracking-wider text-[#FFA8B8]/75 flex items-center gap-1.5">
                            <Briefcase size={12} />
                            <span>Job Title</span>
                          </p>
                          <p className="mt-1 text-xs sm:text-sm font-bold text-white truncate" title={parsedPreview.jobTitle}>
                            {parsedPreview.jobTitle}
                          </p>
                        </div>

                        <div className="min-w-0">
                          <p className="text-[10px] font-bold uppercase tracking-wider text-[#FFA8B8]/75 flex items-center gap-1.5">
                            <FileText size={12} />
                            <span>Original Filename</span>
                          </p>
                          <p className="mt-1 text-xs font-mono text-[#FFBAC7] truncate" title={parsedPreview.originalFilename}>
                            {parsedPreview.originalFilename}
                          </p>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-rose-500/45 bg-rose-950/25 p-4 text-xs text-rose-100 space-y-1.5 animate-in fade-in duration-200">
                      <div className="flex items-start gap-2.5">
                        <AlertCircle size={16} className="shrink-0 text-rose-400 mt-0.5" />
                        <div className="space-y-1">
                          <p className="font-bold text-rose-200">Invalid Job Description Filename</p>
                          <p className="text-rose-100/90 leading-relaxed">{parsedPreview.error}</p>
                          <p className="text-[11px] text-[#FFBAC7]/75">
                            Expected format: <code className="font-mono text-white">Company Name--Job Title.pdf</code>
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Single-file HTTP 409 Duplicate Warning Card */}
                {selectedCategory === 'job_description' &&
                  selectedFiles.length === 1 &&
                  renderJdDuplicateWarningCard(selectedFiles[0])}

                {/* Card Action & Summary Footer */}
                {(() => {
                  const isJdMode = selectedCategory === 'job_description';
                  const pendingItems = selectedFiles.filter((f) => f.status !== 'success');
                  const failedItems = selectedFiles.filter((f) => f.status === 'error');
                  const totalPendingBytes = pendingItems.reduce((acc, f) => acc + f.size, 0);

                  const validUploadableJdItems = isJdMode
                    ? selectedFiles.filter((f) => {
                        if (f.status !== 'ready' && f.status !== 'error') return false;
                        return Boolean((f.jdMeta || parseJobDescriptionFilename(f.name)).valid);
                      })
                    : [];
                  const totalUploadableJdBytes = validUploadableJdItems.reduce((acc, f) => acc + f.size, 0);
                  const invalidJdCount = isJdMode
                    ? selectedFiles.filter((f) => f.status === 'invalid_filename').length
                    : 0;
                  const duplicateJdCount = isJdMode
                    ? selectedFiles.filter((f) => f.status === 'duplicate').length
                    : 0;
                  const successJdCount = isJdMode
                    ? selectedFiles.filter((f) => f.status === 'success').length
                    : 0;

                  const jdHasReady = validUploadableJdItems.length > 0;

                  return (
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-3 border-t border-[#850E35]/30 animate-in fade-in duration-200">
                      <div className="flex items-center gap-2 text-xs text-[#FFBAC7]">
                        <span
                          className={cn(
                            'flex h-2 w-2 rounded-full',
                            isJdMode
                              ? jdHasReady
                                ? 'bg-emerald-400 animate-pulse'
                                : duplicateJdCount > 0
                                  ? 'bg-amber-400'
                                  : successJdCount > 0 && invalidJdCount === 0
                                    ? 'bg-emerald-400'
                                    : 'bg-rose-400'
                              : 'bg-emerald-400 animate-pulse'
                          )}
                        />
                        <span>
                          {isJdMode ? (
                            jdHasReady ? (
                              <>
                                Ready to upload{' '}
                                {validUploadableJdItems.length > 1
                                  ? `${validUploadableJdItems.length} Job Description PDFs`
                                  : 'Job Description PDF'}{' '}
                                ({getReadableFileSize(totalUploadableJdBytes)})
                                {invalidJdCount > 0 ? ` • ${invalidJdCount} invalid skipped` : ''}
                              </>
                            ) : duplicateJdCount > 0 ? (
                              <>Confirm or cancel {duplicateJdCount} duplicate Job Description warning(s) above</>
                            ) : successJdCount > 0 && invalidJdCount === 0 && failedItems.length === 0 ? (
                              <>{successJdCount} Job Description(s) uploaded successfully</>
                            ) : (
                              <>Rename invalid file(s) to Company Name--Job Title.pdf to upload</>
                            )
                          ) : (
                            <>
                              Ready to store{' '}
                              {pendingItems.length > 1
                                ? `${pendingItems.length} documents`
                                : `${pendingItems.length} document`}{' '}
                              in {CATEGORY_LABELS[selectedCategory]} ({getReadableFileSize(totalPendingBytes)})
                            </>
                          )}
                        </span>
                      </div>

                      <div className="flex items-center gap-2.5">
                        <Button2
                          variant="secondary"
                          onClick={handleClearSelection}
                          disabled={isUploading || isConfirmingAnyDuplicate}
                          className="px-4 py-2 text-xs font-semibold text-[#FFBAC7] hover:text-white bg-[#18030C] hover:bg-[#2C0615] border border-[#850E35]/40 rounded-xl"
                        >
                          <span>
                            {isJdMode
                              ? selectedFiles.length > 1
                                ? 'Clear List'
                                : 'Remove / Change File'
                              : 'Cancel'}
                          </span>
                        </Button2>

                        <button
                          type="button"
                          onClick={handleUploadSubmit}
                          disabled={
                            isUploading ||
                            isConfirmingAnyDuplicate ||
                            (isJdMode ? validUploadableJdItems.length === 0 : pendingItems.length === 0)
                          }
                          className="flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#850E35] via-[#A81546] to-[#850E35] hover:brightness-110 px-6 py-2.5 text-xs sm:text-sm font-bold text-white shadow-lg shadow-[#850E35]/30 transition-all active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                        >
                          {isUploading || isConfirmingAnyDuplicate ? (
                            <>
                              <Loader2 size={15} className="animate-spin text-white" />
                              <span>Uploading to Storage...</span>
                            </>
                          ) : failedItems.length > 0 && (!isJdMode || failedItems.length === validUploadableJdItems.length) ? (
                            <>
                              <UploadCloud size={15} />
                              <span>Retry Failed ({failedItems.length})</span>
                            </>
                          ) : (
                            <>
                              <UploadCloud size={15} />
                              <span>
                                {isJdMode
                                  ? validUploadableJdItems.length > 1
                                    ? `Upload PDFs (${validUploadableJdItems.length})`
                                    : 'Upload PDF'
                                  : `Upload & Store in Bucket ${selectedFiles.length > 1 ? `(${selectedFiles.length})` : ''}`}
                              </span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </section>

        {/* =========================================================
            3. SEPARATED DOCUMENT REPOSITORIES (QF vs JD)
        ========================================================== */}
        <section id="admin-stored-files">
          <div className="rounded-3xl border border-[#850E35]/40 bg-[#240614]/95 p-6 sm:p-8 shadow-xl backdrop-blur-md">
            {/* Top Toolbar: Active Repository Title, Switcher Tabs & Refresh */}
            <div className="mb-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2 drop-shadow-sm">
                  {activeRepo === 'job_description' ? (
                    <Briefcase size={18} className="text-[#C73659]" />
                  ) : (
                    <FileText size={18} className="text-[#C73659]" />
                  )}
                  <span>
                    {activeRepo === 'job_description'
                      ? 'Job Descriptions Repository'
                      : 'Qualification Files Repository'}
                  </span>
                </h3>
                <p className="text-xs text-[#FFBAC7] mt-0.5">
                  {activeRepo === 'job_description'
                    ? 'Manage employer job descriptions stored in Industry_Docs/job_description/ and recorded in job_descriptions.'
                    : 'Review qualification PDFs stored in Industry_Docs/qualification_file/. Extract skills to link them with occupational benchmarks.'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {/* Repository Switcher Tabs */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
                  <button
                    type="button"
                    onClick={() => setActiveRepo('qualification_file')}
                    className={cn(
                      'px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap',
                      activeRepo === 'qualification_file'
                        ? 'bg-[#850E35] text-white shadow-md shadow-[#850E35]/30'
                        : 'bg-[#18030C] text-[#FFBAC7]/70 hover:text-white hover:bg-[#250514] border border-[#850E35]/40'
                    )}
                  >
                    Qualification Files ({totalCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveRepo('job_description')}
                    className={cn(
                      'px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap',
                      activeRepo === 'job_description'
                        ? 'bg-[#850E35] text-white shadow-md shadow-[#850E35]/30'
                        : 'bg-[#18030C] text-[#FFBAC7]/70 hover:text-white hover:bg-[#250514] border border-[#850E35]/40'
                    )}
                  >
                    Job Descriptions ({jdTotalCount})
                  </button>

                  {/* Refresh Button */}
                  <Button2
                    type="button"
                    onClick={() =>
                      activeRepo === 'job_description'
                        ? fetchJobDescriptions(jdPage, jdAppliedSearch)
                        : fetchFiles()
                    }
                    disabled={activeRepo === 'job_description' ? isLoadingJds : isLoadingFiles}
                    className="p-2 rounded-xl bg-[#18030C] border border-[#850E35]/40 text-[#FFA8B8] hover:text-white hover:bg-[#290516] transition-colors cursor-pointer disabled:opacity-50"
                    title={
                      activeRepo === 'job_description'
                        ? 'Refresh job descriptions'
                        : 'Refresh qualification files from storage'
                    }
                  >
                    <RefreshCw
                      size={15}
                      className={cn(
                        (activeRepo === 'job_description' ? isLoadingJds : isLoadingFiles) && 'animate-spin'
                      )}
                    />
                  </Button2>
                </div>
              </div>
            </div>

            {activeRepo === 'qualification_file' ? (
              <>
                {/* Qualification Files Table or Empty State */}
                {isLoadingFiles ? (
                  <div className="rounded-2xl border border-dashed border-[#850E35]/35 bg-[#18030C]/50 p-12 text-center space-y-3">
                    <Loader2 size={28} className="mx-auto text-[#C73659] animate-spin" />
                    <p className="text-xs text-[#FFBAC7]">Loading qualification files from Supabase Storage...</p>
                  </div>
                ) : filteredCount === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[#850E35]/35 bg-[#18030C]/50 p-10 text-center space-y-2">
                    <FileText size={32} className="mx-auto text-[#850E35]/70" />
                    <p className="text-sm font-semibold text-white">No qualification files found</p>
                    <p className="text-xs text-[#FFBAC7]/70 max-w-md mx-auto">
                      Upload a Qualification File PDF using the form above to store it in Industry_Docs/qualification_file/.
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#850E35]/30 text-[#FFA8B8] uppercase tracking-wider text-[10px]">
                          <th className="pb-3 font-bold pl-2">Document Name</th>
                          <th className="pb-3 font-bold">Size</th>
                          <th className="pb-3 font-bold">Uploaded Date</th>
                          <th className="pb-3 font-bold">Knowledge Base</th>
                          <th className="pb-3 font-bold text-right pr-2">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#850E35]/20">
                        {paginatedFiles.map((file) => {
                          const isDownloadingThis = downloadingPath === file.storage_path;
                          const registeredDoc = registeredDocMap.get(file.storage_path);
                          const formattedDate = formatUploadDate(file.upload_date);
                          const qfKbStatus = registeredDoc
                            ? qfKbStatusMap[registeredDoc.document_id]
                            : null;
                          const isIngestingThis = qfKbStatus?.state === 'processing';

                          return (
                            <tr
                              key={file.storage_path}
                              className="hover:bg-[#1E0410]/80 transition-colors group"
                            >
                              {/* File Display Name */}
                              <td className="py-3.5 pl-2 font-medium text-white flex items-center gap-2.5">
                                <FileTypeBadge ext="PDF" className="scale-75 -my-2 shrink-0" />
                                <div className="min-w-0">
                                  <span className="truncate block max-w-[200px] sm:max-w-[300px] font-semibold text-white" title={cleanFileName(file.display_name)}>
                                    {cleanFileName(file.display_name)}
                                  </span>
                                  <span className="text-[10px] text-[#FFBAC7]/50 font-mono block truncate max-w-[200px] sm:max-w-[300px]">
                                    {file.storage_path}
                                  </span>
                                </div>
                              </td>

                              {/* Size */}
                              <td className="py-3.5 text-[#FFBAC7] font-medium whitespace-nowrap">
                                {getReadableFileSize(file.size_bytes)}
                              </td>

                              {/* Upload Date */}
                              <td className="py-3.5 text-[#FFBAC7]/70 text-[11px] font-mono whitespace-nowrap">
                                {formattedDate}
                              </td>

                              {/* Knowledge Base Status */}
                              <td className="py-3.5 whitespace-nowrap">
                                <KbStatusBadge
                                  statusEntry={qfKbStatus}
                                  storedChunkCount={registeredDoc?.knowledge_base_chunk_count}
                                  isRegistered={Boolean(registeredDoc)}
                                />
                              </td>

                              {/* Actions: Generate & Store Chunks, Extract Skills & Download */}
                              <td className="py-3.5 text-right pr-2 whitespace-nowrap">
                                <div className="inline-flex items-center gap-2 justify-end">
                                  {/* Generate & Store Chunks Button */}
                                  {registeredDoc && (
                                    <GenerateChunksButton
                                      onClick={() => handleIngestQf(registeredDoc, file.display_name)}
                                      isProcessing={isIngestingThis}
                                      isFailed={qfKbStatus?.state === 'failed'}
                                      disabled={isIngestingThis}
                                      title={`Generate & Store Chunks for ${cleanFileName(file.display_name)}`}
                                    />
                                  )}

                                  {/* Extract Skills Button */}
                                  {registeredDoc && (
                                    <button
                                      type="button"
                                      onClick={() => setDocToExtractSkills(registeredDoc)}
                                      className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-[#F5C563] via-[#E8B145] to-[#D99B26] hover:brightness-105 border border-[#FCE19C]/60 text-[#2B0712] text-xs font-extrabold tracking-wide shadow-md shadow-black/40 transition-all active:scale-95 cursor-pointer"
                                      >
                                      <Sparkles size={14} className="text-[#590922] fill-[#590922]/20" />
                                      <span>Extract Skills</span>
                                    </button>
                                  )}

                                  {/* 60-Second Signed Download */}
                                  <button
                                    type="button"
                                    onClick={() => handleDownload(file.storage_path, cleanFileName(file.display_name))}
                                    disabled={isDownloadingThis}
                                    className="p-1.5 rounded-lg text-[#FFA8B8] hover:text-white hover:bg-[#850E35]/50 border border-[#850E35]/40 transition-colors cursor-pointer disabled:opacity-50"
                                    title="Download Document"
                                  >
                                    {isDownloadingThis ? (
                                      <Loader2 size={14} className="animate-spin text-white" />
                                    ) : (
                                      <Download size={14} />
                                    )}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Qualification Files Pagination Controls */}
                {filteredCount > pageSize && (
                  <div className="mt-6 flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 border-t border-[#850E35]/30 text-xs text-[#FFBAC7]">
                    <p>
                      Showing{' '}
                      <span className="font-bold text-white">
                        {startIndex}
                      </span>{' '}
                      to{' '}
                      <span className="font-bold text-white">
                        {endIndex}
                      </span>{' '}
                      of <span className="font-bold text-white">{filteredCount}</span>{' '}
                      qualification files
                    </p>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setCurrentPage((p) => Math.max(1, Math.min(totalPages, p) - 1))}
                        disabled={safeCurrentPage <= 1 || isLoadingFiles}
                        className="p-1.5 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-[#FFA8B8] hover:text-white disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        title="Previous page"
                      >
                        <ChevronLeft size={16} />
                      </button>

                      <span className="px-3 py-1 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-xs font-semibold text-white">
                        Page {safeCurrentPage} of {totalPages}
                      </span>

                      <button
                        type="button"
                        onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                        disabled={safeCurrentPage >= totalPages || isLoadingFiles}
                        className="p-1.5 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-[#FFA8B8] hover:text-white disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        title="Next page"
                      >
                        <ChevronRight size={16} />
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                {/* Job Descriptions Search Toolbar */}
                <form onSubmit={handleJdSearchSubmit} className="mb-5 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <div className="relative flex-1 max-w-md">
                    <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-[#FFA8B8]/70">
                      <Search size={14} />
                    </div>
                    <input
                      type="text"
                      value={jdSearchInput}
                      onChange={(e) => setJdSearchInput(e.target.value)}
                      placeholder="Search by employer or job title..."
                      className="w-full rounded-xl bg-[#18030C] border border-[#850E35]/50 pl-9 pr-4 py-2 text-xs text-white placeholder:text-[#FFBAC7]/45 focus:border-[#C73659] focus:outline-hidden transition-colors"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={isLoadingJds}
                      className="px-4 py-2 rounded-xl bg-[#850E35] hover:bg-[#A81546] text-xs font-semibold text-white transition-colors cursor-pointer disabled:opacity-50"
                    >
                      Search
                    </button>
                    {(jdAppliedSearch || jdSearchInput) && (
                      <button
                        type="button"
                        onClick={handleClearJdSearch}
                        disabled={isLoadingJds}
                        className="px-3.5 py-2 rounded-xl bg-[#18030C] border border-[#850E35]/40 text-xs font-semibold text-[#FFBAC7] hover:text-white hover:bg-[#290516] transition-colors cursor-pointer disabled:opacity-50"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </form>

                {/* Job Descriptions Table or Empty State */}
                {isLoadingJds ? (
                  <div className="rounded-2xl border border-dashed border-[#850E35]/35 bg-[#18030C]/50 p-12 text-center space-y-3">
                    <Loader2 size={28} className="mx-auto text-[#C73659] animate-spin" />
                    <p className="text-xs text-[#FFBAC7]">Loading job descriptions...</p>
                  </div>
                ) : jobDescriptions.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[#850E35]/35 bg-[#18030C]/50 p-10 text-center space-y-2">
                    <Briefcase size={32} className="mx-auto text-[#850E35]/70" />
                    <p className="text-sm font-semibold text-white">No job descriptions found</p>
                    <p className="text-xs text-[#FFBAC7]/70 max-w-md mx-auto">
                      {jdAppliedSearch
                        ? `No job descriptions matched "${jdAppliedSearch}".`
                        : 'Select Job Description in the upload form above to upload an employer job description PDF.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#850E35]/30 text-[#FFA8B8] uppercase tracking-wider text-[10px]">
                          <th className="pb-3 font-bold">Job Title &amp; Original File</th>
                          <th className="pb-3 font-bold">Employer</th>
                          <th className="pb-3 font-bold">Size</th>
                          <th className="pb-3 font-bold">Uploaded Date</th>
                          <th className="pb-3 font-bold">Knowledge Base</th>
                          <th className="pb-3 font-bold text-right pr-2">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#850E35]/20">
                        {jobDescriptions.map((jd) => {
                          const isDownloadingThis = downloadingJdId === jd.job_description_id;
                          const isDeletingThis = deletingJdId === jd.job_description_id;
                          const isConfirmingDelete = confirmDeleteJdId === jd.job_description_id;
                          const jdKbStatus = jdKbStatusMap[jd.job_description_id];
                          const isIngestingThis = jdKbStatus?.state === 'processing';

                          return (
                            <tr
                              key={jd.job_description_id}
                              className="hover:bg-[#1E0410]/80 transition-colors group"
                            >
                              <td className="py-3.5 font-medium text-white">
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <FileTypeBadge ext="PDF" className="scale-75 -my-2 shrink-0" />
                                  <div className="min-w-0">
                                    <span className="truncate block max-w-[200px] sm:max-w-[300px] font-semibold text-white" title={jd.job_title}>
                                      {jd.job_title}
                                    </span>
                                    <span className="text-[11px] text-[#FFBAC7]/80 block truncate max-w-[200px] sm:max-w-[300px]" title={jd.original_filename}>
                                      {cleanFileName(jd.original_filename)}
                                    </span>
                                    <span className="text-[10px] text-[#FFBAC7]/45 font-mono block truncate max-w-[200px] sm:max-w-[300px]">
                                      {jd.storage_path}
                                    </span>
                                  </div>
                                </div>
                              </td>

                              <td className="py-3.5 text-[#FFBAC7] font-medium whitespace-nowrap">
                                {jd.employer_name}
                              </td>

                              <td className="py-3.5 text-[#FFBAC7] font-medium whitespace-nowrap">
                                {getReadableFileSize(jd.file_size)}
                              </td>

                              <td className="py-3.5 text-[#FFBAC7]/70 text-[11px] font-mono whitespace-nowrap">
                                {formatUploadDate(jd.upload_date)}
                              </td>

                              <td className="py-3.5 whitespace-nowrap">
                                <KbStatusBadge
                                  statusEntry={jdKbStatus}
                                  storedChunkCount={jd.knowledge_base_chunk_count}
                                  isRegistered
                                />
                              </td>

                              <td className="py-3.5 text-right pr-2 whitespace-nowrap">
                                <div className="inline-flex items-center gap-2 justify-end">
                                  {/* Generate & Store Chunks Button */}
                                  <GenerateChunksButton
                                    onClick={() => handleIngestJd(jd)}
                                    isProcessing={isIngestingThis}
                                    isFailed={jdKbStatus?.state === 'failed'}
                                    disabled={isDeletingThis || isIngestingThis}
                                    title={`Generate & Store Chunks for ${jd.job_title}`}
                                  />

                                  {/* Extract Skills Button */}
                                  <button
                                    type="button"
                                    onClick={() => setJdToExtractSkills(jd)}
                                    disabled={isDeletingThis}
                                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-[#F5C563] via-[#E8B145] to-[#D99B26] hover:brightness-105 border border-[#FCE19C]/60 text-[#2B0712] text-xs font-extrabold tracking-wide shadow-md shadow-black/40 transition-all active:scale-95 cursor-pointer disabled:opacity-50"
                                    title={`Extract Skills from ${jd.job_title}`}
                                  >
                                    <Sparkles size={14} className="text-[#590922] fill-[#590922]/20" />
                                    <span>Extract Skills</span>
                                  </button>

                                  {/* 60-Second Signed Download */}
                                  <button
                                    type="button"
                                    onClick={() => handleDownloadJd(jd)}
                                    disabled={isDownloadingThis || isDeletingThis}
                                    className="p-1.5 rounded-lg text-[#FFA8B8] hover:text-white hover:bg-[#850E35]/50 border border-[#850E35]/40 transition-colors cursor-pointer disabled:opacity-50"
                                    title="Download Job Description"
                                  >
                                    {isDownloadingThis ? (
                                      <Loader2 size={14} className="animate-spin text-white" />
                                    ) : (
                                      <Download size={14} />
                                    )}
                                  </button>

                                  {/* Delete with Inline Confirmation */}
                                  {isConfirmingDelete ? (
                                    <div className="inline-flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => handleConfirmDeleteJd(jd)}
                                        disabled={isDeletingThis}
                                        className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center gap-1"
                                      >
                                        {isDeletingThis && <Loader2 size={11} className="animate-spin" />}
                                        <span>Confirm</span>
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteJdId(null)}
                                        disabled={isDeletingThis}
                                        className="px-2 py-1 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-[#FFBAC7] hover:text-white text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteJdId(jd.job_description_id)}
                                        disabled={isDeletingThis || deletingJdId !== null || isIngestingThis}
                                        className="p-1.5 rounded-lg text-[#FFBAC7]/70 hover:text-rose-300 hover:bg-rose-950/50 border border-[#850E35]/40 transition-colors cursor-pointer disabled:opacity-50"
                                        title={`Delete ${jd.job_title}`}
                                      >
                                      <Trash2 size={14} />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Job Descriptions Server-Side Pagination Controls */}
                {jdTotalCount > 0 && jdTotalPages > 1 && (
                  <div className="mt-6 flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 border-t border-[#850E35]/30 text-xs text-[#FFBAC7]">
                    <p>
                      Showing{' '}
                      <span className="font-bold text-white">
                        {(jdPage - 1) * jdPageSize + 1}
                      </span>{' '}
                      to{' '}
                      <span className="font-bold text-white">
                        {Math.min(jdTotalCount, jdPage * jdPageSize)}
                      </span>{' '}
                      of <span className="font-bold text-white">{jdTotalCount}</span>{' '}
                      job descriptions
                    </p>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => fetchJobDescriptions(Math.max(1, jdPage - 1), jdAppliedSearch)}
                        disabled={jdPage <= 1 || isLoadingJds}
                        className="p-1.5 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-[#FFA8B8] hover:text-white disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        title="Previous page"
                      >
                        <ChevronLeft size={16} />
                      </button>

                      <span className="px-3 py-1 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-xs font-semibold text-white">
                        Page {jdPage} of {jdTotalPages}
                      </span>

                      <button
                        type="button"
                        onClick={() => fetchJobDescriptions(Math.min(jdTotalPages, jdPage + 1), jdAppliedSearch)}
                        disabled={jdPage >= jdTotalPages || isLoadingJds}
                        className="p-1.5 rounded-lg bg-[#18030C] border border-[#850E35]/40 text-[#FFA8B8] hover:text-white disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        title="Next page"
                      >
                        <ChevronRight size={16} />
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </div>

      {/* =========================================================
          4. EXTRACT SKILLS MODAL
      ========================================================== */}
      {docToExtractSkills && (
        <ExtractSkillsModal
          key={`qf-${docToExtractSkills.document_id}`}
          doc={docToExtractSkills}
          document={docToExtractSkills}
          isOpen={Boolean(docToExtractSkills)}
          onClose={() => setDocToExtractSkills(null)}
          onSuccess={() => fetchRegisteredDocs()}
        />
      )}

      {jdToExtractSkills && (
        <ExtractSkillsModal
          key={`jd-${jdToExtractSkills.job_description_id}`}
          mode="job_description"
          doc={jdToExtractSkills}
          document={jdToExtractSkills}
          isOpen={Boolean(jdToExtractSkills)}
          onClose={() => setJdToExtractSkills(null)}
          onSuccess={() => fetchJobDescriptions(jdPage, jdAppliedSearch)}
        />
      )}
    </div>
  );
}
