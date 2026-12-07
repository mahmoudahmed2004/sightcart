/**
 * Centralized same-origin API client with automatic CSRF bootstrap,
 * session conflict detection (409 guest_claimed_refresh / 401), and AbortSignal support.
 */

import { bi, language } from '/assets/js/i18n.js';

const arabicErrorCodes = new Map([
  ['invalid_session', 'الجلسة غير صالحة أو انتهت صلاحيتها. سجّل الدخول مجددًا.'],
  ['guest_claimed_refresh', 'نُقلت بيانات الضيف إلى الحساب. حدّث الصفحة للاطّلاع على البيانات الحالية.'],
  ['csrf_invalid', 'تعذّر التحقّق من أمان الجلسة. حدّث الصفحة وحاول مجددًا.'],
  ['prompt_injection_detected', 'أعِد صياغة طلبك من دون توجيهات تغيّر طريقة عمل المساعد.'],
  ['security_gate_error', 'تعذّر التحقّق من أمان الطلب. حاول مجددًا.'],
  ['awaiting_human_review', 'الطلب قيد المراجعة البشرية.'],
  ['already_refunded', 'تم ردّ قيمة هذا العنصر مسبقًا.'],
  ['already_received', 'سُجّل استلام هذا المرتجع مسبقًا.'],
  ['replacement_out_of_stock', 'المنتج البديل غير متوفر بالكمية المطلوبة.'],
  ['missing_exchange_sku', 'اختر منتجًا بديلًا لإتمام الاستبدال.'],
  ['exceeds_remaining_balance', 'المبلغ يتجاوز الرصيد المتبقي القابل للاسترداد.'],
  ['compensation_already_issued', 'سبق إصدار تعويض لهذا الطلب.'],
  ['case_not_approved', 'يجب الموافقة على طلب الإرجاع قبل تسجيل الاستلام.'],
  ['no_physical_return', 'هذا الطلب لا يتطلب استلام منتج مرتجع.'],
  ['stale_proposal_id', 'تغيّر مقترح الإرجاع. حدّث القائمة وراجع المقترح الحالي.'],
  ['conflicting_decision', 'سُجّل قرار لهذا المقترح مسبقًا.'],
  ['conflicting_turn_payload', 'سُجّل طلب مختلف لهذه الخطوة مسبقًا.'],
  ['no_active_interrupt', 'لا توجد مراجعة معلّقة لهذا الطلب.'],
]);

const arabicErrorMessages = new Map([
  ['Enter a valid email address.', 'أدخل بريدًا إلكترونيًا صالحًا.'],
  ['Enter your name.', 'أدخل اسمك.'],
  ['Password must be at least 8 characters.', 'يجب ألا تقل كلمة المرور عن ٨ أحرف.'],
  ['An account with this email already exists.', 'يوجد حساب مسجّل بهذا البريد الإلكتروني بالفعل.'],
  ['Invalid email or password.', 'البريد الإلكتروني أو كلمة المرور غير صحيحة.'],
  ['Demo persona switching is disabled.', 'التبديل بين الحسابات التجريبية غير متاح.'],
  ['Demo account not found.', 'تعذّر العثور على الحساب التجريبي.'],
  ['Session required.', 'يلزم بدء جلسة.'],
  ['Sign in required.', 'يلزم تسجيل الدخول.'],
  ['Operations reviewer role required.', 'يلزم تسجيل الدخول بحساب مراجع العمليات.'],
  ['Choose an image under 8 MiB.', 'اختر صورة يقل حجمها عن ٨ ميبيبايت.'],
  ['Choose a valid JPEG, PNG or WebP under 16 megapixels.', 'اختر صورة صالحة بصيغة JPEG أو PNG أو WebP وبدقة أقل من ١٦ ميغابكسل.'],
  ['Unknown collection.', 'القسم غير معروف.'],
  ['Product not found.', 'تعذّر العثور على المنتج.'],
  ['Order not found for authenticated customer.', 'تعذّر العثور على الطلب ضمن حسابك.'],
  ['Return case not found.', 'تعذّر العثور على طلب الإرجاع.'],
  ['Sandbox fulfillment controls are disabled.', 'أدوات محاكاة الشحن والاستلام غير متاحة.'],
]);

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

  if (language === 'ar') {
    message = arabicErrorCodes.get(code) || arabicErrorMessages.get(message) ||
      (/[\u0600-\u06ff]/u.test(message) ? message : '');
  }

  if (!message) {
    const statusDefaults = {
      400: bi('The request could not be processed. Please check your input and try again.', 'تعذّرت معالجة الطلب. تحقّق من البيانات وحاول مجددًا.'),
      401: bi('Sign in required or your session expired. Please sign in again.', 'يلزم تسجيل الدخول أو انتهت صلاحية جلستك. سجّل الدخول مجددًا.'),
      403: bi('Security check or permission failed. Refresh and try again.', 'تعذّر التحقّق من الأمان أو الصلاحيات. حدّث الصفحة وحاول مجددًا.'),
      404: bi('The requested item could not be found.', 'تعذّر العثور على العنصر المطلوب.'),
      409: bi('State changed before this action completed. Please review the latest state.', 'تغيّرت الحالة قبل اكتمال هذا الإجراء. راجع الحالة الحالية.'),
      413: bi('The uploaded file is too large. Please try a smaller image file.', 'الملف المرفوع كبير جدًا. اختر صورة أصغر.'),
      415: bi('Unsupported file type. Please upload a JPEG, PNG, or WebP image.', 'نوع الملف غير مدعوم. ارفع صورة بصيغة JPEG أو PNG أو WebP.'),
      422: bi('The server rejected one or more fields. Please check your input.', 'رفض الخادم حقلًا أو أكثر. تحقّق من البيانات.'),
      500: bi('The storefront server encountered an internal error.', 'حدث خطأ داخلي في خادم المتجر.'),
      503: bi('The storefront service is temporarily unavailable. Please retry shortly.', 'خدمة المتجر غير متاحة مؤقتًا. حاول مجددًا بعد قليل.'),
    };
    message = statusDefaults[res.status] || bi(`Request failed (HTTP ${res.status}).`, `تعذّر إكمال الطلب (HTTP ${res.status}).`);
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
    const netErr = new Error(bi('Could not reach the Sightcart server. Check your connection and try again.', 'تعذّر الاتصال بخادم سايت كارت. تحقّق من اتصالك وحاول مجددًا.'));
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
