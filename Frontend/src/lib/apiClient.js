import { supabase } from "@/lib/supabaseClient";

const API_BASE = import.meta.env.VITE_API_URL || "";

/**
 * Custom error class capturing HTTP status code and response payload.
 */
export class ApiError extends Error {
  constructor(message, status, data, { isAuthTerminal = false, failedToken = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
    this.isAuthTerminal = Boolean(isAuthTerminal);
    this.failedToken = failedToken;
  }
}

function isTransientRefreshError(error) {
  if (!error) {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }
  const name = String(error?.name || "");
  if (name === "AuthRetryableFetchError" || name === "AbortError") {
    return true;
  }
  const status = typeof error?.status === "number" ? error.status : null;
  if (status === 0 || status === 429 || (status !== null && status >= 500)) {
    return true;
  }
  if (error instanceof TypeError) {
    return true;
  }
  const msg = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();
  if (code.includes("rate_limit")) {
    return true;
  }
  return /network|failed to fetch|fetch failed|timeout|timed out|too many|rate limit|temporarily|unavailable|econn|enotfound/.test(
    msg
  );
}

let inFlightRefreshPromise = null;

function createAbortError(message = "Request was cancelled.") {
  const abortErr = new ApiError(message, 0, { aborted: true });
  abortErr.isAborted = true;
  return abortErr;
}

function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function coordinateSessionRefresh(failedToken, signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  // 1. If Supabase already holds a newer access_token (from autoRefreshToken or another caller), use it directly.
  try {
    const { data, error } = await supabase.auth.getSession();
    if (!error && data?.session?.access_token && data.session.access_token !== failedToken) {
      return { outcome: "refreshed", token: data.session.access_token, session: data.session };
    }
  } catch {
    // Proceed to shared refreshSession() attempt
  }

  if (typeof supabase?.auth?.refreshSession !== "function") {
    return { outcome: "invalid_session", error: null };
  }

  if (!inFlightRefreshPromise) {
    inFlightRefreshPromise = (async () => {
      try {
        const { data, error } = await supabase.auth.refreshSession();
        if (!error && data?.session?.access_token) {
          try {
            if (typeof window !== "undefined" && window.localStorage) {
              localStorage.setItem("supabase_token", data.session.access_token);
              if (data.session.refresh_token) {
                localStorage.setItem("supabase_refresh_token", data.session.refresh_token);
              }
            }
          } catch {
            // Ignore storage write failure
          }
          return { outcome: "refreshed", token: data.session.access_token, session: data.session };
        }
        if (isTransientRefreshError(error)) {
          return { outcome: "transient_error", error };
        }
        return { outcome: "invalid_session", error };
      } catch (err) {
        if (isTransientRefreshError(err)) {
          return { outcome: "transient_error", error: err };
        }
        return { outcome: "invalid_session", error: err };
      } finally {
        inFlightRefreshPromise = null;
      }
    })();
  }

  return await awaitWithAbort(inFlightRefreshPromise, signal);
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
 * Retrieves the active Supabase JWT access token from the authoritative Supabase session.
 * Falls back to legacy `supabase_token` only when no Supabase session slot exists.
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

  try {
    if (
      typeof localStorage !== "undefined" &&
      !localStorage.getItem("supabase_auth_session")
    ) {
      return localStorage.getItem("supabase_token") || null;
    }
  } catch {
    // Ignore storage read error
  }

  return null;
}

/**
 * Authenticated Fetch Wrapper
 *
 * Automatically resolves API base URL, injects the active Supabase JWT Bearer token,
 * and coordinates a single-flight session refresh + single retry on HTTP 401.
 *
 * @param {string} endpoint - API path (e.g. '/api/academic/documents' or full URL)
 * @param {RequestInit} [options={}] - Custom fetch options
 * @returns {Promise<any>}
 */
export async function fetchWithAuth(endpoint, options = {}) {
  const { headers = {}, body, ...customConfig } = options;

  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const serializedBody =
    body && !isFormData && typeof body === "object"
      ? JSON.stringify(body)
      : body;

  const url =
    endpoint.startsWith("http://") || endpoint.startsWith("https://")
      ? endpoint
      : `${API_BASE}${endpoint}`;

  const parseResponseData = async (response) => {
    const contentType = response.headers.get("content-type");
    if (contentType && contentType.includes("application/json")) {
      return await response.json().catch(() => null);
    }
    return await response.text().catch(() => null);
  };

  const dispatchOnce = async (authToken) => {
    const requestHeaders = new Headers(headers);
    if (authToken && !requestHeaders.has("Authorization")) {
      requestHeaders.set("Authorization", `Bearer ${authToken}`);
    } else if (authToken && requestHeaders.has("Authorization")) {
      requestHeaders.set("Authorization", `Bearer ${authToken}`);
    }
    if (body && !isFormData && !requestHeaders.has("Content-Type")) {
      requestHeaders.set("Content-Type", "application/json");
    }

    const response = await fetch(url, {
      ...customConfig,
      headers: requestHeaders,
      body: serializedBody,
    });
    const data = await parseResponseData(response);
    return { response, data };
  };

  // 1. Retrieve authoritative JWT access token and dispatch
  const initialToken = await getAccessToken();
  const { response, data } = await dispatchOnce(initialToken);

  if (response.ok) {
    return data;
  }

  // 2. Coordinated single-flight recovery on 401 (never on aborted requests, never infinite retries)
  if (response.status === 401 && !customConfig.signal?.aborted) {
    const refreshResult = await coordinateSessionRefresh(initialToken, customConfig.signal);

    if (refreshResult.outcome === "refreshed" && refreshResult.token) {
      const retry = await dispatchOnce(refreshResult.token);
      if (retry.response.ok) {
        return retry.data;
      }
      const retryMsg = resolveApiErrorMessage(retry.response.status, retry.data, retry.response.statusText);
      throw new ApiError(retryMsg, retry.response.status, retry.data, {
        isAuthTerminal: retry.response.status === 401,
        failedToken: refreshResult.token,
      });
    }

    if (refreshResult.outcome === "transient_error") {
      throw new ApiError(
        "Unable to verify your session right now due to a temporary server or network issue. Please try again.",
        503,
        { transientAuthFailure: true },
        { isAuthTerminal: false, failedToken: initialToken }
      );
    }

    const terminalMsg = resolveApiErrorMessage(401, data, response.statusText);
    throw new ApiError(terminalMsg, 401, data, {
      isAuthTerminal: true,
      failedToken: initialToken,
    });
  }

  const errorMsg = resolveApiErrorMessage(response.status, data, response.statusText);
  throw new ApiError(errorMsg, response.status, data, {
    isAuthTerminal: false,
    failedToken: initialToken,
  });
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
function sendAcademicUploadOnce(file, authToken, url, { onProgress, signal } = {}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError("Upload was cancelled."));
  }

