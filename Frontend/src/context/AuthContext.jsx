import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { supabase } from "@/lib/supabaseClient";
import { fetchCurrentUserStatus, logoutUser } from "@/lib/auth";

const AuthContext = createContext({
  user: null,
  session: null,
  loading: true,
  isAuthenticated: false,
  signOut: async () => {},
  logout: async () => {},
  clearLocalSession: async () => {},
  login: () => {},
});

function clearUserAuthStorage() {
  if (typeof window === "undefined" || !window.localStorage) return;
  localStorage.removeItem("supabase_token");
  localStorage.removeItem("supabase_refresh_token");
  localStorage.removeItem("syllo_user");
  localStorage.removeItem("supabase_auth_session");
}

function isTransientAuthError(error) {
  if (!error) return false;
  const name = String(error?.name || "");
  if (name === "AuthRetryableFetchError") return true;
  const status = typeof error?.status === "number" ? error.status : null;
  if (status === 0 || status === 429 || (status !== null && status >= 500)) return true;
  if (error instanceof TypeError) return true;
  const msg = String(error?.message || "").toLowerCase();
  return /network|fetch failed|failed to fetch|timeout|timed out|too many|rate limit|temporarily|unavailable/.test(
    msg
  );
}

function readCachedUserFallback(fallbackUser) {
  try {
    const cached = localStorage.getItem("syllo_user");
    if (cached) {
      const parsed = JSON.parse(cached);
      if (
        parsed &&
        (parsed.id || parsed.email) &&
        (!fallbackUser ||
          parsed.id === fallbackUser?.id ||
          parsed.email === fallbackUser?.email)
      ) {
        return fallbackUser ? { ...fallbackUser, ...parsed } : parsed;
      }
    }
  } catch {
    // Ignore invalid cached profile
  }
  return fallbackUser && (fallbackUser.id || fallbackUser.email) ? fallbackUser : null;
}

/**
 * Session Provider managing Supabase JWT state and active user context.
 */
