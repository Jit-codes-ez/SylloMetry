/**
 * File Name - AdminAuth.js
 * SylloMetry Administration Authentication & Document Management Client
 * Connects frontend Admin Portal to FastAPI backend (/api/admin)
 */

const API_BASE = import.meta.env.VITE_API_URL || '';

export const ADMIN_TOKEN_KEY = 'syllo_admin_token';
export const ADMIN_REFRESH_TOKEN_KEY = 'syllo_admin_refresh_token';
export const ADMIN_USER_KEY = 'syllo_admin';

/**
 * 1. Request an admin email OTP verification code.
 * POST /api/admin/auth/otp/send
 */
export async function sendAdminLoginOtp(email) {
  const response = await fetch(`${API_BASE}/api/admin/auth/otp/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim().toLowerCase() }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to send admin verification code.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 2. Verify admin 6-digit OTP code.
 * POST /api/admin/auth/otp/verify
 */
export async function verifyAdminLoginOtp(email, token) {
  const response = await fetch(`${API_BASE}/api/admin/auth/otp/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim().toLowerCase(),
      token: token.trim(),
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Invalid or expired verification code.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 3. Log in admin with verified email and password.
 * POST /api/admin/auth/login
 */
export async function loginAdminWithPassword({ email, password, remember }) {
  const response = await fetch(`${API_BASE}/api/admin/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim().toLowerCase(),
      password,
      remember: Boolean(remember),
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Admin authentication failed. Please verify your credentials.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 4. Fetch current admin profile from token.
 * GET /api/admin/auth/me
 */
export async function getCurrentAdmin(token) {
  const accessToken = token || localStorage.getItem(ADMIN_TOKEN_KEY);
  if (!accessToken) return null;

  try {
    const response = await fetch(`${API_BASE}/api/admin/auth/me`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      return null;
    }

    const data = await response.json().catch(() => ({}));
    return data.admin || null;
  } catch {
    return null;
  }
}

/**
 * 5. Sign out the administrator.
 * POST /api/admin/auth/logout
 */
export async function logoutAdminApi() {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  try {
    if (accessToken) {
      await fetch(`${API_BASE}/api/admin/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });
    }
  } catch {
    // Ignore network errors on logout
  } finally {
    localStorage.removeItem(ADMIN_TOKEN_KEY);
    localStorage.removeItem(ADMIN_REFRESH_TOKEN_KEY);
    localStorage.removeItem(ADMIN_USER_KEY);
  }
}

/**
 * 6. Upload a PDF document for administrative ingestion pipeline.
 * POST /api/admin/documents/upload
 */
export async function uploadAdminPdf(file) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const formData = new FormData();
  formData.append('file', file);

  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/documents/upload`, {
    method: 'POST',
    headers,
    body: formData,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to upload PDF document.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 7. List documents queued or ingested by admin.
 * GET /api/admin/documents
 */
export async function getAdminDocuments() {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  try {
    const response = await fetch(`${API_BASE}/api/admin/documents`, {
      headers,
    });

    if (!response.ok) {
      return [];
    }

    const data = await response.json().catch(() => ({}));
    return data.documents || [];
  } catch {
    return [];
  }
}

/**
 * 8. Create a new administrator account.
 * POST /api/admin/create
 */
export async function createAdminAccount({ email, password }) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/create`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email: email.trim().toLowerCase(),
      password,
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to create new administrator.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 9. Change password for current administrator.
 * POST /api/admin/auth/change-password
 */