  const formData = new FormData();
  formData.append("file", file);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const onAbortSignal = () => {
      if (!settled) {
        xhr.abort();
      }
    };

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbortSignal);
      }
      xhr.upload.onprogress = null;
      xhr.upload.onload = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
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
      reject(new ApiError(errorMsg, xhr.status, data, { failedToken: authToken }));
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
      reject(createAbortError("Upload was cancelled."));
    };

    xhr.open("POST", url);

    if (authToken) {
      xhr.setRequestHeader("Authorization", `Bearer ${authToken}`);
    }

    xhr.send(formData);
  });
}

export async function uploadAcademicDocument(file, { onProgress, signal } = {}) {
  const initialToken = await getAccessToken();
  const url = `${API_BASE}/api/academic/documents`;

  try {
    return await sendAcademicUploadOnce(file, initialToken, url, { onProgress, signal });
  } catch (err) {
    if (err?.isAborted || signal?.aborted || err?.status !== 401) {
      throw err;
    }

    const refreshResult = await coordinateSessionRefresh(initialToken, signal);
    if (refreshResult.outcome === "refreshed" && refreshResult.token) {
      try {
        return await sendAcademicUploadOnce(file, refreshResult.token, url, { onProgress, signal });
      } catch (retryErr) {
        if (retryErr instanceof ApiError && retryErr.status === 401) {
          retryErr.isAuthTerminal = true;
          retryErr.failedToken = refreshResult.token;
        }
        throw retryErr;
      }
    }

    if (refreshResult.outcome === "transient_error") {
      throw new ApiError(
        "Unable to verify your session right now due to a temporary server or network issue. Please try again.",
        503,
        { transientAuthFailure: true },
        { isAuthTerminal: false, failedToken: initialToken }
      );
    }

    throw new ApiError(
      err.message || resolveApiErrorMessage(401, err.data),
      401,
      err.data,
      { isAuthTerminal: true, failedToken: initialToken }
    );
  }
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

