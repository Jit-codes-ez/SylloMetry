import { supabase } from "@/lib/supabaseClient";

const API_BASE = import.meta.env.VITE_API_URL || "";

/**
 * Custom error class capturing HTTP status code and response payload.
 */
export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

/**
 * Maps FastAPI / HTTP error payloads to safe, user-facing messages.
 */
function resolveApiErrorMessage(status, data, statusText) {
  if (typeof data === "object" && data !== null) {
    if (typeof data.detail === "string" && data.detail.trim()) {
      return data.detail;
    }
    if (Array.isArray(data.detail) && data.detail.length > 0) {
      const msgs = data.detail
        .map((item) => (typeof item?.msg === "string" ? item.msg : null))
        .filter(Boolean);
      if (msgs.length > 0) {
        return msgs.join("; ");
      }
    }
    if (typeof data.message === "string" && data.message.trim()) {
      return data.message;
    }
  }

  switch (status) {
    case 401:
      return "Your session has expired or is invalid. Please sign in again.";
    case 403:
      return "You do not have permission to perform this action.";
    case 404:
      return "The requested academic document could not be found.";
    case 413:
      return "The uploaded PDF exceeds the maximum allowed 5 MB file size.";
    case 415:
      return "Unsupported file type. Only PDF documents are allowed.";
    case 422:
      return "Invalid request data. Please verify your PDF file and try again.";
    default:
      if (status >= 500) {
        return "A server error occurred while processing your request. Please try again later.";
      }
      return statusText || `Request failed with status ${status}`;
  }
}

/**
 * Retrieves the active Supabase JWT access token.
 * 1. Queries Supabase client's active session.
 * 2. Falls back to localStorage if available.
 */
export async function getAccessToken() {
  try {
    const {
      data: { session },
      error,
    } = await supabase.auth.getSession();

    if (!error && session?.access_token) {
      return session.access_token;
    }
  } catch (err) {
    console.warn("Could not retrieve session from Supabase client:", err);
  }

  return localStorage.getItem("supabase_token") || null;
}

/**
 * Authenticated Fetch Wrapper
 *
 * Automatically resolves API base URL and injects the active Supabase JWT Bearer token
 * into the Authorization header of outbound HTTP requests.
 *
 * @param {string} endpoint - API path (e.g. '/api/academic/documents' or full URL)
 * @param {RequestInit} [options={}] - Custom fetch options
 * @returns {Promise<any>}
 */
export async function fetchWithAuth(endpoint, options = {}) {
  const { headers = {}, body, ...customConfig } = options;

  // 1. Retrieve active JWT access token
  const token = await getAccessToken();

  // 2. Prepare headers
  const requestHeaders = new Headers(headers);

  if (token && !requestHeaders.has("Authorization")) {
    requestHeaders.set("Authorization", `Bearer ${token}`);
  }

  // Automatically set Content-Type to application/json for object bodies (unless FormData)
  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  if (body && !isFormData && !requestHeaders.has("Content-Type")) {
    requestHeaders.set("Content-Type", "application/json");
  }

  const serializedBody =
    body && !isFormData && typeof body === "object"
      ? JSON.stringify(body)
      : body;

  const config = {
    ...customConfig,
    headers: requestHeaders,
    body: serializedBody,
  };

  const url =
    endpoint.startsWith("http://") || endpoint.startsWith("https://")
      ? endpoint
      : `${API_BASE}${endpoint}`;

  // 3. Dispatch request
  const response = await fetch(url, config);

  // 4. Handle 401 Unauthorized
  if (response.status === 401) {
    console.warn("API returned 401 Unauthorized. Access token may be expired or invalid.");
  }

  // 5. Parse response content
  const contentType = response.headers.get("content-type");
  let data;

  if (contentType && contentType.includes("application/json")) {
    data = await response.json().catch(() => null);
  } else {
    data = await response.text().catch(() => null);
  }

  if (!response.ok) {
    const errorMsg = resolveApiErrorMessage(response.status, data, response.statusText);
    throw new ApiError(errorMsg, response.status, data);
  }

  return data;
}

/**
 * Convenient HTTP verb helpers
 */
export const apiClient = {
  get: (endpoint, options = {}) => fetchWithAuth(endpoint, { ...options, method: "GET" }),
  post: (endpoint, body, options = {}) => fetchWithAuth(endpoint, { ...options, method: "POST", body }),
  put: (endpoint, body, options = {}) => fetchWithAuth(endpoint, { ...options, method: "PUT", body }),
  patch: (endpoint, body, options = {}) => fetchWithAuth(endpoint, { ...options, method: "PATCH", body }),
  delete: (endpoint, options = {}) => fetchWithAuth(endpoint, { ...options, method: "DELETE" }),
};

/**
 * Academic Syllabus Document API helpers
 */

/**
 * Uploads an academic syllabus PDF via XMLHttpRequest so callers receive
 * real byte-level upload progress and separate server-processing transition.
 *
 * @param {File} file
 * @param {Object} [options={}]
 * @param {(info: { phase: 'uploading' | 'processing', loaded: number, total: number, percent: number | null }) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<any>}
 */