export function AuthProvider({ children }) {
  const [session, setSession] = useState(() => {
    if (typeof window === "undefined") return null;
    const token = localStorage.getItem("supabase_token");
    const rawUser = localStorage.getItem("syllo_user");
    if (token && rawUser) {
      try {
        const parsed = JSON.parse(rawUser);
        if (parsed && (parsed.id || parsed.email)) {
          return { access_token: token, user: parsed };
        }
      } catch {
        // Ignore invalid JSON in storage
      }
    }
    return null;
  });

  const [user, setUser] = useState(() => {
    if (typeof window === "undefined") return null;
    const rawUser = localStorage.getItem("syllo_user");
    if (rawUser) {
      try {
        const parsed = JSON.parse(rawUser);
        if (parsed && (parsed.id || parsed.email)) {
          return parsed;
        }
      } catch {
        // Ignore invalid JSON in storage
      }
    }
    return null;
  });

  const [loading, setLoading] = useState(false);

  const authSyncSeqRef = useRef(0);
  const activeTokenSyncRef = useRef({ token: null, promise: null });

  // Helper to enrich raw Supabase user object with backend database profile fields
  // while preserving error distinctions (401 invalid vs 503/network transient).
  const syncUserProfile = useCallback(async (token, fallbackUser) => {
    if (!token) return { outcome: "unauthorized", user: null };

    const isAdminRoute =
      typeof window !== "undefined" &&
      window.location.pathname.startsWith("/admin");
    if (isAdminRoute) return { outcome: "skipped", user: null };

    if (
      activeTokenSyncRef.current.token === token &&
      activeTokenSyncRef.current.promise
    ) {
      return await activeTokenSyncRef.current.promise;
    }

    const runSync = (async () => {
      const result = await fetchCurrentUserStatus(token);

      if (result.status === "ok" && result.user && (result.user.id || result.user.email)) {
        localStorage.setItem("syllo_user", JSON.stringify(result.user));
        return {
          outcome: "ok",
          user: {
            ...fallbackUser,
            ...result.user,
          },
        };
      }

      if (result.status === "unauthorized") {
        localStorage.removeItem("syllo_user");
        return { outcome: "unauthorized", user: null };
      }

      // Transient backend (5xx/429) or network error: retain session & display fallback without signing out
      const displayFallback = readCachedUserFallback(fallbackUser);
      return { outcome: "transient_error", user: displayFallback };
    })();

    activeTokenSyncRef.current = { token, promise: runSync };
    try {
      return await runSync;
    } finally {
      if (activeTokenSyncRef.current.token === token && activeTokenSyncRef.current.promise === runSync) {
        activeTokenSyncRef.current = { token: null, promise: null };
      }
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    let initialHandledToken = null;

    const applyActiveSession = async (targetSession, eventName = "SYNC") => {
      if (!isMounted || !targetSession?.access_token) return;

      const syncSeq = ++authSyncSeqRef.current;
      let syncRes = await syncUserProfile(targetSession.access_token, targetSession.user);
      if (!isMounted || authSyncSeqRef.current !== syncSeq) return;

      let effectiveSession = targetSession;

      // If /api/auth/me rejected with 401 and this wasn't already a fresh TOKEN_REFRESHED event,
      // check whether Supabase can refresh once before declaring the session invalid.
      if (syncRes.outcome === "unauthorized" && eventName !== "TOKEN_REFRESHED") {
        try {
          const { data: refreshData, error: refreshErr } = await supabase.auth.refreshSession();
          if (!isMounted || authSyncSeqRef.current !== syncSeq) return;

          if (!refreshErr && refreshData?.session?.access_token) {
            effectiveSession = refreshData.session;
            syncRes = await syncUserProfile(effectiveSession.access_token, effectiveSession.user);
            if (!isMounted || authSyncSeqRef.current !== syncSeq) return;
          } else if (isTransientAuthError(refreshErr)) {
            syncRes = {
              outcome: "transient_error",
              user: readCachedUserFallback(targetSession.user),
            };
          }
        } catch (refreshThrow) {
          if (!isMounted || authSyncSeqRef.current !== syncSeq) return;
          if (isTransientAuthError(refreshThrow)) {
            syncRes = {
              outcome: "transient_error",
              user: readCachedUserFallback(targetSession.user),
            };
          }
        }
      }

      if (syncRes.outcome === "ok" || syncRes.outcome === "transient_error") {
        setSession(effectiveSession);
        if (syncRes.user) {
          setUser(syncRes.user);
        }
        localStorage.setItem("supabase_token", effectiveSession.access_token);
        if (effectiveSession.refresh_token) {
          localStorage.setItem("supabase_refresh_token", effectiveSession.refresh_token);
        }
        return;
      }

      if (syncRes.outcome === "unauthorized") {
        // Confirmed invalid/unregistered session -> local cleanup only (never revoke other devices)
        clearUserAuthStorage();
        setSession(null);
        setUser(null);
        await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      }
    };

    async function initializeAuth() {
      try {
        const isCallbackRoute =
          typeof window !== "undefined" &&
          window.location.pathname.startsWith("/auth/callback");

        const isAdminRoute =
          typeof window !== "undefined" &&
          window.location.pathname.startsWith("/admin");

        if (isCallbackRoute || isAdminRoute) {
          return;
        }

        const {
          data: { session: initialSession },
          error,
        } = await supabase.auth.getSession();

        if (error) {
          console.error("Supabase getSession error:", error.message);
        }

        if (!isMounted) return;

        if (initialSession?.access_token) {
          initialHandledToken = initialSession.access_token;
          await applyActiveSession(initialSession, "INITIAL_SESSION");
        } else {
          // Only attempt legacy token migration when Supabase storage slot is empty
          const hasSupabaseSlot = Boolean(localStorage.getItem("supabase_auth_session"));
          const legacyToken = localStorage.getItem("supabase_token");
          const legacyRefresh = localStorage.getItem("supabase_refresh_token");

          if (!hasSupabaseSlot && legacyToken && legacyRefresh) {
            try {
              const { data, error: setErr } = await supabase.auth.setSession({
                access_token: legacyToken,
                refresh_token: legacyRefresh,
              });

              if (!isMounted) return;

              if (!setErr && data?.session?.access_token) {
                initialHandledToken = data.session.access_token;
                await applyActiveSession(data.session, "LEGACY_MIGRATION");
              } else if (setErr && !isTransientAuthError(setErr)) {
                clearUserAuthStorage();
                setSession(null);
                setUser(null);
                await supabase.auth.signOut({ scope: "local" }).catch(() => {});
              }
            } catch (setCatch) {
              if (!isTransientAuthError(setCatch)) {
                clearUserAuthStorage();
                setSession(null);
                setUser(null);
              }
            }
          }
        }
      } catch (err) {
        console.error("Error during Supabase auth initialization:", err);
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    }

    initializeAuth();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, currentSession) => {
      if (!isMounted) return;

      const isCallbackRoute =
        typeof window !== "undefined" &&
        window.location.pathname.startsWith("/auth/callback");

      const isAdminRoute =
        typeof window !== "undefined" &&
        window.location.pathname.startsWith("/admin");

      if (isCallbackRoute || isAdminRoute) {
        return;
      }

      if (currentSession?.access_token) {
        // Avoid duplicate /api/auth/me round-trip when INITIAL_SESSION mirrors initializeAuth()
        if (event === "INITIAL_SESSION" && initialHandledToken === currentSession.access_token) {
          return;
        }
        if (event === "INITIAL_SESSION") {
          initialHandledToken = currentSession.access_token;
        }
        await applyActiveSession(currentSession, event);
        if (isMounted) setLoading(false);
      } else if (event === "SIGNED_OUT" || event === "INITIAL_SESSION") {
        // Avoid clearing valid legacy-recovery or offline sessions on unrelated transient events
        if (event === "SIGNED_OUT") {
          authSyncSeqRef.current += 1;
          clearUserAuthStorage();
          setSession(null);
          setUser(null);
        }
        if (isMounted) setLoading(false);
      }
    });

    return () => {
      isMounted = false;
      subscription?.unsubscribe();
    };
  }, [syncUserProfile]);

  /**
   * Local-only cleanup for confirmed invalid/expired authentication failures.
   * Never revokes sessions on other devices, and skips cleanup if a newer valid token exists.
   */
  const clearLocalSession = useCallback(async ({ failedToken = null } = {}) => {
    if (failedToken) {
      try {
        const { data, error } = await supabase.auth.getSession();
        if (!error && data?.session?.access_token && data.session.access_token !== failedToken) {
          // A fresher token already exists; sync state to it rather than logging out
          setSession(data.session);
          localStorage.setItem("supabase_token", data.session.access_token);
          if (data.session.refresh_token) {
            localStorage.setItem("supabase_refresh_token", data.session.refresh_token);
          }
          return false;
        }
      } catch {
        // Proceed with local cleanup
      }
    }

    authSyncSeqRef.current += 1;
    try {
      await supabase.auth.signOut({ scope: "local" });
    } catch (err) {
      console.warn("Supabase local sign out notice:", err);
    } finally {
      clearUserAuthStorage();
      setSession(null);
      setUser(null);
      setLoading(false);
    }
    return true;
  }, []);

  /**
   * Explicit user-initiated sign out preserving global session revocation.
   */
  const signOut = useCallback(async () => {
    setLoading(true);
    authSyncSeqRef.current += 1;
    try {
      const { error } = await supabase.auth.signOut();
      if (error) {
        await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      }
      await logoutUser();
    } catch (err) {
      console.warn("Supabase sign out error:", err);
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    } finally {
      clearUserAuthStorage();
      setSession(null);
      setUser(null);
      setLoading(false);
    }
  }, []);

  /**
   * Helper function invoked upon successful authentication.
   */
  const login = useCallback(
    async (accessToken, userData, refreshToken) => {
      authSyncSeqRef.current += 1;
      localStorage.setItem("supabase_token", accessToken);
      if (refreshToken) {
        localStorage.setItem("supabase_refresh_token", refreshToken);
      }
      if (userData) {
        localStorage.setItem("syllo_user", JSON.stringify(userData));
      }

      setUser(userData || null);
      setSession({ access_token: accessToken, user: userData });

      try {
        const { data } = await supabase.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken || localStorage.getItem("supabase_refresh_token") || "",
        });

        if (data?.session) {
          setSession(data.session);
          setUser({ ...data.session.user, ...userData });
          localStorage.setItem("supabase_token", data.session.access_token);
          if (data.session.refresh_token) {
            localStorage.setItem("supabase_refresh_token", data.session.refresh_token);
          }
        }
      } catch (err) {
        console.warn("setSession notice during login:", err);
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const value = useMemo(
    () => ({
      user,
      session,
      loading,
      isAuthenticated: Boolean(
        session &&
          user &&
          (user.id || user.email)
      ),
      signOut,
      logout: signOut,
      clearLocalSession,
      login,
      supabase,
    }),
    [user, session, loading, signOut, clearLocalSession, login]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * Custom React Hook to access Supabase auth context.
 */
export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

export default AuthContext;
