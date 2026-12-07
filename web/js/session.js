/**
 * Reactive session & principal store (guest / customer / ops_reviewer).
 * Syncs CSRF tokens, aborts stale in-flight requests on persona switch,
 * and updates header Account / Profile / Ops controls cleanly via textContent.
 */

import { bi } from '/assets/js/i18n.js';
import {
  authApi,
  onApiAuthError,
  onApiBootstrap,
  setCsrfToken,
} from '/assets/js/api.js';

const sessionState = {
  authenticated: false,
  kind: 'guest',
  role: 'guest',
  user: null,
  csrf_token: '',
  demo_mode: false,
  demo_personas: [],
  loaded: false,
  loading: false,
  lastMergeSummary: null,
};

let routeAbortController = new AbortController();
let bootstrapPromise = null;
const listeners = new Set();

function notify(meta = {}) {
  const snapshot = getSessionState();
  for (const listener of listeners) {
    try {
      listener(snapshot, meta);
    } catch (_err) {
      // Ignore subscriber errors.
    }
  }
  syncHeaderSessionControls(snapshot);
}

export function getSessionState() {
  return {
    ...sessionState,
    user: sessionState.user ? { ...sessionState.user } : null,
    demo_personas: sessionState.demo_personas.slice(),
  };
}

export function subscribeSession(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSessionRouteSignal() {
  return routeAbortController.signal;
}

export function resetSessionAbortController() {
  if (routeAbortController) {
    routeAbortController.abort();
  }
  routeAbortController = new AbortController();
  return routeAbortController.signal;
}

function applyPrincipalPayload(payload, { mergeSummary = null, identityChanged = false } = {}) {
  if (!payload || typeof payload !== 'object') return getSessionState();

  const prevOwnerKey = sessionState.user ? sessionState.user.user_id : 'guest';
  const nextUser = payload.user ? { ...payload.user } : null;
  const nextOwnerKey = nextUser ? nextUser.user_id : 'guest';

  if (typeof payload.csrf_token === 'string') {
    sessionState.csrf_token = payload.csrf_token;
    setCsrfToken(payload.csrf_token);
  }

  sessionState.authenticated = Boolean(payload.authenticated);
  sessionState.kind = payload.kind || (sessionState.authenticated ? 'user' : 'guest');
  sessionState.role = payload.role || (nextUser ? nextUser.role : 'guest');
  sessionState.user = nextUser;
  if (typeof payload.demo_mode === 'boolean') {
    sessionState.demo_mode = payload.demo_mode;
  }
  if (Array.isArray(payload.demo_personas)) {
    sessionState.demo_personas = payload.demo_personas.slice();
  }
  sessionState.loaded = true;
  sessionState.loading = false;
  sessionState.lastMergeSummary = mergeSummary || payload.merge_summary || null;

  const changed = identityChanged || prevOwnerKey !== nextOwnerKey;
  if (changed) {
    resetSessionAbortController();
  }

  notify({ changed, mergeSummary: sessionState.lastMergeSummary });

  if (changed) {
    window.dispatchEvent(
      new CustomEvent('sightcart:session-changed', {
        detail: {
          session: getSessionState(),
          mergeSummary: sessionState.lastMergeSummary,
        },
      })
    );
  }

  return getSessionState();
}

export async function bootstrapSession(force = false) {
  if (!force && sessionState.loaded) {
    return getSessionState();
  }
  if (!force && bootstrapPromise) {
    return bootstrapPromise;
  }
  sessionState.loading = true;
  bootstrapPromise = (async () => {
    try {
      const data = await authApi.me();
      return applyPrincipalPayload(data);
    } catch (err) {
      if (err && (err.status === 401 || err.status === 409)) {
        const recovered = await authApi.me();
        return applyPrincipalPayload(recovered, { identityChanged: true });
      }
      throw err;
    } finally {
      sessionState.loading = false;
      bootstrapPromise = null;
    }
  })();
  return bootstrapPromise;
}

export async function signIn(email, password) {
  const data = await authApi.login(email, password);
  return applyPrincipalPayload(data, { mergeSummary: data.merge_summary || null, identityChanged: true });
}

export async function signUp(email, name, password) {
  const data = await authApi.signup(email, name, password);
  return applyPrincipalPayload(data, { mergeSummary: data.merge_summary || null, identityChanged: true });
}

export async function signOut() {
  const data = await authApi.logout();
  return applyPrincipalPayload(data, { mergeSummary: null, identityChanged: true });
}

export async function switchDemoPersona(email) {
  resetSessionAbortController();
  const data = await authApi.demoSwitch(email);
  return applyPrincipalPayload(data, { mergeSummary: null, identityChanged: true });
}

export function updateCachedUserName(name) {
  if (sessionState.user) {
    sessionState.user.name = name;
    notify({ changed: false });
  }
}

export function syncHeaderSessionControls(snap = getSessionState()) {
  const accountBtn = document.getElementById('nav-account-btn');
  const profileBtn = document.getElementById('nav-profile-btn');
  const opsBtn = document.getElementById('nav-ops-btn');

  if (accountBtn) {
    accountBtn.replaceChildren();
    const label = document.createElement('span');
    if (snap.authenticated && snap.user) {
      label.textContent = snap.user.name || snap.user.email || bi('Account', 'الحساب');
      accountBtn.appendChild(label);
      if (snap.role === 'ops_reviewer') {
        const badge = document.createElement('span');
        badge.className = 'header-role-pill';
        badge.textContent = bi('Ops', 'العمليات');
        accountBtn.appendChild(badge);
      } else if (snap.demo_mode) {
        const badge = document.createElement('span');
        badge.className = 'header-role-pill';
        badge.textContent = bi('Demo', 'تجريبي');
        accountBtn.appendChild(badge);
      }
      accountBtn.setAttribute('aria-label', bi(`Account: ${snap.user.name || snap.user.email}`, `الحساب: ${snap.user.name || snap.user.email}`));
    } else {
      label.textContent = snap.demo_mode ? bi('Sign in / Demo', 'دخول / تجربة') : bi('Sign in', 'تسجيل الدخول');
      accountBtn.appendChild(label);
      accountBtn.setAttribute('aria-label', bi('Sign in or switch demo persona', snap.demo_mode ? 'تسجيل الدخول أو التبديل إلى حساب تجريبي' : 'تسجيل الدخول'));
    }
  }

  if (profileBtn) {
    profileBtn.hidden = false;
  }

  if (opsBtn) {
    const isOps = Boolean(snap.authenticated && snap.role === 'ops_reviewer');
    opsBtn.hidden = !isOps;
  }
}

onApiBootstrap((payload) => {
  if (payload && !sessionState.loaded) {
    applyPrincipalPayload(payload);
  } else if (payload && typeof payload.csrf_token === 'string') {
    sessionState.csrf_token = payload.csrf_token;
  }
});

let recoveryInFlight = null;
onApiAuthError((err) => {
  if (!err || recoveryInFlight) return;
  if (err.code === 'guest_claimed_refresh' || err.status === 401) {
    recoveryInFlight = bootstrapSession(true)
      .catch(() => null)
      .finally(() => {
        recoveryInFlight = null;
      });
  }
});

export const sessionStore = {
  getState: getSessionState,
  subscribe: subscribeSession,
  bootstrap: bootstrapSession,
  signIn,
  signUp,
  signOut,
  switchDemoPersona,
  getRouteSignal: getSessionRouteSignal,
  resetAbort: resetSessionAbortController,
  syncHeader: syncHeaderSessionControls,
  updateUserName: updateCachedUserName,
};