export async function changeAdminPassword({ current_password, new_password }) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/auth/change-password`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      current_password,
      new_password,
    }),
  });

  const data = await response.json().catch(() => ({}));

  return data;
}

/**
 * Categories allowlist for industry documents
 */
export const ALLOWED_INDUSTRY_CATEGORIES = [
  { value: 'qualification_file', label: 'Qualification File' },
  { value: 'job_description', label: 'Job Description' },
];

/**
 * 10. Upload industry PDF document to Supabase Storage.
 * POST /api/admin/industry-files
 */
export async function uploadIndustryFile(file, category) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const formData = new FormData();
  formData.append('file', file);
  formData.append('category', category);

  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/industry-files`, {
    method: 'POST',
    headers,
    body: formData,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to upload industry file.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 10B. Batch upload multiple industry PDF documents to Supabase Storage.
 * POST /api/admin/industry-files/batch
 */
export async function uploadIndustryFilesBatch(files, category) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file);
  }
  formData.append('category', category);

  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/industry-files/batch`, {
    method: 'POST',
    headers,
    body: formData,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to upload industry files batch.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 11. List stored industry PDF documents with optional category filtering and optional limit/offset.
 * GET /api/admin/industry-files
 */
export async function listIndustryFiles({ category = '', limit = null, offset = 0 } = {}) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const params = new URLSearchParams();
  if (category) params.append('category', category);
  if (limit !== null && limit !== undefined) {
    params.append('limit', String(limit));
  }
  if (offset) {
    params.append('offset', String(offset));
  }

  const queryString = params.toString();
  const url = queryString
    ? `${API_BASE}/api/admin/industry-files?${queryString}`
    : `${API_BASE}/api/admin/industry-files`;

  const response = await fetch(url, {
    headers,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to list industry files.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 12. Request a 60-second temporary signed download URL for an industry PDF.
 * GET /api/admin/industry-files/download
 */
export async function getIndustryFileDownloadUrl(storagePath) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const params = new URLSearchParams({ storage_path: storagePath });
  const response = await fetch(`${API_BASE}/api/admin/industry-files/download?${params.toString()}`, {
    headers,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to generate download URL.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data.signed_url;
}

/**
 * 13. Delete an industry PDF document from Supabase Storage.
 * DELETE /api/admin/industry-files
 */
export async function deleteIndustryFile(storagePath) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const params = new URLSearchParams({ storage_path: storagePath });
  const response = await fetch(`${API_BASE}/api/admin/industry-files?${params.toString()}`, {
    method: 'DELETE',
    headers,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to delete industry file.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 14. Get stored files not yet registered in industry_documents.
 * GET /api/admin/industry-documents/unregistered
 */
export async function getUnregisteredIndustryFiles() {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/industry-documents/unregistered`, {
    headers,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to fetch unregistered files.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return Array.isArray(data) ? data : [];
}

/**
 * 15. Register an uploaded storage PDF into industry_documents.
 * POST /api/admin/industry-documents
 */
export async function registerIndustryDocument({
  document_name,
  document_type,
  issuing_organization,
  source_url,
  published_date,
  storage_path,
}) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/industry-documents`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      document_name: document_name.trim(),
      document_type: document_type.trim(),
      issuing_organization: issuing_organization ? issuing_organization.trim() : null,
      source_url: source_url ? source_url.trim() : null,
      published_date: published_date ? published_date.trim() : null,
      storage_path: storage_path.trim(),
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to register industry document.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 16. Get all registered industry documents with linked occupations.
 * GET /api/admin/industry-documents
 */
export async function getRegisteredIndustryDocuments() {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/industry-documents`, {
    headers,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to fetch registered documents.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return Array.isArray(data) ? data : [];
}

/**
 * 17. Link an occupation to a registered industry document.
 * POST /api/admin/industry-documents/{document_id}/occupations
 */
export async function linkOccupationToDocument(documentId, {
  classification_system,
  classification_code,
  occupation_name,
  relationship_type,
}) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/industry-documents/${documentId}/occupations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      classification_system: classification_system.trim(),
      classification_code: classification_code.trim(),
      occupation_name: occupation_name.trim(),
      relationship_type: relationship_type.trim(),
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to link occupation.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 18. Unlink an occupation from a registered industry document.
 * DELETE /api/admin/industry-documents/{document_id}/occupations/{occupation_id}
 */
