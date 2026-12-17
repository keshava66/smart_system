import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useMsal, useIsAuthenticated } from '@azure/msal-react';
import { useHeartbeat } from '../hooks/useHeartbeat';
import { loginRequest } from '../config/msalConfig';
import { logAuditEvent } from '../utils/auditLog';
import {
  LAST_ACTIVITY_KEY,
  LOGOUT_BROADCAST_KEY,
  beginSessionTeardown,
  restoreReturnPath,
  saveReturnPath,
} from '../utils/sessionKeys';

// One object across hot reloads in development, or the provider and its users
// end up with different contexts ("must be used within"). Builds have no import.meta.hot.
const AuthContext = import.meta.hot?.data.AuthContext ?? createContext();
if (import.meta.hot) import.meta.hot.data.AuthContext = AuthContext;

const LOGIN_AUDITED_KEY = 'dqe_login_audited';

export const AuthProvider = ({ children }) => {
  const { instance, accounts, inProgress } = useMsal();
  const isAuthenticated = useIsAuthenticated();
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  // Tracks which account has already been loaded so we don't re-fetch groups
  // and re-log "user_login" on every re-render / route change / refresh.
  const loadedAccountRef = useRef(null);
  const userRef = useRef(null);
  useEffect(() => { userRef.current = user; }, [user]);
  // Session ended by inactivity: tokens are gone, but the user stays on the
  // page (content removed, frosted) until they sign back in. Frozen in a ref
  // so the account check below doesn't tear the layout down meanwhile.
  const [expired, setExpired] = useState(false);
  const expiredRef = useRef(false);

  // Send periodic heartbeat to backend while authenticated
  useHeartbeat(expired ? null : user?.email || user?.username || null);

  // Check authentication status
  useEffect(() => {
    const checkAuth = async () => {
      try {
        // Wait for any auth operations to complete
        if (inProgress !== "none") {
          return;
        }
        // Expired: keep what the layout shows until the user signs back in
        if (expiredRef.current) return;

        // Check if user is authenticated
        if (isAuthenticated && accounts.length > 0) {
          const account = accounts[0];

          // Already loaded this exact account — nothing to do. Prevents
          // repeated Graph group fetches and duplicate login audit events.
          if (loadedAccountRef.current === account.homeAccountId && userRef.current) {
            setLoading(false);
            return;
          }

          // No Graph group fetch here anymore. The backend resolves the role
          // from its own memberOf call and RBACContext takes caller_role from
          // /api/rbac/config, so fetching groups in the browser just added a
          // slow Graph round trip that got thrown away. Left fetchUserGroups
          // above in case something needs it later.
          const groups = [];

          // Extract user information from the account
          const userData = {
            username: account.username,
            name: account.name || account.username,
            email: account.username,
            id: account.localAccountId,
            tenantId: account.tenantId,
            idTokenClaims: account.idTokenClaims,
            groups: groups
          };

          loadedAccountRef.current = account.homeAccountId;
          setUser(userData);
          setLoading(false);

          // Log the sign-in exactly once per browser session for this account
          // (sessionStorage is cleared on logout, so a re-login is logged again).
          try {
            if (sessionStorage.getItem(LOGIN_AUDITED_KEY) !== account.homeAccountId) {
              sessionStorage.setItem(LOGIN_AUDITED_KEY, account.homeAccountId);
              logAuditEvent('user_login', userData.email, String(userData.email || '').toLowerCase(), 'User signed in via SSO');
            }
          } catch {
            logAuditEvent('user_login', userData.email, String(userData.email || '').toLowerCase(), 'User signed in via SSO');
          }
        } else {
          loadedAccountRef.current = null;
          setUser(null);
          setLoading(false);
        }
      } catch (error) {
        console.error('Error checking authentication:', error);
        setUser(null);
        setLoading(false);
      }
    };

    checkAuth();
  }, [accounts, inProgress, isAuthenticated, instance]);

  // Login function
  const login = async () => {
    try {
      setLoading(true);
      // This will be called from LoginPage component
      // The actual login is handled by MSAL
    } catch (error) {
      console.error('Login error:', error);
      throw error;
    } finally {
      setLoading(false);
    }
  };

  // Clears this browser's session (tokens, app data, per-tab storage) without
  // leaving the page; shared by sign-out and expiry.
  const clearSession = async () => {
    try { localStorage.removeItem('jj_fuzzy_search_data'); } catch { /* storage unavailable */ }
    await instance.clearCache();
    try { sessionStorage.clear(); } catch { /* storage unavailable */ }
  };

  // Logout function
  // reason 'timeout': SessionTimeoutContext already logged session_timeout,
  // so no second user_logout for the same sign-out.
  const logout = async ({ reason } = {}) => {
    try {
      saveReturnPath();
      beginSessionTeardown();
      setLoading(true);

      // audit first: it still needs the token clearSession removes
      const who = (user?.email || user?.username || 'unknown').toLowerCase();
      if (reason !== 'timeout') await logAuditEvent('user_logout', who, who, 'User signed out');
      await clearSession();

      setUser(null);
      loadedAccountRef.current = null;

      // Tell every other open tab to log out too, and drop the shared
      // inactivity timestamp so a future login starts with a clean slate.
      try {
        localStorage.setItem(LOGOUT_BROADCAST_KEY, String(Date.now()));
        localStorage.removeItem(LAST_ACTIVITY_KEY);
      } catch { /* non-critical */ }

      restoreReturnPath();
      window.location.replace(window.location.origin + "/logout");
    } catch (error) {
      console.error('Logout error:', error);
      setUser(null);
      loadedAccountRef.current = null;
      try {
        localStorage.setItem(LOGOUT_BROADCAST_KEY, String(Date.now()));
        localStorage.removeItem(LAST_ACTIVITY_KEY);
      } catch { /* non-critical */ }
      restoreReturnPath();
      window.location.replace(window.location.origin + "/logout");
    } finally {
      setLoading(false);
    }
  };

  // Inactivity timeout: end the session but stay on the page. The caller
  // (SessionTimeoutContext) has already written the session_timeout audit
  // event. `broadcast` tells the other open tabs to expire too; a tab acting
  // on that message passes false.
  const expireSession = async ({ broadcast = true } = {}) => {
    if (expiredRef.current) return;
    expiredRef.current = true;
    saveReturnPath();
    beginSessionTeardown();
    setExpired(true);
    try {
      await clearSession();
    } catch (error) {
      console.error('Session expiry error:', error);
    }
    restoreReturnPath();
    if (broadcast) {
      try {
        localStorage.setItem(LOGOUT_BROADCAST_KEY, `timeout:${Date.now()}`);
        localStorage.removeItem(LAST_ACTIVITY_KEY);
      } catch { /* non-critical */ }
    }
  };

  // From the expired screen: straight to Microsoft, then back to this page.
  const signBackIn = () => instance.loginRedirect(loginRequest).catch((error) => {
    console.error('Sign in error:', error);
    window.location.assign('/');
  });

  // Get access token for API calls
  const getAccessToken = async () => {
    try {
      if (accounts.length === 0) {
        throw new Error('No authenticated account found');
      }

      const account = accounts[0];
      const response = await instance.acquireTokenSilent({
        scopes: ["User.Read", "Group.Read.All"],
        account: account,
      });

      return response.accessToken;
    } catch (error) {
      console.error('Error acquiring token:', error);

      if (error.name === 'InteractionRequiredAuthError') {
        try {
          const response = await instance.acquireTokenPopup({
            scopes: ["User.Read", "Group.Read.All"],
          });
          return response.accessToken;
        } catch (popupError) {
          console.error('Error acquiring token via popup:', popupError);
          throw popupError;
        }
      }

      throw error;
    }
  };

  const value = {
    user,
    authenticated: isAuthenticated && !!user && accounts.length > 0,
    loading: loading || inProgress !== "none",
    login,
    logout,
    expired,
    expireSession,
    signBackIn,
    getAccessToken,
    // Keep these for backward compatibility if needed
    credentials: user ? { username: user.username, password: '' } : { username: '', password: '' },
    updateCredentials: () => {}, // No-op for SSO
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};