export async function uploadAcademicDocument(file, { onProgress, signal } = {}) {
  const token = await getAccessToken();

  if (signal?.aborted) {
    const abortErr = new ApiError("Upload was cancelled.", 0, { aborted: true });
    abortErr.isAborted = true;
    throw abortErr;
  }

  const formData = new FormData();
  formData.append("file", file);

  const url = `${API_BASE}/api/academic/documents`;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      if (signal && onAbortSignal) {
        signal.removeEventListener("abort", onAbortSignal);
      }
      xhr.upload.onprogress = null;
      xhr.upload.onload = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
    };

    const onAbortSignal = () => {
      if (!settled) {
        xhr.abort();
      }
    };

    if (signal) {
      signal.addEventListener("abort", onAbortSignal, { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (settled) return;
      if (!event.lengthComputable || !event.total || event.total <= 0) {
        return;
      }

      const rawPercent = Math.round((event.loaded / event.total) * 100);
      const percent = Math.max(0, Math.min(100, rawPercent));

      if (event.loaded >= event.total || percent >= 100) {
        onProgress?.({
          phase: "processing",
          loaded: event.loaded,
          total: event.total,
          percent: null,
        });
      } else {
        onProgress?.({
          phase: "uploading",
          loaded: event.loaded,
          total: event.total,
          percent,
        });
      }
    };

    xhr.upload.onload = () => {
      if (settled) return;
      onProgress?.({
        phase: "processing",
        loaded: file?.size || 0,
        total: file?.size || 0,
        percent: null,
      });
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();

      if (xhr.status === 401) {
        console.warn("API returned 401 Unauthorized. Access token may be expired or invalid.");
      }

      const contentType = xhr.getResponseHeader("content-type") || "";
      let data;

      if (contentType.includes("application/json")) {
        try {
          data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          data = null;
        }
      } else {
        data = xhr.responseText || null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }

      const errorMsg = resolveApiErrorMessage(xhr.status, data, xhr.statusText);
      reject(new ApiError(errorMsg, xhr.status, data));
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new ApiError(
          "Network error while uploading the PDF. Please check your connection and try again.",
          0,
          null
        )
      );
    };

    xhr.ontimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ApiError("Upload request timed out. Please try again.", 408, null));
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const abortErr = new ApiError("Upload was cancelled.", 0, { aborted: true });
      abortErr.isAborted = true;
      reject(abortErr);
    };

    xhr.open("POST", url);

    if (token) {
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    }

    xhr.send(formData);
  });
}

export async function listAcademicDocuments({ limit = 5, offset = 0 } = {}, options = {}) {
  const params = new URLSearchParams();
  if (limit !== null && limit !== undefined) {
    params.append("limit", String(limit));
  }
  if (offset > 0) {
    params.append("offset", String(offset));
  }
  const qs = params.toString();
  const path = qs ? `/api/academic/documents?${qs}` : "/api/academic/documents";
  return apiClient.get(path, options);
}

export async function getAcademicDocument(documentId, options = {}) {
  return apiClient.get(`/api/academic/documents/${encodeURIComponent(documentId)}`, options);
}

export async function deleteAcademicDocument(documentId, options = {}) {
  return apiClient.delete(`/api/academic/documents/${encodeURIComponent(documentId)}`, options);
}

export async function startAcademicAnalysis(documentId, options = {}) {
  return apiClient.post(
    `/api/academic/documents/${encodeURIComponent(documentId)}/analyze`,
    undefined,
    options
  );
}

export async function getAcademicAnalysisStatus(documentId, options = {}) {
  return apiClient.get(
    `/api/academic/documents/${encodeURIComponent(documentId)}/analysis-status`,
    options
  );
}

export async function cancelAcademicAnalysis(jobId, options = {}) {
  return apiClient.post(
    `/api/academic/analysis-jobs/${encodeURIComponent(jobId)}/cancel`,
    undefined,
    options
  );
}

export async function getAcademicReview(documentId, options = {}) {
  return apiClient.get(
    `/api/academic/documents/${encodeURIComponent(documentId)}/review`,
    options
  );
}

export async function removeAcademicReviewItem(documentId, tempId, options = {}) {
  return apiClient.delete(
    `/api/academic/documents/${encodeURIComponent(documentId)}/review/items/${encodeURIComponent(tempId)}`,
    options
  );
}

export async function approveAcademicSkills(documentId, options = {}) {
  return apiClient.post(
    `/api/academic/documents/${encodeURIComponent(documentId)}/approve`,
    undefined,
    options
  );
}

export async function getAcademicEvidence(documentId, { limit, offset = 0 } = {}, options = {}) {
  const params = new URLSearchParams();
  if (limit !== null && limit !== undefined) {
    params.append("limit", String(limit));
  }
  if (offset > 0) {
    params.append("offset", String(offset));
  }
  const qs = params.toString();
  const basePath = `/api/academic/documents/${encodeURIComponent(documentId)}/evidence`;
  const path = qs ? `${basePath}?${qs}` : basePath;
  return apiClient.get(path, options);
}

export default apiClient;

