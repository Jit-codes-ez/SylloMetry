import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  UploadCloud,
  FileText,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Download,
  RefreshCw,
  Filter,
  ChevronLeft,
  ChevronRight,
  Sparkles,
  Trash2,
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

  // Stored Files List State (complete bucket dataset + client-side pagination)
  const [files, setFiles] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalSizeBytes, setTotalSizeBytes] = useState(0);
  const [isLoadingFiles, setIsLoadingFiles] = useState(true);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  // Registered Documents State (used for mapping and statistics)
  const [registeredDocs, setRegisteredDocs] = useState([]);

  // Active Download Action State
  const [downloadingPath, setDownloadingPath] = useState(null);

  // Extract Skills Modal State
  const [docToExtractSkills, setDocToExtractSkills] = useState(null);

  const fileInputRef = useRef(null);
  const progressIntervalRef = useRef(null);

  // ---------------------------------------------------------------------------
  // Load all stored industry files from backend API
  // ---------------------------------------------------------------------------
  const fetchFiles = useCallback(async () => {
    setIsLoadingFiles(true);
    try {
      const res = await listIndustryFiles();

      if (res && res.success) {
        const allFiles = Array.isArray(res.files) ? res.files : [];
        setFiles(allFiles);
        setTotalCount(typeof res.total_count === 'number' ? res.total_count : allFiles.length);
        setTotalSizeBytes(res.total_size_bytes || 0);
      }
    } catch (err) {
      console.error('Failed to load stored industry files:', err);
      setErrorMessage(err.message || 'Failed to fetch stored documents from Supabase storage.');
    } finally {
      setIsLoadingFiles(false);
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Load registered documents with linked occupations
  // ---------------------------------------------------------------------------
  const fetchRegisteredDocs = useCallback(async () => {
    try {
      const docs = await getRegisteredIndustryDocuments();
      setRegisteredDocs(docs || []);
    } catch (err) {
      console.error('Failed to load registered documents:', err);
    }
  }, []);

  useEffect(() => {
    fetchFiles();
  }, [fetchFiles]);

  useEffect(() => {
    fetchRegisteredDocs();
  }, [fetchRegisteredDocs]);

  // Handle opening review screen when user clicks an extraction desktop notification
  useEffect(() => {
    const handleOpenReview = async (event) => {
      const docId = event.detail?.documentId;
      if (!docId) return;

      let targetDoc = registeredDocs.find((d) => d.document_id === docId);
      if (!targetDoc) {
        try {
          const docs = await getRegisteredIndustryDocuments();
          if (docs) {
            setRegisteredDocs(docs);
            targetDoc = docs.find((d) => d.document_id === docId);
          }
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

  // Auto-dismiss upload success notification after 3.5 seconds
  useEffect(() => {
    if (!uploadSuccessDoc) return;
    const timer = setTimeout(() => {
      setUploadSuccessDoc(null);
    }, 3500);
    return () => clearTimeout(timer);
  }, [uploadSuccessDoc]);

  // Map of registered storage paths -> document record for O(1) row lookup
  const registeredDocMap = useMemo(
    () => new Map(registeredDocs.map((d) => [d.storage_path, d])),
    [registeredDocs]
  );

  // ---------------------------------------------------------------------------
  // Drag and Drop & File Picker Handlers
  // ---------------------------------------------------------------------------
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
        validationErrors.push(`"${fileName}": Unsupported format. Only PDF files (.pdf) are allowed.`);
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

      seenNames.add(fileLower);
      validItems.push({
        id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        name: file.name,
        size: file.size,
        status: 'ready',
        error: null,
        result: null,
      });
    }

    if (validationErrors.length > 0) {
      setErrorMessage(validationErrors.join(' • '));
    }

    if (validItems.length > 0) {
      setSelectedFiles((prev) => [...prev, ...validItems]);
      setUploadProgress(0);
    }
  };

  const handleClearSelection = () => {
    setSelectedFiles([]);
    setUploadProgress(0);
    setIsUploading(false);
    setErrorMessage(null);
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleRemoveFile = (fileId) => {
    if (isUploading) return;
    setSelectedFiles((prev) => {
      const updated = prev.filter((f) => f.id !== fileId);
      if (updated.length === 0) {
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
      return updated;
    });
  };

  // ---------------------------------------------------------------------------
  // Submit Upload to Backend Endpoint (with bounded concurrency)
  // ---------------------------------------------------------------------------
  const handleUploadSubmit = async () => {
    const pendingItems = selectedFiles.filter((item) => item.status !== 'success');
    if (pendingItems.length === 0 || isUploading) return;

    setIsUploading(true);
    setErrorMessage(null);
    setUploadProgress(10);

    let completedCount = 0;
    const totalToUpload = pendingItems.length;
    const errors = [];
    const successes = [];

    // Bounded concurrency pool: at most 2 parallel uploads to Supabase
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
          const res = await uploadIndustryFile(item.file, selectedCategory);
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

    // Refresh both stored files and registered docs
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
          document_type: single.res.document_type || selectedCategory,
          storage_path: single.res.storage_path,
          size_bytes: single.res.file?.size_bytes || single.item.size,
          message: 'uploaded successfully!',
        });
      } else {
        setUploadSuccessDoc({
          document_id: successes[0].res.document_id,
          document_name: `${successes.length} documents`,
          document_type: selectedCategory,
          storage_path: successes[0].res.storage_path,
          size_bytes: successes.reduce((acc, s) => acc + (s.res.file?.size_bytes || s.item.size), 0),
          message: 'uploaded successfully!',
        });
      }
      setSelectedFiles([]);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } else if (errors.length > 0 && successes.length > 0) {
      setUploadSuccessDoc({
        document_id: successes[0].res.document_id,
        document_name: `${successes.length} of ${totalToUpload} documents`,
        document_type: selectedCategory,
        storage_path: successes[0].res.storage_path,
        size_bytes: successes.reduce((acc, s) => acc + (s.res.file?.size_bytes || s.item.size), 0),
        message: 'uploaded successfully.',
      });
      setErrorMessage(`${errors.length} file(s) failed: ${errors.join(' • ')}`);
      // Keep only failed files in selectedFiles for retry
      setSelectedFiles((prev) => prev.filter((f) => f.status === 'error'));
    } else if (errors.length > 0 && successes.length === 0) {
      setErrorMessage(errors.join(' • '));
    }
  };

  // ---------------------------------------------------------------------------
  // Secure Signed Download Handler (60s TTL)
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



  const adminName =
    admin?.full_name?.split(' ')[0] ||
    admin?.email?.split('@')[0] ||
    'Administrator';

  const filteredFiles = useMemo(() => {
    if (!categoryFilter) return files;
    return files.filter((file) => file.category === categoryFilter);
  }, [files, categoryFilter]);

  const filteredCount = filteredFiles.length;
  const totalPages = Math.max(1, Math.ceil(filteredCount / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const startIndex = filteredCount === 0 ? 0 : (safeCurrentPage - 1) * pageSize + 1;
  const endIndex = Math.min(filteredCount, safeCurrentPage * pageSize);

  const paginatedFiles = useMemo(() => {
    const start = (safeCurrentPage - 1) * pageSize;
    return filteredFiles.slice(start, start + pageSize);
  }, [filteredFiles, safeCurrentPage, pageSize]);

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#1C040E] via-[#140209] to-[#0E0106] text-[#FFF5E4] pt-24 pb-16 selection:bg-[#C73659]/30 selection:text-white">
      {/* Top Fixed Admin Navigation */}
      <AdminNavbar />

      {/* Top Floating Notification (Auto-fades in 3-4 seconds) */}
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
                <strong>{cleanFileName(uploadSuccessDoc.document_name)}</strong> uploaded successfully!
              </span>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <div className="mx-auto max-w-[1450px] px-4 py-7 sm:px-6 lg:px-8 lg:py-9 space-y-8">
        {/* =========================================================
            1. WELCOME BANNER & REPOSITORY STORAGE METRICS
        ========================================================== */}
        <section id="admin-welcome">
          <CardGlare
            theme="dark"
            innerClassName="bg-[#240614]/95 p-6 sm:p-8 rounded-3xl flex flex-col justify-between gap-6 md:flex-row md:items-end border border-[#850E35]/40 shadow-xl"
            className="rounded-3xl border border-[#850E35]/40 shadow-[0_20px_50px_rgba(0,0,0,0.5)]"
          >
            <div>
              <h1 className="text-2xl sm:text-3xl lg:text-4xl font-extrabold tracking-tight text-white drop-shadow-sm">
                Welcome to SylloMetry Administration, {adminName}.
              </h1>

              <p className="mt-2 max-w-2xl text-xs sm:text-sm leading-relaxed text-[#FFBAC7]">
                Repository for industry curriculum datasets, qualification files, and competency benchmarks linked to national occupational standards.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <div className="px-4 py-2.5 rounded-xl bg-[#18030C] border border-[#850E35]/50 text-right min-w-[110px]">
                <p className="text-[10px] uppercase font-bold tracking-wider text-[#FFA8B8]">
                  Stored Files
                </p>
                <p className="text-xl text-center font-extrabold text-white">
                  {totalCount}
                </p>
              </div>

              <div className="px-4 py-2.5 rounded-xl bg-[#18030C] border border-[#850E35]/50 text-right min-w-[120px]">
                <p className="text-[10px] uppercase font-bold tracking-wider text-[#FFA8B8]">
                  Storage Used
                </p>
                <p className="text-xl text-center font-extrabold text-[#FFA8B8]">
                  {(totalSizeBytes / (1024 * 1024)).toFixed(2)} MB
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
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  disabled={isUploading}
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

            {/* Hidden native input with multiple attribute */}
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
                    or drag and drop your PDFs here
                  </p>
                  <p className="text-xs text-[#FFBAC7]/70">
                    Supports official PDF documents up to 5 MB per file (application/pdf)
                  </p>
                </div>

                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-[#240614] border border-[#850E35]/40 text-[11px] font-medium text-[#FFBAC7]">
                  <span>Target Category:</span>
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
                    <div
                      className="absolute inset-y-0 left-0 bg-[#850E35]/20 transition-all duration-150 ease-out pointer-events-none rounded-xl"
                      style={{ width: `${uploadProgress}%` }}
                    />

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
                          {selectedFiles[0].status === 'error' && selectedFiles[0].error && (
                            <p className="text-[10px] text-rose-300 font-mono mt-0.5 truncate" title={selectedFiles[0].error}>
                              {selectedFiles[0].error}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        {isUploading ? (
                          <div className="flex items-center gap-2 text-xs font-semibold text-[#FFA8B8]">
                            <Loader2 size={14} className="animate-spin text-[#E36A6A]" />
                            <span>{uploadProgress}%</span>
                          </div>
                        ) : selectedFiles[0].status === 'success' ? (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-950/60 text-emerald-300 border border-emerald-500/40 text-xs font-bold">
                            <CheckCircle2 size={13} className="text-emerald-400" />
                            <span>Uploaded</span>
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

                        <button
                          type="button"
                          onClick={() => handleRemoveFile(selectedFiles[0].id)}
                          disabled={isUploading}
                          className="rounded-lg p-1.5 text-[#FFBAC7]/60 hover:bg-[#36081B] hover:text-rose-300 transition-colors cursor-pointer disabled:opacity-50"
                          title="Remove selected file"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>

                    {isUploading && (
                      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[#100108]">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-[#850E35] via-[#C73659] to-[#E36A6A] transition-all duration-150 ease-out"
                          style={{ width: `${uploadProgress}%` }}
                        />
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
                            <span>Uploading documents to Supabase Storage...</span>
                          </span>
                          <span>{uploadProgress}%</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#100108]">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-[#850E35] via-[#C73659] to-[#E36A6A] transition-all duration-150 ease-out"
                            style={{ width: `${uploadProgress}%` }}
                          />
                        </div>
                      </div>
                    )}

                    <div className="max-h-72 overflow-y-auto space-y-2.5 pr-1">
                      {selectedFiles.map((item) => (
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
                                {item.status === 'error' && item.error && (
                                  <p className="text-[10px] text-rose-300 font-mono mt-0.5 truncate" title={item.error}>
                                    {item.error}
                                  </p>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-2.5 shrink-0">
                              {item.status === 'uploading' && (
                                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#FFA8B8]">
                                  <Loader2 size={13} className="animate-spin text-[#E36A6A]" />
                                  <span className="hidden sm:inline">Uploading</span>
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
                              {item.status === 'error' && (
                                <div className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-950/60 text-rose-300 border border-rose-500/40 text-xs font-bold">
                                  <AlertCircle size={13} className="text-rose-400" />
                                  <span>Failed</span>
                                </div>
                              )}

                              {!isUploading && (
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
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Card Action & Summary Footer */}
                {(() => {
                  const pendingItems = selectedFiles.filter((f) => f.status !== 'success');
                  const failedItems = selectedFiles.filter((f) => f.status === 'error');
                  const totalPendingBytes = pendingItems.reduce((acc, f) => acc + f.size, 0);

                  return (
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-3 border-t border-[#850E35]/30 animate-in fade-in duration-200">
                      <div className="flex items-center gap-2 text-xs text-[#FFBAC7]">
                        <span className="flex h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                        <span>
                          Ready to store{' '}
                          {pendingItems.length > 1 ? `${pendingItems.length} documents` : selectedFiles.length === 1 ? `in ${selectedCategory}` : `${pendingItems.length} document`}{' '}
                          in {CATEGORY_LABELS[selectedCategory]} ({getReadableFileSize(totalPendingBytes)})
                        </span>
                      </div>

                      <div className="flex items-center gap-2.5">
                        <Button2
                          variant="secondary"
                          onClick={handleClearSelection}
                          disabled={isUploading}
                          className="px-4 py-2 text-xs font-semibold text-[#FFBAC7] hover:text-white bg-[#18030C] hover:bg-[#2C0615] border border-[#850E35]/40 rounded-xl"
                        >
                          <span>Cancel</span>
                        </Button2>

                        <button
                          type="button"
                          onClick={handleUploadSubmit}
                          disabled={isUploading || pendingItems.length === 0}
                          className="flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#850E35] via-[#A81546] to-[#850E35] hover:brightness-110 px-6 py-2.5 text-xs sm:text-sm font-bold text-white shadow-lg shadow-[#850E35]/30 transition-all active:scale-95 disabled:opacity-60 cursor-pointer"
                        >
                          {isUploading ? (
                            <>
                              <Loader2 size={15} className="animate-spin text-white" />
                              <span>Uploading to Storage...</span>
                            </>
                          ) : failedItems.length > 0 ? (
                            <>
                              <UploadCloud size={15} />
                              <span>Retry Failed ({failedItems.length})</span>
                            </>
                          ) : (
                            <>
                              <UploadCloud size={15} />
                              <span>
                                Upload & Store in Bucket {selectedFiles.length > 1 ? `(${selectedFiles.length})` : ''}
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
            3. STORED FILES LIST & ACTIONS
        ========================================================== */}
        <section id="admin-stored-files">
          <div className="rounded-3xl border border-[#850E35]/40 bg-[#240614]/95 p-6 sm:p-8 shadow-xl backdrop-blur-md">
            {/* Top Toolbar: Title, Category Filter & Refresh */}
            <div className="mb-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2 drop-shadow-sm">
                  <FileText size={18} className="text-[#C73659]" />
                  <span>Stored Industry PDF Files</span>
                </h3>
                <p className="text-xs text-[#FFBAC7] mt-0.5">
                  Review original curriculum PDFs. Register files to link them with occupational benchmarks.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {/* Category Filter Pills */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
                  <button
                    type="button"
                    onClick={() => {
                      setCategoryFilter('');
                      setCurrentPage(1);
                    }}
                    className={cn(
                      'px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap',
                      categoryFilter === ''
                        ? 'bg-[#850E35] text-white shadow-md shadow-[#850E35]/30'
                        : 'bg-[#18030C] text-[#FFBAC7]/70 hover:text-white hover:bg-[#250514] border border-[#850E35]/40'
                    )}
                  >
                    All Categories
                  </button>
                  {ALLOWED_INDUSTRY_CATEGORIES.map((cat) => (
                    <button
                      key={cat.value}
                      type="button"
                      onClick={() => {
                        setCategoryFilter(cat.value);
                        setCurrentPage(1);
                      }}
                      className={cn(
                        'px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap',
                        categoryFilter === cat.value
                          ? 'bg-[#850E35] text-white shadow-md shadow-[#850E35]/30'
                          : 'bg-[#18030C] text-[#FFBAC7]/70 hover:text-white hover:bg-[#250514] border border-[#850E35]/40'
                      )}
                    >
                      {cat.label}
                    </button>
                  ))}


                {/* Refresh Button */}
                <Button2
                  type="button"
                  onClick={fetchFiles}
                  disabled={isLoadingFiles}
                  className="p-2 rounded-xl bg-[#18030C] border border-[#850E35]/40 text-[#FFA8B8] hover:text-white hover:bg-[#290516] transition-colors cursor-pointer disabled:opacity-50"
                  title="Refresh files from storage"
                >
                  <RefreshCw size={15} className={cn(isLoadingFiles && 'animate-spin')} />
                </Button2>
                </div>
              </div>
            </div>

            {/* Table or Empty State */}
            {isLoadingFiles ? (
              <div className="rounded-2xl border border-dashed border-[#850E35]/35 bg-[#18030C]/50 p-12 text-center space-y-3">
                <Loader2 size={28} className="mx-auto text-[#C73659] animate-spin" />
                <p className="text-xs text-[#FFBAC7]">Loading files from Supabase Storage...</p>
              </div>
            ) : filteredCount === 0 ? (
              <div className="rounded-2xl border border-dashed border-[#850E35]/35 bg-[#18030C]/50 p-10 text-center space-y-2">
                <FileText size={32} className="mx-auto text-[#850E35]/70" />
                <p className="text-sm font-semibold text-white">No industry files found</p>
                <p className="text-xs text-[#FFBAC7]/70 max-w-md mx-auto">
                  {categoryFilter
                    ? `No documents have been uploaded under the '${CATEGORY_LABELS[categoryFilter] || categoryFilter}' category yet.`
                    : 'Upload a PDF file using the form above to store it in the private bucket.'}
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#850E35]/30 text-[#FFA8B8] uppercase tracking-wider text-[10px]">
                      <th className="pb-3 font-bold pl-2">Document Name</th>
                      <th className="pb-3 font-bold">Category</th>
                      <th className="pb-3 font-bold">Size</th>
                      <th className="pb-3 font-bold">Uploaded Date</th>
                      <th className="pb-3 font-bold text-right pr-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#850E35]/20">
                    {paginatedFiles.map((file) => {
                      const isDownloadingThis = downloadingPath === file.storage_path;
                      const registeredDoc = registeredDocMap.get(file.storage_path);
                      const formattedDate = file.upload_date
                        ? new Date(file.upload_date).toLocaleDateString(undefined, {
                            year: 'numeric',
                            month: 'short',
                            day: 'numeric',
                          }) +
                          ' ' +
                          new Date(file.upload_date).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })
                        : 'Unknown';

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

                          {/* Category Badge */}
                          <td className="py-3.5 text-[#FFBAC7] font-medium whitespace-nowrap">
                              {CATEGORY_LABELS[file.category] || file.category}
                          </td>

                          {/* Size */}
                          <td className="py-3.5 text-[#FFBAC7] font-medium whitespace-nowrap">
                            {getReadableFileSize(file.size_bytes)}
                          </td>

                          {/* Upload Date */}
                          <td className="py-3.5 text-[#FFBAC7]/70 text-[11px] font-mono whitespace-nowrap">
                            {formattedDate}
                          </td>

                          {/* Actions: Extract Skills & Download */}
                          <td className="py-3.5 text-right pr-2 whitespace-nowrap">
                            <div className="inline-flex items-center gap-2 justify-end">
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

            {/* Pagination Controls */}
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
                  {categoryFilter ? 'filtered documents' : 'documents'}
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
          </div>
        </section>
      </div>

      {/* =========================================================
          4. EXTRACT SKILLS MODAL
      ========================================================== */}
      {docToExtractSkills && (
        <ExtractSkillsModal
          doc={docToExtractSkills}
          document={docToExtractSkills}
          isOpen={Boolean(docToExtractSkills)}
          onClose={() => setDocToExtractSkills(null)}
          onSuccess={() => fetchRegisteredDocs()}
        />
      )}
    </div>
  );
}
