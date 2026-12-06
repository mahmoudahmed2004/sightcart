/**
 * Centralized same-origin API client with automatic CSRF bootstrap,
 * session conflict detection (409 guest_claimed_refresh / 401), and AbortSignal support.
 */

let csrfToken = '';
let csrfBootstrapPromise = null;
const authErrorListeners = new Set();
const bootstrapListeners = new Set();

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function getCsrfToken() {
  return csrfToken;
}

export function setCsrfToken(token) {
  csrfToken = typeof token === 'string' ? token : '';
}

export function clearCsrfToken() {
  csrfToken = '';
}

export function onApiBootstrap(listener) {
  bootstrapListeners.add(listener);
  return () => {
    bootstrapListeners.delete(listener);
  };
}

export function onApiAuthError(listener) {
  authErrorListeners.add(listener);
  return () => authErrorListeners.delete(listener);
}

function notifyBootstrap(payload) {
  for (const listener of bootstrapListeners) {
    try {
      listener(payload);
    } catch (_err) {
      // Ignore subscriber errors.
    }
  }
}

function notifyAuthError(err) {
  for (const listener of authErrorListeners) {
    try {
      listener(err);
    } catch (_err) {
      // Ignore subscriber errors.
    }
  }
}

export async function parseApiError(res) {
  let payload = null;
  let message = '';
  let code = '';

  try {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      payload = await res.json();
    } else {
      const text = (await res.text()).trim();
      if (text && text.length < 280) {
        message = text;
      }
    }
  } catch (_err) {
    // Ignore parse failures and use status fallback.
  }

  if (payload && typeof payload === 'object') {
    const detail = payload.detail;
    if (typeof detail === 'string' && detail.trim()) {
      message = detail.trim();
    } else if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
      if (typeof detail.code === 'string') {
        code = detail.code;
      }
      if (typeof detail.message === 'string' && detail.message.trim()) {
        message = detail.message.trim();
      }
    } else if (Array.isArray(detail) && detail.length > 0) {
      message = detail
        .map((entry) => {
          if (typeof entry === 'string') return entry;
          if (entry && entry.msg) return entry.msg;
          return '';
        })
        .filter(Boolean)
        .join('; ');
    } else if (typeof payload.error === 'string' && payload.error.trim()) {
      message = payload.error.trim();
    } else if (typeof payload.message === 'string' && payload.message.trim()) {
      message = payload.message.trim();
    }
  }

  if (!message) {
    const statusDefaults = {
      400: 'The request could not be processed. Please check your input and try again.',
      401: 'Sign in required or your session expired. Please sign in again.',
      403: 'Security check or permission failed. Refresh and try again.',
      404: 'The requested item could not be found.',
      409: 'State changed before this action completed. Please review the latest state.',
      413: 'The uploaded file is too large. Please try a smaller image file.',
      415: 'Unsupported file type. Please upload a JPEG, PNG, or WebP image.',
      422: 'The server rejected one or more fields. Please check your input.',
      500: 'The storefront server encountered an internal error.',
      503: 'The storefront service is temporarily unavailable. Please retry shortly.',
    };
    message = statusDefaults[res.status] || `Request failed (HTTP ${res.status}).`;
  }

  const err = new Error(message);
  err.status = res.status;
  err.code = code;
  err.payload = payload;
  return err;
}

export async function ensureCsrfToken(signal) {
  if (csrfToken) {
    return csrfToken;
  }
  if (!csrfBootstrapPromise) {
    csrfBootstrapPromise = (async () => {
      const res = await window.fetch('/api/auth/me', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!res.ok) {
        throw await parseApiError(res);
      }
      const data = await res.json();
      if (data && typeof data.csrf_token === 'string') {
        setCsrfToken(data.csrf_token);
      }
      notifyBootstrap(data);
      return csrfToken;
    })().finally(() => {
      csrfBootstrapPromise = null;
    });
  }
  return csrfBootstrapPromise;
}

