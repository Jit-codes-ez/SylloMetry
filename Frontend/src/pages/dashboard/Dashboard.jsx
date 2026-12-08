import React, { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@/context/AuthContext";
import {
  AlertTriangle,
  BarChart3,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import FileUpload, { getReadableFileSize } from "@/components/FileUpload";
import { DashboardSkeleton } from "@/components/ClassicSkeleton";
import { motion, AnimatePresence } from "motion/react";
import CardGlare from "@/components/CardGlare";
import {
  uploadAcademicDocument,
  listAcademicDocuments,
  deleteAcademicDocument,
} from "@/lib/apiClient";

const PAGE_SIZE = 5;
const LEGACY_CURRICULUM_STORAGE_KEY = "syllometry_curriculum_state";

function formatUploadedDate(isoString) {
  if (!isoString) return "—";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function Dashboard({ isLoading = false }) {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [documents, setDocuments] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [offset, setOffset] = useState(0);
  const [isLoadingDocs, setIsLoadingDocs] = useState(true);
  const [docsError, setDocsError] = useState(null);

  const [topNotification, setTopNotification] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [deleteError, setDeleteError] = useState(null);

  const [analysisTargetDoc, setAnalysisTargetDoc] = useState(null);
  const [isWarningModalOpen, setIsWarningModalOpen] = useState(false);
  const isUploadingRef = useRef(false);
  const notificationIdRef = useRef(0);

  // Auto-dismiss top success notification after 3.5 seconds (matching AdminDashboard)
  useEffect(() => {
    if (!topNotification) return;
    const timer = setTimeout(() => {
      setTopNotification(null);
    }, 3500);
    return () => clearTimeout(timer);
  }, [topNotification]);

  const handleAuthFailure = useCallback(
    async (err) => {
      if (err?.status === 401) {
        try {
          await signOut();
        } catch {
          // Ignore signOut cleanup errors on expired session
        }
        navigate("/signin", { replace: true });
        return true;
      }
      return false;
    },
    [navigate, signOut]
  );

  const fetchDocuments = useCallback(
    async (nextOffset = 0) => {
      setIsLoadingDocs(true);
      setDocsError(null);
      try {
        const res = await listAcademicDocuments({ limit: PAGE_SIZE, offset: nextOffset });
        const items = Array.isArray(res?.documents) ? res.documents : [];
        const total = typeof res?.total_count === "number" ? res.total_count : items.length;
        setDocuments(items);
        setTotalCount(total);
        setOffset(nextOffset);
      } catch (err) {
        if (await handleAuthFailure(err)) return;
        setDocsError(err?.message || "Failed to load uploaded academic documents.");
      } finally {
        setIsLoadingDocs(false);
      }
    },
    [handleAuthFailure]
  );

  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_CURRICULUM_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
    const timerId = Promise.resolve().then(() => fetchDocuments(0));
    void timerId;
  }, [fetchDocuments]);

  // Handle ?new=true and ?warn=no_curriculum query params
  useEffect(() => {
    const isNew = searchParams.get("new") === "true";
    const isWarn = searchParams.get("warn") === "no_curriculum";
    if (!isNew && !isWarn) return;

    Promise.resolve().then(() => {
      if (isNew) {
        setAnalysisTargetDoc(null);
        setTopNotification(null);
      } else if (isWarn) {
        setIsWarningModalOpen(true);
      }
      setSearchParams({}, { replace: true });
    });
  }, [searchParams, setSearchParams]);

  const handleUploadFile = async (file, uploadOptions = {}) => {
    if (isUploadingRef.current) {
      throw new Error("An upload is already in progress. Please wait.");
    }
    isUploadingRef.current = true;
    setTopNotification(null);
    setDeleteError(null);
    try {
      const res = await uploadAcademicDocument(file, uploadOptions);
      if (uploadOptions?.signal?.aborted) {
        return res;
      }
      const uploaded = res?.document;
      await fetchDocuments(0);
      if (uploaded) {
        notificationIdRef.current += 1;
        setTopNotification({
          id: notificationIdRef.current,
          message: "File uploaded successfully",
        });
      }
      return res;
    } catch (err) {
      if (!err?.isAborted) {
        await handleAuthFailure(err);
      }
      throw err;
    } finally {
      isUploadingRef.current = false;
    }
  };

  const handleConfirmDelete = async (documentId) => {
    if (!documentId || deletingId !== null) return;
    setDeletingId(documentId);
    setDeleteError(null);
    try {
      await deleteAcademicDocument(documentId);
      setConfirmDeleteId(null);
      if (analysisTargetDoc?.document_id === documentId) {
        setAnalysisTargetDoc(null);
      }
      const nextOffset = documents.length <= 1 && offset > 0 ? Math.max(0, offset - PAGE_SIZE) : offset;
      await fetchDocuments(nextOffset);
      notificationIdRef.current += 1;
      setTopNotification({
        id: notificationIdRef.current,
        message: "File deleted successfully",
      });
    } catch (err) {
      if (await handleAuthFailure(err)) return;
      setDeleteError(err?.message || "Failed to delete document.");
    } finally {
      setDeletingId(null);
    }
  };

  const handleAnalyzeCurriculum = (doc) => {
    if (!doc?.document_id || deletingId === doc.document_id) return;
    setAnalysisTargetDoc(doc);
  };

  const isDocumentAnalysisComplete = (doc) =>
    Boolean(
      doc?.analysis_status === "completed" ||
        doc?.is_analyzed === true ||
        doc?.analysis_complete === true
    );

  const handleOpenAnalytics = (doc) => {
    if (!doc?.document_id || deletingId === doc.document_id) return;
    if (!isDocumentAnalysisComplete(doc)) return;
    navigate(`/dashboard/analytics?documentId=${encodeURIComponent(doc.document_id)}`, {
      state: {
        documentId: doc.document_id,
        documentName: doc.document_name,
      },
    });
  };

  if (isLoading) {
    return <DashboardSkeleton theme="syllometry" shimmer={true} />;
  }

  const userName =
    user?.full_name?.split(" ")[0] ||
    user?.user_metadata?.full_name?.split(" ")[0] ||
    user?.email?.split("@")[0] ||
    "Scholar";

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const hasPrevious = offset > 0;
  const hasNext = offset + documents.length < totalCount;
  const rangeStart = totalCount === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + documents.length, totalCount);

  return (
    <div className="min-h-screen bg-[#FFFBF1] text-[#850E35] pt-24 pb-16">
      {/* Top Floating Notification (Matches AdminDashboard auto-dismiss pill) */}
      <AnimatePresence>
        {topNotification && (
          <div className="fixed top-24 inset-x-0 flex justify-center z-[100] pointer-events-none px-4">
            <motion.div
              key={topNotification.id}
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -20, scale: 0.95 }}
              transition={{ duration: 0.35, ease: "easeOut" }}
              role="status"
              aria-live="polite"
              className="flex items-center gap-2.5 px-5 py-2.5 rounded-full bg-emerald-950/95 border border-emerald-500/60 text-emerald-100 shadow-2xl backdrop-blur-md text-xs sm:text-sm font-semibold tracking-wide pointer-events-auto"
            >
              <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
              <span className="truncate max-w-sm sm:max-w-md">
                {topNotification.message}
              </span>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <div className="mx-auto max-w-[1450px] px-4 py-7 sm:px-6 lg:px-8 lg:py-9">

        {/* =========================================================
            WELCOME BANNER & QUICK ACTIONS
        ========================================================== */}
        <section id="dashboard-home" className="mb-8">
          <CardGlare className="flex flex-col justify-between gap-5 md:flex-row md:items-end border rounded-2xl border-[#850E35]/15 bg-white p-6 sm:p-8 shadow-sm">
            <div>
              <div className="mb-2 flex items-center gap-2">
              </div>
              <h1 className="text-3xl font-extrabold tracking-tight text-[#850E35] sm:text-4xl">
                Welcome to SylloMetry, {userName}.
              </h1>
              <p className="mt-2 max-w-xl text-xs sm:text-sm leading-relaxed text-[#850E35]/65">
                Upload your university curriculum PDF to store it in your workspace, inspect
                document metadata, and prepare it for skill gap analysis.
              </p>
            </div>
          </CardGlare>
        </section>

        {/* =========================================================
            CURRICULUM UPLOAD SECTION
        ========================================================== */}
        <section id="curriculum-upload" className="mb-8">
          <div className="rounded-3xl border border-[#850E35]/15 bg-white p-6 sm:p-8 shadow-sm">
            <div className="mb-6 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
              <div>
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#850E35] text-white shadow-xs">
                    <UploadCloud size={20} />
                  </div>
                  <div>
                    <h2 className="text-xl font-bold text-[#850E35]">
                      Upload Your Academic Curriculum
                    </h2>
                    <p className="mt-1 text-xs text-[#850E35]/60 max-w-2xl leading-relaxed">
                      Upload a university syllabus or course outline as a PDF (max 5MB, up to 80 pages).
                      Uploaded PDFs are saved securely to your account.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* File Upload Component */}
            <FileUpload
              hint="Supported format: PDF only (Max 5MB)"
              accept=".pdf,application/pdf"
              allowsMultiple={false}
              maxFiles={1}
              maxSize={5 * 1024 * 1024}
              clearOnUploadSuccess={true}
              onUploadFile={handleUploadFile}
            />
          </div>
        </section>

        {/* =========================================================
            SAVED ACADEMIC DOCUMENTS LIST
        ========================================================== */}
        <section id="academic-documents-list" className="mb-8">
          <div className="rounded-3xl border border-[#850E35]/15 bg-white p-6 sm:p-8 shadow-sm">
            <div className="mb-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-[#850E35]">
                  Saved Academic Documents
                </h2>
                <p className="mt-0.5 text-xs text-[#850E35]/60">
                  {totalCount > 0
                    ? `Showing ${rangeStart}–${rangeEnd} of ${totalCount} uploaded ${
                        totalCount === 1 ? "syllabus" : "syllabi"
                      }`
                    : "Your persisted syllabus PDFs will appear here."}
                </p>
              </div>

              <button
                type="button"
                onClick={() => fetchDocuments(offset)}
                disabled={isLoadingDocs}
                className="inline-flex items-center gap-1.5 self-start sm:self-auto rounded-xl border border-[#850E35]/20 bg-[#FFFBF1] px-3.5 py-2 text-xs font-semibold text-[#850E35] transition hover:bg-[#FFF5E4] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw size={13} className={isLoadingDocs ? "animate-spin" : ""} />
                <span>Refresh</span>
              </button>
            </div>

            {docsError && (
              <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50/70 px-4 py-3 text-xs font-medium text-red-700">
                <AlertTriangle size={15} className="shrink-0" />
                <span>{docsError}</span>
              </div>
            )}

            {deleteError && (
              <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50/70 px-4 py-3 text-xs font-medium text-red-700">
                <AlertTriangle size={15} className="shrink-0" />
                <span>{deleteError}</span>
              </div>
            )}

            {isLoadingDocs ? (
              <div className="flex items-center justify-center gap-2.5 py-10 text-xs font-semibold text-[#850E35]/70">
                <Loader2 size={18} className="animate-spin text-[#850E35]" />
                <span>Loading your academic documents...</span>
              </div>
            ) : documents.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[#850E35]/20 bg-[#FFFBF1]/60 px-6 py-10 text-center">
                <FileText size={26} className="mx-auto mb-2.5 text-[#850E35]/40" />
                <p className="text-sm font-semibold text-[#850E35]">
                  No academic syllabus uploaded yet
                </p>
                <p className="mt-1 text-xs text-[#850E35]/60">
                  Upload a PDF syllabus above to save it to your account.
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-[#850E35]/10 rounded-2xl border border-[#850E35]/12 overflow-hidden">
                {documents.map((doc) => {
                  const isConfirmingDelete = confirmDeleteId === doc.document_id;
                  const isDeleting = deletingId === doc.document_id;
                  const isAnalyzed = isDocumentAnalysisComplete(doc);

                  return (
                    <li
                      key={doc.document_id}
                      className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 bg-white transition-colors hover:bg-[#FFFBF1]/60"
                    >
                      <div className="flex flex-1 items-start gap-3 text-left min-w-0">
                        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#850E35]/15 bg-[#FFF5E4]/60 text-[#850E35]">
                          <FileText size={16} />
                        </div>

                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold text-[#1E040D]">
                            {doc.document_name}
                          </p>

                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#850E35]/70">
                            <span className="inline-flex items-center gap-1">
                              <Layers size={12} />
                              {typeof doc.page_count === "number"
                                ? `${doc.page_count} ${doc.page_count === 1 ? "page" : "pages"}`
                                : "Pages: —"}
                            </span>
                            <span>{getReadableFileSize(doc.file_size_bytes || 0)}</span>
                            <span className="inline-flex items-center gap-1">
                              <Calendar size={12} />
                              {formatUploadedDate(doc.created_at)}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                        {isConfirmingDelete ? (
                          <div className="flex items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-2.5 py-1.5">
                            <span className="text-[11px] font-semibold text-red-700 mr-1">
                              Delete?
                            </span>
                            <button
                              type="button"
                              onClick={() => handleConfirmDelete(doc.document_id)}
                              disabled={isDeleting}
                              className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                            >
                              {isDeleting && <Loader2 size={11} className="animate-spin" />}
                              <span>Confirm</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              disabled={isDeleting}
                              className="rounded-lg px-2 py-1 text-[11px] font-semibold text-[#850E35]/70 hover:bg-white cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => handleAnalyzeCurriculum(doc)}
                              disabled={deletingId !== null}
                              className="rounded-xl border border-transparent p-2 text-[#850E35]/50 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:opacity-40 cursor-pointer"
                              title={`Analyze ${doc.document_name}`}
                              aria-label={`Analyze ${doc.document_name}`}
                            >
                              <Play size={13} />
                            </button>

                            <button
                              type="button"
                              onClick={() => handleOpenAnalytics(doc)}
                              disabled={!isAnalyzed || deletingId !== null}
                              className="inline-flex items-center gap-1.5 rounded-xl border border-[#850E35]/20 bg-[#FFF5E4]/70 px-3.5 py-2 text-xs font-semibold text-[#850E35] transition hover:bg-[#FFF5E4] active:scale-[0.98] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                              title={
                                isAnalyzed
                                  ? `Analytics`
                                  : "Analyze this curriculum first to unlock analytics"
                              }
                              aria-label={`Analytics for ${doc.document_name}`}
                            >
                              <BarChart3 size={13} />
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setDeleteError(null);
                                setConfirmDeleteId(doc.document_id);
                              }}
                              disabled={deletingId !== null}
                              className="rounded-xl border border-transparent p-2 text-[#850E35]/50 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:opacity-40 cursor-pointer"
                              title={`Delete ${doc.document_name}`}
                              aria-label={`Delete ${doc.document_name}`}
                            >
                              <Trash2 size={15} />
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {/* Backend Pagination Controls */}
            {totalCount > 0 && (
              <div className="mt-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-4 border-t border-[#850E35]/10">
                <p className="text-xs font-medium text-[#850E35]/65">
                  Page {currentPage} of {totalPages}
                </p>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => fetchDocuments(Math.max(0, offset - PAGE_SIZE))}
                    disabled={!hasPrevious || isLoadingDocs}
                    className="inline-flex items-center gap-1 rounded-xl border border-[#850E35]/20 bg-white px-3.5 py-2 text-xs font-semibold text-[#850E35] transition hover:bg-[#FFF5E4] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronLeft size={14} />
                    <span>Previous</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => fetchDocuments(offset + PAGE_SIZE)}
                    disabled={!hasNext || isLoadingDocs}
                    className="inline-flex items-center gap-1 rounded-xl border border-[#850E35]/20 bg-white px-3.5 py-2 text-xs font-semibold text-[#850E35] transition hover:bg-[#FFF5E4] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <span>Next</span>
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

      </div>

      {/* =========================================================
          ANALYSIS STAGE NOTICE MODAL (Real Analysis Pending Next Stage)
      ========================================================== */}
      <AnimatePresence>
        {analysisTargetDoc && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setAnalysisTargetDoc(null)}
              className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            />

            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.2 }}
              className="relative w-full max-w-md rounded-3xl bg-white p-6 sm:p-8 shadow-2xl border border-[#850E35]/15 z-10 overflow-hidden text-center"
            >
              <button
                type="button"
                onClick={() => setAnalysisTargetDoc(null)}
                className="absolute right-5 top-5 p-1.5 rounded-xl text-[#850E35]/60 hover:text-[#850E35] hover:bg-[#FFF5E4] transition-colors cursor-pointer"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>

              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#FFF5E4] border border-[#850E35]/15 text-[#850E35] shadow-xs">
                <Sparkles size={26} />
              </div>

              <h3 className="text-xl font-bold tracking-tight text-[#850E35]">
                Document Ready for Analysis
              </h3>

              <p className="mt-2 text-xs sm:text-sm text-[#850E35]/75 leading-relaxed">
                <strong>{analysisTargetDoc.document_name}</strong> (Document ID #{analysisTargetDoc.document_id}
                {typeof analysisTargetDoc.page_count === "number" ? `, ${analysisTargetDoc.page_count} pages` : ""})
                is saved in your account. Automated syllabus skill extraction and benchmarking
                will be connected in the next implementation stage.
              </p>

              <button
                type="button"
                onClick={() => setAnalysisTargetDoc(null)}
                className="mt-6 w-full rounded-xl bg-[#850E35] py-3 text-xs font-bold text-white shadow-sm hover:bg-[#6e092c] transition-colors cursor-pointer"
              >
                Close
              </button>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* =========================================================
          WARNING MODAL: Curriculum Analysis Required
      ========================================================== */}
      <AnimatePresence>
        {isWarningModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsWarningModalOpen(false)}
              className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            />

            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.2 }}
              className="relative w-full max-w-md rounded-3xl bg-white p-6 sm:p-8 shadow-2xl border border-[#850E35]/15 z-10 overflow-hidden text-center"
            >
              <button
                type="button"
                onClick={() => setIsWarningModalOpen(false)}
                className="absolute right-5 top-5 p-1.5 rounded-xl text-[#850E35]/60 hover:text-[#850E35] hover:bg-[#FFF5E4] transition-colors cursor-pointer"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>

              <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-50 border border-amber-200 text-amber-600 shadow-xs">
                <AlertTriangle size={32} />
              </div>

              <h3 className="text-xl font-bold tracking-tight text-[#850E35]">
                Curriculum Analysis Required
              </h3>

              <p className="mt-2 text-xs sm:text-sm text-[#850E35]/70 leading-relaxed max-w-sm mx-auto">
                Analytics are only available after uploading and analyzing your academic syllabus PDF.
              </p>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