export async function unlinkOccupationFromDocument(documentId, occupationId, relationshipType = null) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const params = new URLSearchParams();
  if (relationshipType) {
    params.append('relationship_type', relationshipType);
  }

  const queryString = params.toString() ? `?${params.toString()}` : '';
  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/occupations/${occupationId}${queryString}`,
    {
      method: 'DELETE',
      headers,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to unlink occupation.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 19. Retrieve text preview and page statistics for an industry document.
 * GET /api/admin/industry-documents/{document_id}/text-preview
 */
export async function getDocumentTextPreview(documentId, page = null) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const queryString = page ? `?page=${page}` : '';
  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/text-preview${queryString}`,
    {
      headers,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to preview extracted text.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 16B. Fetch allowlisted AI extraction models (Gemini & Groq) from the backend.
 * @returns {Promise<{ success: boolean, models: Array<{ model_key: string, model_id: string, provider?: string, display_name: string, tag: string|null, description: string, is_enabled: boolean }> }>}
 */
export async function getGeminiModels() {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/gemini-models`, {
    headers,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to fetch AI models.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

export const getExtractionModels = getGeminiModels;

/**
 * 16. Start an LLM skill extraction background job with an admin-selected AI model.
 * @param {number} documentId
 * @param {boolean} [dryRun=false]
 * @param {string|null} [modelKey=null]
 * @returns {Promise<{ job_id: string, status: string, document_id: number, dry_run: boolean, message: string, selected_model?: string, model_key?: string, extraction_method?: string }>}
 */
export async function startSkillExtraction(documentId, dryRun = false, modelKey = null) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const queryParams = new URLSearchParams({ dry_run: Boolean(dryRun) });
  if (modelKey) {
    queryParams.append('model_key', modelKey);
  }

  const body = modelKey
    ? JSON.stringify({ model_key: modelKey, dry_run: Boolean(dryRun) })
    : JSON.stringify({ dry_run: Boolean(dryRun) });

  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/extract-skills?${queryParams.toString()}`,
    {
      method: 'POST',
      headers,
      body,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to start skill extraction.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 17. Poll the status and progress of a skill extraction job.
 * @param {string} jobId
 * @returns {Promise<{ job_id: string, status: 'running'|'done'|'failed', progress: Object, summary: Object, error: string }>}
 */
export async function getExtractionJobStatus(jobId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/extraction-jobs/${jobId}`, {
    headers,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to fetch extraction job status.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 18. Delete ONLY pending skill evidence rows for a document.
 * @param {number} documentId
 * @returns {Promise<{ success: boolean, message: string, deleted_count: number, document_id: number }>}
 */
export async function deletePendingEvidence(documentId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/pending-evidence`,
    {
      method: 'DELETE',
      headers,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to delete pending evidence.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}



/**
 * 19B. Retrieve complete page-wise extracted text and deterministic occupations (Part 3).
 * GET /api/admin/industry-documents/{document_id}/extraction-preview
 */
export async function getDocumentExtractionPreview(documentId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/extraction-preview`,
    {
      headers,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to extract text and occupations.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 19C. Atomically validate, upsert, and associate edited occupations (Part 3).
 * POST /api/admin/industry-documents/{document_id}/occupations/save-batch
 */
export async function saveDocumentOccupationsBatch(documentId, occupations) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/occupations/save-batch`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ occupations }),
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to save occupations.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 19D. Transactionally save administrator-reviewed skills and supporting evidence (Part 5).
 * POST /api/admin/industry-documents/{document_id}/save-skills
 * @param {number} documentId
 * @param {Array<Object>} skills
 * @returns {Promise<{ success: boolean, message: string, document_id: number, new_skills_created: number, reused_skills_count: number, evidence_inserted: number, duplicates_skipped: number }>}
 */
export async function saveDocumentSkills(documentId, skills) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/save-skills`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ skills }),
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to save skills and evidence.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 19E. Get extraction job & review session status for a document.
 * GET /api/admin/industry-documents/{document_id}/extraction-status
 */
export async function getDocumentExtractionStatus(documentId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/industry-documents/${documentId}/extraction-status`,
    {
      headers,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to fetch extraction status.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 20. Upload and register a Job Description PDF via the dedicated JD endpoint.
 * Employer Name and Job Title are extracted on the backend from the filename
 * convention: `Company Name--Job Title.pdf`.
 * POST /api/admin/job-descriptions
 */
export async function uploadJobDescription(file, confirmDuplicate = false) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const formData = new FormData();
  formData.append('file', file);
  formData.append('confirm_duplicate', String(Boolean(confirmDuplicate)));

  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${API_BASE}/api/admin/job-descriptions`, {
    method: 'POST',
    headers,
    body: formData,
  });

  const data = await response.json().catch(() => ({}));

  if (response.status === 409 && data?.duplicate_warning) {
    return {
      ...data,
      status: 409,
      duplicate_warning: true,
    };
  }

  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to upload job description.';
    const err = new Error(errorMsg);
    err.status = response.status;
    err.errorType = data.error_type || null;
    err.errorCode = data.error_code || null;
    err.data = data;
    throw err;
  }

  return data;
}

/**
 * 21. List Job Descriptions with pagination and optional search.
 * GET /api/admin/job-descriptions
 */
export async function listJobDescriptions({ page = 1, pageSize = 10, search = '' } = {}) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const params = new URLSearchParams({
    page: String(page),
    page_size: String(pageSize),
  });
  const trimmedSearch = (search || '').trim();
  if (trimmedSearch) {
    params.append('search', trimmedSearch);
  }

  const response = await fetch(`${API_BASE}/api/admin/job-descriptions?${params.toString()}`, {
    headers,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to list job descriptions.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 22. Request a 60-second temporary signed download URL for a Job Description PDF.
 * GET /api/admin/job-descriptions/{job_description_id}/download
 */
export async function getJobDescriptionDownloadUrl(jobDescriptionId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jobDescriptionId)}/download`,
    { headers }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to generate download URL.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data.signed_url;
}

/**
 * 23. Delete a Job Description record and its associated Storage object.
 * DELETE /api/admin/job-descriptions/{job_description_id}
 */
export async function deleteJobDescription(jobDescriptionId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jobDescriptionId)}`,
    {
      method: 'DELETE',
      headers,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to delete job description.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 24. Retrieve extracted page text and metadata for a Job Description PDF.
 * GET /api/admin/job-descriptions/{job_description_id}/text-preview
 */
export async function getJobDescriptionTextPreview(jdId, page = null) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const queryString = page ? `?page=${encodeURIComponent(page)}` : '';
  const response = await fetch(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jdId)}/text-preview${queryString}`,
    { headers }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to preview job description text.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 25. Start a background LLM skill extraction job for a Job Description PDF.
 * POST /api/admin/job-descriptions/{job_description_id}/extract-skills
 */
export async function startJobDescriptionSkillExtraction(jdId, dryRun = false, modelKey = null) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const queryParams = new URLSearchParams({ dry_run: String(Boolean(dryRun)) });
  if (modelKey) {
    queryParams.append('model_key', modelKey);
  }

  const body = modelKey
    ? JSON.stringify({ model_key: modelKey, dry_run: Boolean(dryRun) })
    : JSON.stringify({ dry_run: Boolean(dryRun) });

  const response = await fetch(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jdId)}/extract-skills?${queryParams.toString()}`,
    {
      method: 'POST',
      headers,
      body,
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to start job description skill extraction.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 26. Retrieve the latest extraction job status for a Job Description.
 * GET /api/admin/job-descriptions/{job_description_id}/extraction-status
 */
export async function getJobDescriptionExtractionStatus(jdId) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const response = await fetch(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jdId)}/extraction-status`,
    { headers }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorMsg = data.detail || data.message || 'Failed to fetch job description extraction status.';
    const err = new Error(errorMsg);
    err.status = response.status;
    throw err;
  }

  return data;
}