export async function apiFetch(path, options = {}) {
  const {
    method = 'GET',
    headers: customHeaders = {},
    json,
    body,
    signal,
    skipCsrf = false,
    rawResponse = false,
    _csrfRetried = false,
  } = options;

  const upperMethod = String(method).toUpperCase();
  const isMutation = MUTATION_METHODS.has(upperMethod);

  if (isMutation && !skipCsrf && !csrfToken) {
    await ensureCsrfToken(signal);
  }

  const headers = new Headers(customHeaders);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  let finalBody = body;
  if (json !== undefined) {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    finalBody = JSON.stringify(json);
  }

  if (isMutation && !skipCsrf && csrfToken) {
    headers.set('X-Sightcart-CSRF', csrfToken);
  }

  let res;
  try {
    res = await window.fetch(path, {
      method: upperMethod,
      credentials: 'same-origin',
      headers,
      body: finalBody,
      signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw err;
    }
    const netErr = new Error('Could not reach the Sightcart server. Check your connection and try again.');
    netErr.isNetworkError = true;
    throw netErr;
  }

  if (!res.ok) {
    const err = await parseApiError(res);

    if (
      res.status === 403 &&
      err.code === 'csrf_invalid' &&
      !skipCsrf &&
      !_csrfRetried &&
      !(signal && signal.aborted)
    ) {
      clearCsrfToken();
      await ensureCsrfToken(signal);
      return apiFetch(path, { ...options, _csrfRetried: true });
    }

    if (res.status === 401 || (res.status === 409 && err.code === 'guest_claimed_refresh')) {
      clearCsrfToken();
      notifyAuthError(err);
    }

    throw err;
  }

  if (rawResponse) {
    return res;
  }
  return res.json();
}

export const authApi = {
  me(signal) {
    return apiFetch('/api/auth/me', { method: 'GET', signal });
  },
  login(email, password, signal) {
    return apiFetch('/api/auth/login', {
      method: 'POST',
      json: { email, password },
      signal,
    });
  },
  signup(email, name, password, signal) {
    return apiFetch('/api/auth/signup', {
      method: 'POST',
      json: { email, name, password },
      signal,
    });
  },
  logout(signal) {
    return apiFetch('/api/auth/logout', {
      method: 'POST',
      signal,
    });
  },
  demoSwitch(email, signal) {
    return apiFetch('/api/auth/demo-switch', {
      method: 'POST',
      json: { email },
      signal,
    });
  },
};

export const profileApi = {
  getProfile(signal) {
    return apiFetch('/api/profile', { method: 'GET', signal });
  },
  updateProfile(name, signal) {
    return apiFetch('/api/profile', { method: 'PATCH', json: { name }, signal });
  },
  createAddress(data, signal) {
    return apiFetch('/api/profile/addresses', { method: 'POST', json: data, signal });
  },
  updateAddress(addressId, data, signal) {
    return apiFetch(`/api/profile/addresses/${encodeURIComponent(addressId)}`, {
      method: 'PATCH',
      json: data,
      signal,
    });
  },
  deleteAddress(addressId, signal) {
    return apiFetch(`/api/profile/addresses/${encodeURIComponent(addressId)}`, {
      method: 'DELETE',
      signal,
    });
  },
  createPaymentMethod(data, signal) {
    return apiFetch('/api/profile/payment-methods', { method: 'POST', json: data, signal });
  },
  updatePaymentMethod(methodId, data, signal) {
    return apiFetch(`/api/profile/payment-methods/${encodeURIComponent(methodId)}`, {
      method: 'PATCH',
      json: data,
      signal,
    });
  },
  simulateFulfillment(orderId, stage, signal) {
    return apiFetch(`/api/orders/${encodeURIComponent(orderId)}/simulate-fulfillment`, {
      method: 'POST',
      json: { stage },
      signal,
    });
  },
};
