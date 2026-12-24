import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
} from "react";
import {
  ADMIN_AUTH_ERROR_EVENT,
  ADMIN_TOKEN_KEY,
  ADMIN_REFRESH_TOKEN_KEY,
  ADMIN_USER_KEY,
  fetchCurrentAdminStatus,
  logoutAdminApi,
} from "@/lib/adminAuth";

const AdminAuthContext = createContext({
  admin: null,
  token: null,
  loading: true,
  isAuthenticated: false,
  loginAdmin: () => {},
  logoutAdmin: async () => {},
  clearLocalAdminSession: () => {},
});

function clearAdminAuthStorage() {
  if (typeof window === "undefined" || !window.localStorage) return;
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  localStorage.removeItem(ADMIN_REFRESH_TOKEN_KEY);
  localStorage.removeItem(ADMIN_USER_KEY);
}

/**
 * Dedicated Admin Auth Provider managing administrator state.
 * Strictly separated from the public user authentication context.
 */
export function AdminAuthProvider({ children }) {
  const [token, setToken] = useState(() => {
    if (typeof window === "undefined") return null;
    return localStorage.getItem(ADMIN_TOKEN_KEY) || null;
  });

  const [admin, setAdmin] = useState(() => {
    if (typeof window === "undefined") return null;
    const raw = localStorage.getItem(ADMIN_USER_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.email) return parsed;
      } catch {
        localStorage.removeItem(ADMIN_USER_KEY);
      }
    }
    return null;
  });

  const [loading, setLoading] = useState(true);

  const clearLocalAdminSession = useCallback(({ failedToken = null } = {}) => {
    if (failedToken && typeof window !== "undefined") {
      const currentStoredToken = localStorage.getItem(ADMIN_TOKEN_KEY);
      if (currentStoredToken && currentStoredToken !== failedToken) {
        return false;
      }
    }
    clearAdminAuthStorage();
    setAdmin(null);
    setToken(null);
    setLoading(false);
    return true;
  }, []);

  // Rehydrate and verify admin profile against backend independent JWT
  useEffect(() => {
    let isMounted = true;

    async function initializeAdmin() {
      const storedToken = localStorage.getItem(ADMIN_TOKEN_KEY);
      if (!storedToken) {
        if (isMounted) setLoading(false);
        return;
      }

      try {
        const result = await fetchCurrentAdminStatus(storedToken);
        if (!isMounted) return;

        if (result.status === "ok" && result.admin && result.admin.email) {
          setAdmin(result.admin);
          setToken(storedToken);
          localStorage.setItem(ADMIN_USER_KEY, JSON.stringify(result.admin));
        } else if (result.status === "unauthorized" || result.status === "forbidden") {
          // Confirmed invalid/expired/forbidden admin token -> clear ONLY admin storage
          clearLocalAdminSession({ failedToken: storedToken });
        } else {
          // Transient 503/5xx/network failure -> preserve existing local admin session
          setToken(storedToken);
        }
      } catch {
        // Unexpected client/network failure -> preserve existing local admin session
        if (isMounted) {
          setToken(storedToken);
        }
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    }

    initializeAdmin();

    return () => {
      isMounted = false;
    };
  }, [clearLocalAdminSession]);

  // Clear ONLY admin session when mid-session admin requests receive 401 or 403
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const handleAdminAuthError = (event) => {
      const failedToken = event?.detail?.failedToken || null;
      clearLocalAdminSession({ failedToken });
    };

    window.addEventListener(ADMIN_AUTH_ERROR_EVENT, handleAdminAuthError);
    return () => {
      window.removeEventListener(ADMIN_AUTH_ERROR_EVENT, handleAdminAuthError);
    };
  }, [clearLocalAdminSession]);

  const loginAdmin = useCallback((accessToken, adminData, refreshToken = null) => {
    localStorage.setItem(ADMIN_TOKEN_KEY, accessToken);
    if (refreshToken) {
      localStorage.setItem(ADMIN_REFRESH_TOKEN_KEY, refreshToken);
    } else {
      localStorage.removeItem(ADMIN_REFRESH_TOKEN_KEY);
    }
    if (adminData) {
      localStorage.setItem(ADMIN_USER_KEY, JSON.stringify(adminData));
    }

    setToken(accessToken);
    setAdmin(adminData || null);
    setLoading(false);
  }, []);

  const logoutAdmin = useCallback(async () => {
    setLoading(true);
    try {
      await logoutAdminApi();
    } finally {
      clearAdminAuthStorage();
      setToken(null);
      setAdmin(null);
      setLoading(false);
    }
  }, []);

  const value = useMemo(
    () => ({
      admin,
      token,
      loading,
      isAuthenticated: Boolean(token && admin && admin.email),
      loginAdmin,
      logoutAdmin,
      clearLocalAdminSession,
    }),
    [admin, token, loading, loginAdmin, logoutAdmin, clearLocalAdminSession]
  );

  return (
    <AdminAuthContext.Provider value={value}>
      {children}
    </AdminAuthContext.Provider>
  );
}

export function useAdminAuth() {
  const context = useContext(AdminAuthContext);
  if (!context) {
    throw new Error("useAdminAuth must be used within an AdminAuthProvider");
  }
  return context;
}

export default AdminAuthContext;