/**
 * 27. Save explicitly reviewed and approved Job Description skill decisions & evidence.
 * POST /api/admin/job-descriptions/{job_description_id}/save-skills
 * @param {number} jdId
 * @param {Array<Object>|Object} skillsOrPayload - Array of decision items or full { job_id, items } payload
 * @param {string|null} [jobId=null]
 * @returns {Promise<{ success: boolean, message: string, job_description_id: number, evidence_inserted: number, reused_skills_count: number, new_skills_created: number, duplicates_skipped: number, excluded_count: number, warnings: Array<string> }>}
 */
export async function saveJobDescriptionSkills(jdId, skillsOrPayload, jobId = null) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const requestBody = Array.isArray(skillsOrPayload)
    ? { job_id: jobId || null, items: skillsOrPayload }
    : {
        job_id: skillsOrPayload?.job_id ?? jobId ?? null,
        items: Array.isArray(skillsOrPayload?.items) ? skillsOrPayload.items : [],
      };

  const response = await fetch(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jdId)}/save-skills`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    let errorMsg = 'Failed to save job description skills and evidence.';
    if (Array.isArray(data?.detail)) {
      errorMsg = data.detail
        .map((entry) => entry?.msg || entry?.message || JSON.stringify(entry))
        .join('; ');
    } else if (typeof data?.detail === 'string' && data.detail.trim()) {
      errorMsg = data.detail;
    } else if (typeof data?.message === 'string' && data.message.trim()) {
      errorMsg = data.message;
    }
    const err = new Error(errorMsg);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

function buildSafeIngestionError(status, data, fallbackMessage) {
  if (status === 401 || status === 403) {
    const authErr = new Error('Your administrator session has expired or is unauthorized. Please sign in again.');
    authErr.status = status;
    return authErr;
  }

  let rawMsg = '';
  if (typeof data?.detail === 'string') {
    rawMsg = data.detail.trim();
  } else if (typeof data?.message === 'string') {
    rawMsg = data.message.trim();
  }

  // Never expose raw SQL errors, tracebacks, or multi-line backend internals to the UI
  const looksTechnical =
    !rawMsg ||
    rawMsg.includes('\n') ||
    /traceback|sqlstate|pg_|postgres|exception|stack|select |insert |delete /i.test(rawMsg);

  const err = new Error(looksTechnical ? fallbackMessage : rawMsg);
  err.status = status;
  return err;
}

async function runAdminIngestionRequest(url, fallbackMessage) {
  const accessToken = localStorage.getItem(ADMIN_TOKEN_KEY);
  const headers = {};
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  let response;
  try {
    response = await fetch(url, { method: 'POST', headers });
  } catch {
    const netErr = new Error('Network error while connecting to the server. Please check your connection and try again.');
    netErr.status = 0;
    throw netErr;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw buildSafeIngestionError(response.status, data, fallbackMessage);
  }

  return data;
}

/**
 * 28. Generate chunks, ONNX embeddings, and store a Qualification File in public.knowledge_base.
 * POST /api/admin/industry-documents/{document_id}/ingest?force=false
 */
export async function ingestQualificationFile(documentId, force = false) {
  const query = new URLSearchParams({ force: String(Boolean(force)) });
  return runAdminIngestionRequest(
    `${API_BASE}/api/admin/industry-documents/${encodeURIComponent(documentId)}/ingest?${query.toString()}`,
    'Chunk generation or storage failed for this qualification file. Please try again.'
  );
}

/**
 * 29. Generate chunks, ONNX embeddings, and store a Job Description in public.knowledge_base.
 * POST /api/admin/job-descriptions/{job_description_id}/ingest?force=false
 */
export async function ingestJobDescription(jobDescriptionId, force = false) {
  const query = new URLSearchParams({ force: String(Boolean(force)) });
  return runAdminIngestionRequest(
    `${API_BASE}/api/admin/job-descriptions/${encodeURIComponent(jobDescriptionId)}/ingest?${query.toString()}`,
    'Chunk generation or storage failed for this job description. Please try again.'
  );
}

