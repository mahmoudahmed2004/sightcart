import { apiFetch, profileApi } from '/assets/js/api.js';
import { initAuthDialog, openAuthDialog } from '/assets/js/auth-drawer.js';
import { initCopilotDrawer } from '/assets/js/copilot-drawer.js';
import { mountOpsView } from '/assets/js/ops-view.js';
import { enhanceProductView } from '/assets/js/product-enhancements.js';
import { mountProfileView } from '/assets/js/profile-view.js';
import { initReturnsDrawer } from '/assets/js/returns-drawer.js';
import { bootstrapSession, getSessionRouteSignal, getSessionState } from '/assets/js/session.js';
import {
  bi, collectionLabel, initializeLocaleShell, language, languageSwitchHref,
  locale, localizedProduct, statusLabel,
} from '/assets/js/i18n.js';
import arabic from '/assets/js/storefront-ar.js';
import { choosePhotoCrop } from '/assets/js/photo-crop.js';
import { initSavedProducts, renderSaveControl, renderSavedProducts, savedProductSlugs } from '/assets/js/saved-products.js';
import { initDeliveryQuote, renderDeliveryQuote } from '/assets/js/delivery-quote.js';
import { renderAboutView } from '/assets/js/about-view.js';

let choosingPhoto = false;
let savedLoading = false;
let savedLoadController = null;

function t(phrase) {
  return language === 'ar' && Object.hasOwn(arabic, phrase) ? arabic[phrase] : phrase;
}

let activeViewCleanup = null;
let activePdpCleanup = null;

  /* ========================================================================
     1. Constants & Storage Helpers
     ======================================================================== */

  const STORAGE_KEYS = {
    LAST_Q: 'sightcart:last_q',
    LAST_VIEWED: 'sightcart:last_viewed',
    LAST_VIEWED_TITLE: 'sightcart:last_viewed_title',
    GRID_MODE: 'sightcart:grid_mode',
  };

  const HERO_IMAGE_PATH = '/assets/hero.webp';
  const USD_FORMATTER = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
  });
  const COUNT_FORMATTER = new Intl.NumberFormat(locale);

  function storageGet(key) {
    try {
      return window.sessionStorage.getItem(key) || '';
    } catch (_err) {
      return '';
    }
  }

  function storageSet(key, value) {
    try {
      if (value) {
        window.sessionStorage.setItem(key, String(value));
      } else {
        window.sessionStorage.removeItem(key);
      }
    } catch (_err) {
      // Ignore storage quota or private-mode restrictions.
    }
  }

  function storageRemove(key) {
    try {
      window.sessionStorage.removeItem(key);
    } catch (_err) {
      // Ignore storage restrictions.
    }
  }

  function getPersistedContext() {
    return {
      q: storageGet(STORAGE_KEYS.LAST_Q).trim(),
      viewed: storageGet(STORAGE_KEYS.LAST_VIEWED).trim(),
      viewedTitle: storageGet(STORAGE_KEYS.LAST_VIEWED_TITLE).trim(),
    };
  }

  function persistSearchQuery(q) {
    const trimmed = String(q || '').trim();
    if (trimmed) {
      storageSet(STORAGE_KEYS.LAST_Q, trimmed);
    }
  }

  function persistViewedProduct(product) {
    if (!product) return;
    const token = String(product.slug || product.id || '').trim();
    if (!token) return;
    storageSet(STORAGE_KEYS.LAST_VIEWED, token);
    storageSet(STORAGE_KEYS.LAST_VIEWED_TITLE, String(localizedProduct(product).title || token));
  }

  function clearPersistedContext() {
    storageRemove(STORAGE_KEYS.LAST_Q);
    storageRemove(STORAGE_KEYS.LAST_VIEWED);
    storageRemove(STORAGE_KEYS.LAST_VIEWED_TITLE);
  }

  /* ========================================================================
     2. Formatting, Sanitization & Normalization Utilities
     ======================================================================== */

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(url, allowBlob) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
      return raw;
    }
    try {
      const parsed = new URL(raw, window.location.origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return raw;
      }
      if (allowBlob && parsed.protocol === 'blob:') {
        return raw;
      }
    } catch (_err) {
      return '';
    }
    return '';
  }

  function formatUsd(cents) {
    const numeric = Number(cents);
    if (!Number.isFinite(numeric)) {
      return '—';
    }
    return USD_FORMATTER.format(numeric / 100);
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatTimestamp(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    try {
      return new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date);
    } catch (_err) {
      return date.toLocaleString();
    }
  }

  function pluralize(count, singular, plural) {
    const n = Number(count) || 0;
    if (language === 'en') return n + ' ' + (n === 1 ? singular : plural);
    return COUNT_FORMATTER.format(n) + ' ' + t(n >= 3 && n <= 10 ? plural : singular);
  }

  function humanizeToken(token) {
    const text = String(token || '').trim();
    if (!text) return '';
    return text
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, function (c) {
        return c.toUpperCase();
      });
  }

  function createRequestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return (
      'req_' +
      Date.now().toString(36) +
      '_' +
      Math.random().toString(36).slice(2, 10)
    );
  }

  function getProductImages(product) {
    if (!product) return [];
    const seen = new Set();
    const list = [];
    const candidates = [];
    if (product.image) candidates.push(product.image);
    if (Array.isArray(product.images)) {
      for (let i = 0; i < product.images.length; i += 1) {
        candidates.push(product.images[i]);
      }
    }
    for (let i = 0; i < candidates.length; i += 1) {
      const clean = safeUrl(candidates[i], false);
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        list.push(clean);
      }
    }
    return list;
  }

  function getStockInfo(stock) {
    const n = Number(stock);
    if (!Number.isFinite(n) || n <= 0) {
      return { available: false, count: 0, tone: 'danger', shortClass: 'out', label: t("Out of stock") };
    }
    if (n <= 3) {
      return { available: true, count: n, tone: 'warn', shortClass: 'low', label: t("Only ") + n + t(" left") };
    }
    return { available: true, count: n, tone: 'success', shortClass: 'in', label: t("In stock (") + n + ')' };
  }

  function normalizeOrderItem(item) {
    const nested = item && item.product && typeof item.product === 'object' ? item.product : null;
    const quantity = Math.max(1, Number(item && item.quantity != null ? item.quantity : 1));
    const unitCentsRaw =
      item && item.unit_price_cents != null
        ? item.unit_price_cents
        : item && item.price_cents != null
          ? item.price_cents
          : nested && nested.price_cents != null
            ? nested.price_cents
            : null;
    const unitCents = unitCentsRaw != null && Number.isFinite(Number(unitCentsRaw)) ? Number(unitCentsRaw) : null;
    const lineCentsRaw =
      item && item.line_total_cents != null
        ? item.line_total_cents
        : item && item.total_cents != null
          ? item.total_cents
          : unitCents != null
            ? unitCents * quantity
            : null;
    const lineCents = lineCentsRaw != null && Number.isFinite(Number(lineCentsRaw)) ? Number(lineCentsRaw) : null;

    return {
      productId: item && item.product_id != null ? item.product_id : nested ? nested.id : '',
      slug: (item && item.slug) || (nested && nested.slug) || '',
      title: language === 'ar'
        ? item?.title_ar || nested?.title_ar || findProductById(item?.product_id ?? nested?.id)?.title_ar ||
          item?.title || nested?.title || t("Catalog item")
        : item?.title || nested?.title || t("Catalog item"),
      brand: (item && item.brand) || (nested && nested.brand) || '',
      image: safeUrl((item && item.image) || (nested && nested.image) || '', false),
      quantity: quantity,
      unitCents: unitCents,
      lineCents: lineCents,
    };
  }

  function classifyOrderStatus(statusRaw) {
    const raw = String(statusRaw || '').trim();
    const norm = raw.toLowerCase();

    if (
      norm === 'pending' ||
      norm === 'created' ||
      norm === 'reserved' ||
      norm === 'awaiting_payment' ||
      norm === 'pending_payment' ||
      norm === 'unpaid' ||
      norm === 'open' ||
      norm === 'new'
    ) {
      return {
        key: 'pending',
        raw: raw || 'pending',
        label: language === 'ar' ? statusLabel('pending') : raw ? humanizeToken(raw) : t("Awaiting payment"),
        tone: 'warn',
        canPay: true,
        canCancel: true,
        canRefund: false,
      };
    }

    if (
      norm === 'paid' ||
      norm === 'confirmed' ||
      norm === 'completed' ||
      norm === 'captured' ||
      norm === 'settled'
    ) {
      return {
        key: 'paid',
        raw: raw,
        label: bi(humanizeToken(raw), statusLabel('paid')),
        tone: 'success',
        canPay: false,
        canCancel: false,
        canRefund: true,
        canShip: true,
        canDeliver: false,
        canReturn: false,
      };
    }

    if (norm === 'shipped') {
      return {
        key: 'shipped',
        raw: raw,
        label: t("Shipped"),
        tone: 'info',
        canPay: false,
        canCancel: false,
        canRefund: false,
        canShip: false,
        canDeliver: true,
        canReturn: false,
      };
    }

    if (norm === 'delivered') {
      return {
        key: 'delivered',
        raw: raw,
        label: t("Delivered"),
        tone: 'success',
        canPay: false,
        canCancel: false,
        canRefund: false,
        canShip: false,
        canDeliver: false,
        canReturn: true,
      };
    }

    if (norm === 'expired') {
      return {
        key: 'expired',
        raw: raw,
        label: t("Expired"),
        tone: 'danger',
        canPay: false,
        canCancel: false,
        canRefund: false,
        canShip: false,
        canDeliver: false,
        canReturn: false,
      };
    }

    if (norm === 'cancelled' || norm === 'canceled') {
      return {
        key: 'cancelled',
        raw: raw,
        label: t("Cancelled"),
        tone: 'danger',
        canPay: false,
        canCancel: false,
        canRefund: false,
      };
    }

    if (norm === 'refunded') {
      return {
        key: 'refunded',
        raw: raw,
        label: t("Refunded"),
        tone: 'info',
        canPay: false,
        canCancel: false,
        canRefund: false,
      };
    }

    return {
      key: 'other',
      raw: raw || 'unknown',
      label: raw && language === 'en' ? humanizeToken(raw) : t("Unknown status"),
      tone: 'info',
      canPay: true,
      canCancel: true,
      canRefund: true,
    };
  }

  /* ========================================================================
     3. Same-Origin API Client (Exact Contract)
     ======================================================================== */

  async function requestJson(url, options) {
    return apiFetch(url, options || {});
  }

  const api = {
    getCatalog: function (params, signal) {
      const qs = new URLSearchParams({
        q: params && params.q ? params.q : '',
        collection: params && params.collection ? params.collection : '',
        rank: 'reranked',
      });
      return requestJson('/api/store/catalog?' + qs.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal,
      });
    },

    getProduct: function (slug, signal) {
      return requestJson('/api/store/products/' + encodeURIComponent(slug), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal,
      });
    },

    getHomeContext: function (params, signal) {
      const qs = new URLSearchParams({
        q: params && params.q ? params.q : '',
        viewed: params && params.viewed ? params.viewed : '',
      });
      return requestJson('/api/store/home-context?' + qs.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal,
      });
    },

    visualSearch: function (payload, signal) {
      const formData = new FormData();
      formData.append('image', payload.file);
      if (payload.q && String(payload.q).trim()) {
        formData.append('q', String(payload.q).trim());
      }
      if (payload.collection && String(payload.collection).trim()) {
        formData.append('collection', String(payload.collection).trim());
      }
      return requestJson('/api/store/visual-search', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: formData,
        signal: signal,
        skipCsrf: true,
      });
    },

    getCart: function (signal) {
      return requestJson('/api/cart', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal || getSessionRouteSignal(),
      });
    },

    setCartItem: function (productId, quantity) {
      return requestJson('/api/cart/items', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          product_id: productId,
          quantity: quantity,
        }),
      });
    },

    checkout: function (requestId, expectedTotalCents) {
      return requestJson('/api/checkout', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          request_id: requestId,
          expected_total_cents: expectedTotalCents,
        }),
      });
    },

    getOrders: function (signal) {
      return requestJson('/api/orders', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal,
      });
    },

    getOrder: function (id, signal) {
      return requestJson('/api/orders/' + encodeURIComponent(id), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal,
      });
    },

    orderAction: function (id, action, signal) {
      return requestJson(
        '/api/orders/' + encodeURIComponent(id) + '/' + encodeURIComponent(action),
        {
          method: 'POST',
          headers: { Accept: 'application/json' },
          signal: signal || getSessionRouteSignal(),
        }
      );
    },
  };

  /* ========================================================================
     4. Application State
     ======================================================================== */

  const state = {
    route: { view: 'catalog', q: '', collection: '' },
    collections: [],
    collectionsLoaded: false,

    catalog: {
      q: '',
      collection: '',
      products: [],
      total: 0,
      loading: false,
      loaded: false,
      error: null,
      heroProduct: null,
      heroProductRequested: false,
      abortController: null,
    },

    homeContext: {
      label: '',
      source: '',
      products: [],
      loading: false,
      loaded: false,
      error: null,
      abortController: null,
    },

    productDetail: {
      slug: '',
      product: null,
      rawPage: null,
      similar: [],
      complements: [],
      activeImageIndex: 0,
      selectedQty: 1,
      loading: false,
      error: null,
      abortController: null,
    },

    visual: {
      file: null,
      previewUrl: '',
      dimensions: null,
      q: '',
      collection: '',
      lastSubmittedQ: '',
      lastSubmittedCollection: '',
      loading: false,
      aborted: false,
      error: null,
      products: null,
      samePhotoId: null,
      abortController: null,
      requestSeq: 0,
    },

    cart: {
      items: [],
      subtotal_cents: 0,
      loading: false,
      loaded: false,
      error: null,
      pendingIds: new Set(),
    },

    checkout: {
      requestId: createRequestId(),
      cartSignature: '',
      submitting: false,
      error: null,
      totalChangedNotice: false,
    },

    orders: {
      list: [],
      loading: false,
      loaded: false,
      error: null,
      abortController: null,
    },

    orderDetail: {
      id: '',
      order: null,
      loading: false,
      error: null,
      actionPending: '',
      actionError: null,
      abortController: null,
    },

    productIndex: new Map(),
    slugIndex: new Map(),
    ui: {
      heroEntered: false,
      lastCartCount: 0,
      pendingTransitionSlug: '',
      transitionClaimed: false,
      gridMode: storageGet(STORAGE_KEYS.GRID_MODE) || 'large',
      sortBy: 'featured',
      homeLimit: 24,
      quickViewId: '',
      quickViewQty: 1,
    },
  };

  /* DOM References */
  const dom = {
    appRoot: document.getElementById('app-root'),
    main: document.getElementById('main-content'),
    headerNav: document.getElementById('header-nav'),
    searchForm: document.getElementById('header-search-form'),
    searchInput: document.getElementById('header-search-input'),
    searchClear: document.getElementById('header-search-clear'),
    photoBtn: document.getElementById('nav-photo-btn'),
    copilotBtn: document.getElementById('nav-copilot-btn'),
    ordersBtn: document.getElementById('nav-orders-btn'),
    profileBtn: document.getElementById('nav-profile-btn'),
    opsBtn: document.getElementById('nav-ops-btn'),
    accountBtn: document.getElementById('nav-account-btn'),
    cartBtn: document.getElementById('nav-cart-btn'),
    cartCount: document.getElementById('header-cart-count'),
    toastStack: document.getElementById('toast-stack'),
    livePolite: document.getElementById('live-polite'),
    liveAssertive: document.getElementById('live-assertive'),
    homeVisualInput: document.getElementById('home-visual-input'),
    quickDialog: document.getElementById('quick-view-dialog'),
    quickDialogBody: document.getElementById('quick-view-body'),
    photoDialog: document.getElementById('photo-search-dialog'),
    photoDialogBody: document.getElementById('photo-dialog-body'),
  };

  function indexProducts(products) {
    if (!Array.isArray(products)) return;
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (p && p.id != null) {
        state.productIndex.set(String(p.id), p);
      }
      if (p && p.slug) {
        state.slugIndex.set(String(p.slug), p);
      }
    }
  }

  function findProductById(productId) {
    const key = String(productId);
    if (state.productIndex.has(key)) {
      return state.productIndex.get(key);
    }
    for (let i = 0; i < state.cart.items.length; i += 1) {
      const item = state.cart.items[i];
      if (item && item.product && String(item.product.id) === key) {
        return item.product;
      }
    }
    return null;
  }

  function getCollectionLabel(collectionId) {
    if (!collectionId) return t("All objects");
    const collection = state.collections.find((item) => String(item.id) === String(collectionId));
    return collectionLabel(collectionId, collection?.label || humanizeToken(collectionId));
  }

  function getCartQuantityForProduct(productId) {
    const key = String(productId);
    for (let i = 0; i < state.cart.items.length; i += 1) {
      const item = state.cart.items[i];
      if (item && item.product && String(item.product.id) === key) {
        return Number(item.quantity) || 0;
      }
    }
    return 0;
  }

  function getCartTotalCount() {
    let total = 0;
    for (let i = 0; i < state.cart.items.length; i += 1) {
      total += Number(state.cart.items[i].quantity) || 0;
    }
    return total;
  }

  function computeCartSignature(cartData) {
    const items = Array.isArray(cartData.items) ? cartData.items : [];
    const parts = items.map(function (it) {
      return String(it.product ? it.product.id : '') + ':' + String(it.quantity || 0);
    });
    return parts.join(',') + '|' + String(cartData.subtotal_cents || 0);
  }

  function applyCartResponse(data) {
    const items = Array.isArray(data && data.items) ? data.items : [];
    const subtotal = Number(data && data.subtotal_cents != null ? data.subtotal_cents : 0);
    state.cart.items = items;
    state.cart.subtotal_cents = Number.isFinite(subtotal) ? subtotal : 0;
    state.cart.loaded = true;
    state.cart.error = null;

    items.forEach(function (it) {
      if (it && it.product) indexProducts([it.product]);
    });

    const nextSig = computeCartSignature(state.cart);
    if (nextSig !== state.checkout.cartSignature) {
      state.checkout.cartSignature = nextSig;
      state.checkout.requestId = createRequestId();
    }

    syncHeaderCartBadge();
  }

  /* ========================================================================
     5. Accessibility Announcements & Toasts
     ======================================================================== */

  function announce(message, assertive) {
    const target = assertive ? dom.liveAssertive : dom.livePolite;
    if (!target) return;
    target.textContent = '';
    window.setTimeout(function () {
      target.textContent = String(message || '');
    }, 20);
  }

  let supportsDisplayTransition;
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS || typeof window.CSS.supports !== 'function' || !window.CSS.supports('transition-behavior', 'allow-discrete') || !document.body) {
      supportsDisplayTransition = false;
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    window.getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = window.getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDisplayTransition;
  }

  function showToast(message, options) {
    const opts = options || {};
    const tone = opts.tone || 'info';
    const duration = opts.duration != null ? opts.duration : 4500;

    announce([opts.title, message].filter(Boolean).join(' · '), tone === 'error');

    if (!dom.toastStack) return;

    const toast = document.createElement('div');
    toast.className = 'toast' + (tone === 'error' ? ' toast--error' : tone === 'success' ? ' toast--success' : '');
    toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');

    const icon = document.createElement('span');
    icon.className = 'toast__icon';
    icon.setAttribute('aria-hidden', 'true');
    toast.appendChild(icon);

    const body = document.createElement('div');
    body.className = 'toast__body';
    if (opts.title) {
      const title = document.createElement('strong');
      title.className = 'toast__title';
      title.textContent = opts.title;
      body.appendChild(title);
    }
    const textSpan = document.createElement('bdi');
    textSpan.className = 'toast__message';
    textSpan.textContent = message;
    body.appendChild(textSpan);
    toast.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'toast__actions';

    if (opts.actionLabel && opts.actionHref) {
      const actionLink = document.createElement('a');
      actionLink.className = 'toast__action';
      actionLink.href = opts.actionHref;
      actionLink.textContent = opts.actionLabel;
      actionLink.addEventListener('click', function () {
        removeToast();
      });
      actions.appendChild(actionLink);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast__close';
    closeBtn.setAttribute('aria-label', t("Dismiss notification"));
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', removeToast);
    actions.appendChild(closeBtn);

    toast.appendChild(actions);
    dom.toastStack.appendChild(toast);

    while (dom.toastStack.children.length > 3) {
      dom.toastStack.removeChild(dom.toastStack.firstChild);
    }

    let timer = null;
    let closing = false;
    async function removeToast() {
      if (closing) return;
      closing = true;
      if (timer) window.clearTimeout(timer);
      if (!toast.parentNode) return;

      if (canTransitionDisplay()) {
        toast.hidden = true;
      } else {
        toast.setAttribute('data-closing', '');
      }

      const animations = typeof toast.getAnimations === 'function' ? toast.getAnimations() : [];
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map(function (a) { return a.finished; })),
          new Promise(function (r) { window.setTimeout(r, 400); }),
        ]);
      }

      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    }

    function pauseToast() {
      window.clearTimeout(timer);
    }
    function scheduleToast() {
      pauseToast();
      if (!closing && duration > 0 && !toast.matches(':hover, :focus-within')) {
        timer = window.setTimeout(removeToast, duration);
      }
    }
    toast.addEventListener('pointerenter', pauseToast);
    toast.addEventListener('focusin', pauseToast);
    toast.addEventListener('pointerleave', scheduleToast);
    toast.addEventListener('focusout', () => queueMicrotask(scheduleToast));
    scheduleToast();
  }

  /* ========================================================================
     6. Router & Browser History
     ======================================================================== */

  function isSpaPathname(pathname) {
    const clean = String(pathname || '/').replace(/\/index\.html$/i, '/');
    return (
      clean === '/' ||
      clean === '/store' ||
      clean === '/store/' ||
      /^\/store\/p\/[^/]+\/?$/i.test(clean)
    );
  }

  function parseRouteFromUrl(urlStr) {
    const url = new URL(urlStr || window.location.href, window.location.origin);
    const params = url.searchParams;
    const productSlug = (params.get('product') || '').trim();
    const viewSlug = (params.get('slug') || '').trim();
    const orderId = (params.get('order') || '').trim();
    const view = (params.get('view') || '').trim();
    const tab = (params.get('tab') || '').trim();
    const q = (params.get('q') || '').trim();
    const collection = (params.get('collection') || '').trim();

    if (view === 'product' && viewSlug) {
      return { view: 'product', slug: viewSlug };
    }
    if (productSlug) {
      return { view: 'product', slug: productSlug };
    }
    const pathMatch = url.pathname.match(/^\/store\/p\/([^/]+)\/?$/i);
    if (pathMatch && !view && !orderId) {
      return { view: 'product', slug: decodeURIComponent(pathMatch[1]) };
    }
    if (orderId) {
      return { view: 'order', id: orderId };
    }
    if (view === 'profile') {
      return { view: 'profile', tab: tab };
    }
    if (view === 'ops') {
      return { view: 'ops' };
    }
    if (view === 'visual') {
      return { view: 'visual', q: q, collection: collection };
    }
    if (view === 'cart') {
      return { view: 'cart' };
    }
    if (view === 'saved' || view === 'about') {
      return { view };
    }
    if (view === 'orders') {
      return { view: 'orders' };
    }
    return { view: 'catalog', q: q, collection: collection };
  }

  function buildRouteUrl(route) {
    const currentPath = window.location.pathname || '/';
    const base = currentPath === '/store/' ? '/store/' : '/';
    const params = new URLSearchParams();
    if (language === 'ar') params.set('lang', 'ar');

    if (route.view === 'product' && route.slug) {
      params.set('product', route.slug);
    } else if (route.view === 'order' && route.id) {
      params.set('order', route.id);
    } else if (route.view === 'profile') {
      params.set('view', 'profile');
      if (route.tab) params.set('tab', route.tab);
    } else if (route.view === 'ops') {
      params.set('view', 'ops');
    } else if (route.view === 'visual') {
      params.set('view', 'visual');
      if (route.q) params.set('q', route.q);
      if (route.collection) params.set('collection', route.collection);
    } else if (route.view === 'cart') {
      params.set('view', 'cart');
    } else if (['orders', 'saved', 'about'].includes(route.view)) {
      params.set('view', route.view);
    } else {
      if (route.q) params.set('q', route.q);
      if (route.collection) params.set('collection', route.collection);
    }

    const qs = params.toString();
    return qs ? base + '?' + qs : base;
  }

  function routesEqual(a, b) {
    if (!a || !b || a.view !== b.view) return false;
    if (a.view === 'product') return a.slug === b.slug;
    if (a.view === 'order') return String(a.id) === String(b.id);
    if (a.view === 'profile') return (a.tab || '') === (b.tab || '');
    if (a.view === 'catalog' || a.view === 'visual') {
      return (a.q || '') === (b.q || '') && (a.collection || '') === (b.collection || '');
    }
    return true;
  }

  function prefersReducedMotion() {
    return Boolean(
      window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function clearTransitionClasses() {
    state.ui.pendingTransitionSlug = '';
    if (!dom.appRoot) return;
    dom.appRoot.querySelectorAll('.is-transitioning').forEach(function (el) {
      el.classList.remove('is-transitioning');
    });
  }

  function navigate(route, options) {
    const opts = options || {};
    const targetUrl = buildRouteUrl(route);
    const sameRoute = routesEqual(state.route, route);

    if (opts.replace || sameRoute) {
      window.history.replaceState({ route: route }, '', targetUrl);
    } else {
      window.history.pushState({ route: route }, '', targetUrl);
    }

    const runRoute = function () {
      enterRoute(route, {
        scrollTop: opts.scrollTop !== false,
        focusMain: false,
      });
    };

    const shouldFocus = opts.focusMain !== false;

    if (
      !sameRoute &&
      typeof document.startViewTransition === 'function' &&
      !prefersReducedMotion()
    ) {
      try {
        const transition = document.startViewTransition(runRoute);
        transition.finished.finally(function () {
          clearTransitionClasses();
          if (shouldFocus) {
            focusCurrentViewHeading();
          }
        });
        return;
      } catch (_err) {
        // Fallback if view transition fails.
      }
    }

    runRoute();
    clearTransitionClasses();
    if (shouldFocus) {
      focusCurrentViewHeading();
    }
  }

  function enterRoute(route, options) {
    const opts = options || {};
    savedLoadController?.abort();
    state.route = route;

    syncHeaderControls();
    updateDocumentTitle();

    if (route.view === 'catalog') {
      if (route.q) {
        persistSearchQuery(route.q);
      }
      loadCatalog(route.q || '', route.collection || '');
      if (!route.q && !route.collection) {
        loadHomeContext();
      }
    } else if (route.view === 'product') {
      ensureCollectionsLoaded();
      loadProductDetail(route.slug);
    } else if (route.view === 'visual') {
      ensureCollectionsLoaded();
      if (route.q !== undefined && route.q !== state.visual.q && !state.visual.file) {
        state.visual.q = route.q;
      }
      if (route.collection !== undefined && route.collection !== state.visual.collection && !state.visual.file) {
        state.visual.collection = route.collection;
      }
      render();
    } else if (route.view === 'cart') {
      ensureCollectionsLoaded();
      state.checkout.error = null;
      state.checkout.totalChangedNotice = false;
      loadCart();
      render();
    } else if (route.view === 'saved') {
      loadSavedProducts();
    } else if (route.view === 'about') {
      render();
    } else if (route.view === 'orders') {
      ensureCollectionsLoaded();
      loadOrders();
    } else if (route.view === 'order') {
      ensureCollectionsLoaded();
      loadOrderDetail(route.id);
    } else if (route.view === 'profile' || route.view === 'ops') {
      ensureCollectionsLoaded();
      render();
    }

    if (opts.scrollTop) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }

    if (opts.focusMain) {
      focusCurrentViewHeading();
    }
  }

  function focusCurrentViewHeading() {
    window.requestAnimationFrame(function () {
      const heading = dom.appRoot && dom.appRoot.querySelector('h1');
      if (heading) {
        if (!heading.hasAttribute('tabindex')) {
          heading.setAttribute('tabindex', '-1');
        }
        heading.focus({ preventScroll: true });
      } else if (dom.main) {
        dom.main.focus({ preventScroll: true });
      }
    });
  }

  function updateDocumentTitle() {
    const r = state.route;
    let title = 'Sightcart';
    if (r.view === 'catalog') {
      if (r.q) {
        title = t("Search “") + r.q + t("” — Sightcart");
      } else if (r.collection) {
        title = getCollectionLabel(r.collection) + ' — Sightcart';
      } else {
        title = t("Sightcart — Visual Storefront");
      }
    } else if (r.view === 'visual') {
      title = t("Photo search — Sightcart");
    } else if (r.view === 'product') {
      title =
        state.productDetail.product && state.productDetail.product.slug === r.slug
          ? localizedProduct(state.productDetail.product).title + ' — Sightcart'
          : t("Product — Sightcart");
    } else if (r.view === 'cart') {
      const count = getCartTotalCount();
      title = (count > 0 ? t("Bag (") + count + ')' : t("Bag")) + ' — Sightcart';
    } else if (r.view === 'orders') {
      title = t("Orders — Sightcart");
    } else if (r.view === 'order') {
      title = t("Order ") + r.id + ' — Sightcart';
    } else if (r.view === 'profile') {
      title = t("Profile Hub — Sightcart");
    } else if (r.view === 'ops') {
      title = t("Operations Console — Sightcart");
    }
    if (r.view === 'saved') title = bi('Saved products — Sightcart', 'المنتجات المحفوظة — Sightcart');
    if (r.view === 'about') title = bi('About Sightcart', 'عن Sightcart');
    document.title = title;
  }

  /* ========================================================================
     7. Data Loaders & Action Handlers
     ======================================================================== */

  function pickHeroProduct(products) {
    if (!Array.isArray(products) || products.length === 0) return null;
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      const hay = (String(p.slug || '') + ' ' + String(p.title || '')).toLowerCase();
      if (hay.includes('aiden')) {
        return p;
      }
    }
    return null;
  }

  async function ensureHeroProductLoaded() {
    if (state.catalog.heroProduct || state.catalog.heroProductRequested) return;
    state.catalog.heroProductRequested = true;
    try {
      const data = await api.getCatalog({ q: '', collection: 'home' });
      if (Array.isArray(data.products)) {
        indexProducts(data.products);
        const picked = pickHeroProduct(data.products);
        if (picked) {
          state.catalog.heroProduct = picked;
          if (state.route.view === 'catalog' && !state.route.q) {
            render();
          }
        }
      }
    } catch (_err) {
      state.catalog.heroProductRequested = false;
    }
  }

  async function ensureCollectionsLoaded() {
    if (state.collectionsLoaded) return;
    try {
      const data = await api.getCatalog({ q: '', collection: '' });
      if (Array.isArray(data.collections)) {
        state.collections = data.collections;
        state.collectionsLoaded = true;
        syncHeaderNav();
        if (state.route.view === 'visual') {
          render();
        }
      }
      if (Array.isArray(data.products)) {
        indexProducts(data.products);
        if (language === 'ar' && state.route.view === 'order') render();
        if (!state.catalog.heroProduct) {
          const picked = pickHeroProduct(data.products);
          if (picked) {
            state.catalog.heroProduct = picked;
          }
        }
      }
    } catch (_err) {
      // Non-blocking background metadata load.
    }
  }

  async function loadCatalog(q, collection) {
    if (state.catalog.abortController) {
      state.catalog.abortController.abort();
    }
    const controller = new AbortController();
    const hasWarmCache =
      state.catalog.loaded &&
      state.catalog.q === q &&
      state.catalog.collection === collection &&
      state.catalog.products.length > 0;

    state.catalog.abortController = controller;
    state.catalog.q = q;
    state.catalog.collection = collection;
    state.catalog.loading = !hasWarmCache;
    state.catalog.error = null;
    render();

    try {
      const data = await api.getCatalog({ q: q, collection: collection }, controller.signal);
      if (state.catalog.abortController !== controller) return;

      const products = Array.isArray(data.products) ? data.products : [];
      state.catalog.products = products;
      state.catalog.total =
        data.total != null && Number.isFinite(Number(data.total))
          ? Number(data.total)
          : products.length;
      state.catalog.loading = false;
      state.catalog.loaded = true;
      state.catalog.error = null;

      if (Array.isArray(data.collections) && data.collections.length > 0) {
        state.collections = data.collections;
        state.collectionsLoaded = true;
      }

      indexProducts(products);

      const picked = pickHeroProduct(products);
      if (picked) {
        state.catalog.heroProduct = picked;
      } else if (!q && !state.catalog.heroProduct) {
        ensureHeroProductLoaded();
      }

      syncHeaderNav();
      updateDocumentTitle();
      render();

      if (q) {
        announce(
          t("Found ") + pluralize(state.catalog.total, 'object', 'objects') + t(" for ") + q + '.'
        );
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.catalog.abortController !== controller) return;
      state.catalog.loading = false;
      state.catalog.error = err.message || t("Could not load catalog.");
      render();
      announce(state.catalog.error, true);
    }
  }

  async function loadSavedProducts() {
    savedLoadController?.abort();
    const controller = new AbortController();
    savedLoadController = controller;
    const slugs = savedProductSlugs();
    savedLoading = slugs.length > 0;
    render();
    if (!savedLoading) return;
    try {
      const catalog = await api.getCatalog({}, controller.signal);
      if (controller.signal.aborted) return;
      const wanted = new Set(slugs);
      indexProducts(catalog.products.filter((product) => wanted.has(product.slug)));
    } catch {
      // The saved list remains available from this browser while the catalog reconnects.
    } finally {
      if (!controller.signal.aborted) {
        savedLoading = false;
        render();
      }
    }
  }

  async function loadHomeContext() {
    if (state.homeContext.abortController) {
      state.homeContext.abortController.abort();
    }
    const controller = new AbortController();
    state.homeContext.abortController = controller;
    state.homeContext.loading = true;
    state.homeContext.error = null;

    const ctx = getPersistedContext();

    try {
      const data = await api.getHomeContext(
        { q: ctx.q, viewed: ctx.viewed },
        controller.signal
      );
      if (state.homeContext.abortController !== controller) return;

      const products = Array.isArray(data.products) ? data.products : [];
      state.homeContext.label = String(data.label || '').trim();
      state.homeContext.source = String(data.source || '').trim();
      state.homeContext.products = products;
      state.homeContext.loading = false;
      state.homeContext.loaded = true;
      state.homeContext.error = null;

      indexProducts(products);
      if (state.route.view === 'catalog' && !state.route.q && !state.route.collection) {
        render();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.homeContext.abortController !== controller) return;
      state.homeContext.loading = false;
      state.homeContext.error = err.message || t("Could not load home picks.");
      if (state.route.view === 'catalog' && !state.route.q && !state.route.collection) {
        render();
      }
    }
  }

  async function loadProductDetail(slug) {
    if (state.productDetail.abortController) {
      state.productDetail.abortController.abort();
    }
    const controller = new AbortController();
    state.productDetail.abortController = controller;
    const cachedProduct = state.slugIndex.get(String(slug)) || null;
    state.productDetail.slug = slug;
    state.productDetail.product = cachedProduct;
    state.productDetail.rawPage = null;
    state.productDetail.similar = [];
    state.productDetail.complements = [];
    state.productDetail.activeImageIndex = 0;
    state.productDetail.selectedQty = 1;
    state.productDetail.loading = !cachedProduct;
    state.productDetail.error = null;
    if (cachedProduct) {
      persistViewedProduct(cachedProduct);
      updateDocumentTitle();
    }
    render();

    try {
      const data = await api.getProduct(slug, controller.signal);
      if (state.productDetail.abortController !== controller) return;

      const product = data && data.product ? data.product : null;
      if (!product) {
        throw new Error(t("Product details were empty."));
      }

      state.productDetail.product = product;
      state.productDetail.rawPage = data;
      state.productDetail.similar = Array.isArray(data.similar) ? data.similar : [];
      state.productDetail.complements = Array.isArray(data.complements) ? data.complements : [];
      state.productDetail.activeImageIndex = 0;
      state.productDetail.selectedQty = 1;
      state.productDetail.loading = false;
      state.productDetail.error = null;

      indexProducts([product]);
      state.productDetail.similar.forEach(function (entry) {
        if (entry && entry.product) indexProducts([entry.product]);
      });
      state.productDetail.complements.forEach(function (entry) {
        if (entry && entry.product) indexProducts([entry.product]);
      });

      persistViewedProduct(product);
      updateDocumentTitle();
      render();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.productDetail.abortController !== controller) return;
      state.productDetail.loading = false;
      state.productDetail.error = err.message || t("Could not load product details.");
      render();
      announce(state.productDetail.error, true);
    }
  }

  /* Visual Search Actions */

  async function selectVisualPhoto(file, onSelected = setVisualFile) {
    if (!file || choosingPhoto) return;
    choosingPhoto = true;
    const route = state.route;
    try {
      const selected = await choosePhotoCrop(file);
      if (selected && state.route === route) onSelected(selected);
    } catch {
      showToast(bi('Could not open the photo editor. Try another image.', 'تعذّر فتح محرّر الصورة. جرّب صورة أخرى.'), { tone: 'error' });
    } finally {
      choosingPhoto = false;
    }
  }

  function setVisualFile(file) {
    if (!file) return;

    if (file.size === 0) {
      state.visual.error = t("The selected file is empty. Please choose a valid image.");
      render();
      announce(state.visual.error, true);
      return;
    }

    const extOk = /\.(jpe?g|png|webp|gif|avif)$/i.test(String(file.name || ''));
    if (file.type && !file.type.startsWith('image/') && !extOk) {
      state.visual.error = t("Please upload an image file (JPEG, PNG, WebP, or GIF).");
      render();
      announce(state.visual.error, true);
      return;
    }

    if (state.visual.previewUrl) {
      URL.revokeObjectURL(state.visual.previewUrl);
    }

    const previewUrl = URL.createObjectURL(file);
    state.visual.file = file;
    state.visual.previewUrl = previewUrl;
    state.visual.dimensions = null;
    state.visual.error = null;
    state.visual.aborted = false;

    const probe = new Image();
    probe.onload = function () {
      if (state.visual.previewUrl === previewUrl) {
        state.visual.dimensions = {
          width: probe.naturalWidth,
          height: probe.naturalHeight,
        };
        if (state.route.view === 'visual') {
          const metaEl = document.getElementById('visual-ref-meta');
          if (metaEl) {
            metaEl.textContent = formatVisualFileMeta(file, state.visual.dimensions);
          }
        }
      }
    };
    probe.src = previewUrl;

    executeVisualSearch();
  }

  function clearVisualPhoto() {
    if (state.visual.abortController) {
      state.visual.abortController.abort();
      state.visual.abortController = null;
    }
    if (state.visual.previewUrl) {
      URL.revokeObjectURL(state.visual.previewUrl);
    }
    state.visual.file = null;
    state.visual.previewUrl = '';
    state.visual.dimensions = null;
    state.visual.loading = false;
    state.visual.aborted = false;
    state.visual.error = null;
    state.visual.products = null;
    state.visual.samePhotoId = null;
    state.visual.lastSubmittedQ = '';
    state.visual.lastSubmittedCollection = '';
    render();
    announce(t("Reference photo removed."));
  }

  function abortVisualSearch() {
    if (state.visual.abortController) {
      state.visual.abortController.abort();
      state.visual.abortController = null;
    }
    state.visual.loading = false;
    state.visual.aborted = true;
    state.visual.error = null;
    render();
    announce(t("Photo search cancelled."));
  }

  async function executeVisualSearch() {
    if (!state.visual.file) {
      state.visual.error = t("Upload a reference photo first, then refine with words or a collection.");
      render();
      announce(state.visual.error, true);
      const pickBtn = dom.appRoot && dom.appRoot.querySelector('[data-action="visual-pick"]');
      if (pickBtn) pickBtn.focus();
      return;
    }

    if (state.visual.abortController) {
      state.visual.abortController.abort();
    }

    const controller = new AbortController();
    const seq = ++state.visual.requestSeq;
    const q = String(state.visual.q || '').trim();
    const collection = String(state.visual.collection || '').trim();

    state.visual.abortController = controller;
    state.visual.loading = true;
    state.visual.aborted = false;
    state.visual.error = null;
    state.visual.lastSubmittedQ = q;
    state.visual.lastSubmittedCollection = collection;

    if (state.route.view === 'visual') {
      const nextRoute = { view: 'visual', q: q, collection: collection };
      window.history.replaceState({ route: nextRoute }, '', buildRouteUrl(nextRoute));
      state.route = nextRoute;
    }

    render();
    announce(q ? t("Searching visual matches refined by ") + q + '.' : t("Searching visual matches for your photo."));

    try {
      const data = await api.visualSearch(
        {
          file: state.visual.file,
          q: q,
          collection: collection,
        },
        controller.signal
      );

      if (seq !== state.visual.requestSeq) return;

      const products = Array.isArray(data && data.products) ? data.products : [];
      state.visual.products = products;
      state.visual.samePhotoId =
        data && data.same_photo_id != null && data.same_photo_id !== ''
          ? data.same_photo_id
          : null;
      state.visual.loading = false;
      state.visual.aborted = false;
      state.visual.error = null;
      state.visual.abortController = null;

      indexProducts(products);
      render();

      if (products.length > 0) {
        announce(t("Found ") + pluralize(products.length, 'visual match', 'visual matches') + '.');
      } else {
        announce(t("No visual matches found for this photo and filter."));
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return;
      }
      if (seq !== state.visual.requestSeq) return;

      state.visual.loading = false;
      state.visual.aborted = false;
      state.visual.abortController = null;
      state.visual.error = err.message || t("Visual search failed. Please try again.");
      render();
      announce(state.visual.error, true);
    }
  }

  /* Cart & Checkout Actions */

  async function loadCart() {
    state.cart.loading = true;
    state.cart.error = null;
    if (state.route.view === 'cart') {
      render();
    }

    try {
      const data = await api.getCart();
      state.cart.loading = false;
      applyCartResponse(data);
      if (state.route.view === 'cart' || state.route.view === 'product' || state.route.view === 'catalog' || state.route.view === 'visual') {
        render();
      }
    } catch (err) {
      state.cart.loading = false;
      state.cart.error = err.message || t("Could not load shopping bag.");
      if (state.route.view === 'cart') {
        render();
      }
    }
  }

  async function setCartQuantity(productId, targetQuantity, options) {
    const opts = options || {};
    const key = String(productId);
    if (state.cart.pendingIds.has(key)) return;

    const cleanQty = Math.max(0, Math.floor(Number(targetQuantity) || 0));
    state.cart.pendingIds.add(key);
    state.checkout.error = null;
    state.checkout.totalChangedNotice = false;
    render();

    try {
      const data = await api.setCartItem(productId, cleanQty);
      state.cart.pendingIds.delete(key);
      applyCartResponse(data);
      updateDocumentTitle();
      render();

      if (opts.toastMessage) {
        showToast(opts.toastMessage, {
          tone: 'success',
          title: opts.toastTitle,
          actionLabel: opts.showBagLink ? bi('View bag', 'افتح السلة') : '',
          actionHref: opts.showBagLink ? '/?view=cart' : '',
        });
      }
    } catch (err) {
      state.cart.pendingIds.delete(key);
      if (err && err.status === 409) {
        await loadCart();
      } else {
        render();
      }
      showToast(err.message || t("Could not update your bag."), { tone: 'error' });
    }
  }

  function addProductToBag(product, delta) {
    if (!product) return;
    const stock = Number(product.stock) || 0;
    if (stock <= 0) {
      showToast(localizedProduct(product).title + t(" is currently out of stock."), { tone: 'error' });
      return;
    }
    const existing = getCartQuantityForProduct(product.id);
    if (existing >= stock) {
      showToast(
        t("Maximum available stock (") + stock + t(") for ") + localizedProduct(product).title + t(" is already in your bag."),
        { tone: 'info', actionLabel: t("Open bag →"), actionHref: '/?view=cart' }
      );
      return;
    }
    const nextQty = Math.min(stock, existing + Math.max(1, Number(delta) || 1));
    const addedCount = nextQty - existing;
    setCartQuantity(product.id, nextQty, {
      toastTitle: bi('Added to your bag', 'تمت الإضافة للسلة'),
      toastMessage: (addedCount > 1 ? COUNT_FORMATTER.format(addedCount) + ' × ' : '') + localizedProduct(product).title,
      showBagLink: state.route.view !== 'cart',
    });
  }

  async function submitSandboxCheckout() {
    if (state.checkout.submitting) return;
    if (!state.cart.items.length) {
      showToast(t("Your bag is empty."), { tone: 'error' });
      return;
    }

    state.checkout.submitting = true;
    state.checkout.error = null;
    state.checkout.totalChangedNotice = false;
    render();

    const reqId = state.checkout.requestId;
    const expectedTotal = state.cart.subtotal_cents;

    try {
      const order = await api.checkout(reqId, expectedTotal);
      state.checkout.submitting = false;
      state.checkout.requestId = createRequestId();

      const unwrapped = order && order.order ? order.order : order;
      if (unwrapped && unwrapped.id != null) {
        state.orderDetail.id = String(unwrapped.id);
        state.orderDetail.order = unwrapped;
        state.orderDetail.loading = false;
        state.orderDetail.error = null;
        state.orderDetail.actionError = null;
      }

      // Refresh cart from server (backend clears bag after checkout).
      loadCart();

      showToast(t("Sandbox order placed — no payment card charged."), { tone: 'success' });

      if (unwrapped && unwrapped.id != null) {
        navigate({ view: 'order', id: String(unwrapped.id) });
      } else {
        navigate({ view: 'orders' });
      }
    } catch (err) {
      state.checkout.submitting = false;
      state.checkout.error = err.message || t("Sandbox checkout could not be completed.");

      if (err && err.status === 409) {
        state.checkout.totalChangedNotice = true;
        await loadCart();
      } else {
        render();
      }
      announce(state.checkout.error, true);
    }
  }

  /* Orders Actions */

  async function loadOrders() {
    if (state.orders.abortController) {
      state.orders.abortController.abort();
    }
    const controller = new AbortController();
    state.orders.abortController = controller;
    state.orders.loading = true;
    state.orders.error = null;
    render();

    try {
      const data = await api.getOrders(controller.signal);
      if (state.orders.abortController !== controller) return;

      const list = Array.isArray(data)
        ? data
        : Array.isArray(data && data.orders)
          ? data.orders
          : [];
      state.orders.list = list;
      state.orders.loading = false;
      state.orders.loaded = true;
      state.orders.error = null;
      render();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.orders.abortController !== controller) return;
      state.orders.loading = false;
      state.orders.error = err.message || t("Could not load orders.");
      render();
      announce(state.orders.error, true);
    }
  }

  async function loadOrderDetail(id, silent) {
    if (state.orderDetail.abortController) {
      state.orderDetail.abortController.abort();
    }
    const controller = new AbortController();
    state.orderDetail.abortController = controller;
    state.orderDetail.id = String(id);
    if (!silent) {
      const hasCached = state.orderDetail.order && String(state.orderDetail.order.id) === String(id);
      if (!hasCached) {
        state.orderDetail.order = null;
      }
      state.orderDetail.loading = !hasCached;
    }
    state.orderDetail.error = null;
    state.orderDetail.actionError = null;
    render();

    try {
      const data = await api.getOrder(id, controller.signal);
      if (state.orderDetail.abortController !== controller) return;

      const order = data && data.order ? data.order : data;
      state.orderDetail.order = order;
      state.orderDetail.loading = false;
      state.orderDetail.error = null;
      render();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.orderDetail.abortController !== controller) return;
      state.orderDetail.loading = false;
      state.orderDetail.error = err.message || t("Could not load order details.");
      render();
      announce(state.orderDetail.error, true);
    }
  }

  async function runOrderLifecycleAction(id, action) {
    if (state.orderDetail.actionPending) return;
    state.orderDetail.actionPending = action;
    state.orderDetail.actionError = null;
    render();

    const labels = {
      pay: t("Sandbox payment recorded for this order."),
      cancel: t("Sandbox order cancelled."),
      refund: t("Sandbox refund processed for this order."),
      ship: t("Sandbox shipment recorded."),
      deliver: t("Sandbox delivery recorded."),
    };

    try {
      const sig = getSessionRouteSignal();
      const data =
        action === 'ship' || action === 'deliver'
          ? await profileApi.simulateFulfillment(id, action, { signal: sig })
          : await api.orderAction(id, action, sig);
      const updated = data && data.order ? data.order : data;
      state.orderDetail.actionPending = '';
      state.orderDetail.order = updated;
      state.orderDetail.actionError = null;

      // Keep orders list cache consistent if already loaded.
      if (Array.isArray(state.orders.list) && updated && updated.id != null) {
        state.orders.list = state.orders.list.map(function (entry) {
          return String(entry.id) === String(updated.id) ? updated : entry;
        });
      }

      render();
      showToast(labels[action] || t("Order updated."), { tone: 'success' });
    } catch (err) {
      state.orderDetail.actionPending = '';
      state.orderDetail.actionError = err.message || t("Could not update order status.");
      render();
      announce(state.orderDetail.actionError, true);
    }
  }

  /* ========================================================================
     8. View Renderers
     ======================================================================== */

  function syncHeaderNav() {
    if (!dom.headerNav) return;
    const isCatalog = state.route.view === 'catalog';
    const activeCol = isCatalog ? state.route.collection || '' : '';
    const isAllActive = isCatalog && !activeCol && !state.route.q;

    let html =
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '" class="header-nav__link' +
      (isAllActive ? ' is-active' : '') +
      '" data-nav-collection=""' +
      (isAllActive ? ' aria-current="page"' : '') +
      ('>' + t("All") + '</a>');

    for (let i = 0; i < state.collections.length; i += 1) {
      const col = state.collections[i];
      const active = isCatalog && String(activeCol) === String(col.id);
      const href = buildRouteUrl({ view: 'catalog', q: '', collection: String(col.id) });
      html +=
        '<a href="' +
        escapeHtml(href) +
        '" class="header-nav__link' +
        (active ? ' is-active' : '') +
        '" data-nav-collection="' +
        escapeHtml(col.id) +
        '"' +
        (active ? ' aria-current="page"' : '') +
        '>' +
        escapeHtml(getCollectionLabel(col.id)) +
        '</a>';
    }

    dom.headerNav.innerHTML = html;
  }

  function syncHeaderCartBadge() {
    const count = getCartTotalCount();
    const prev = state.ui.lastCartCount;
    state.ui.lastCartCount = count;

    if (dom.cartCount) {
      dom.cartCount.textContent = String(count);
      dom.cartCount.classList.toggle('has-items', count > 0);
      if (count > prev && state.cart.loaded) {
        dom.cartCount.classList.remove('is-bumping');
        void dom.cartCount.offsetWidth;
        dom.cartCount.classList.add('is-bumping');
      }
    }
    if (dom.cartBtn) {
      dom.cartBtn.setAttribute(
        'aria-label',
        t("Shopping bag, ") + pluralize(count, 'item', 'items') + t(", subtotal ") + formatUsd(state.cart.subtotal_cents)
      );
    }
  }

  function syncHeaderControls() {
    syncHeaderNav();
    syncHeaderCartBadge();
    const switchLink = document.getElementById('language-switch');
    switchLink.href = languageSwitchHref();
    const savedLink = document.getElementById('nav-saved-btn');
    savedLink.href = buildRouteUrl({ view: 'saved' });
    if (state.route.view === 'saved') savedLink.setAttribute('aria-current', 'page');
    else savedLink.removeAttribute('aria-current');

    if (dom.searchInput) {
      const value = state.route.view === 'catalog' ? state.route.q || '' : '';
      dom.searchInput.value = value;
      if (dom.searchClear) {
        dom.searchClear.hidden = !dom.searchInput.value;
      }
      if (dom.searchForm) {
        dom.searchForm.classList.toggle('has-value', Boolean(dom.searchInput.value));
      }
    }

    if (dom.photoBtn) {
      const active = state.route.view === 'visual';
      dom.photoBtn.classList.toggle('is-active', active);
      if (active) {
        dom.photoBtn.setAttribute('aria-current', 'page');
      } else {
        dom.photoBtn.removeAttribute('aria-current');
      }
    }

    if (dom.ordersBtn) {
      const active = state.route.view === 'orders' || state.route.view === 'order';
      dom.ordersBtn.classList.toggle('is-active', active);
      if (active) {
        dom.ordersBtn.setAttribute('aria-current', 'page');
      } else {
        dom.ordersBtn.removeAttribute('aria-current');
      }
    }

    if (dom.cartBtn) {
      const active = state.route.view === 'cart';
      dom.cartBtn.classList.toggle('is-active', active);
      if (active) {
        dom.cartBtn.setAttribute('aria-current', 'page');
      } else {
        dom.cartBtn.removeAttribute('aria-current');
      }
    }

    if (dom.profileBtn) {
      const active = state.route.view === 'profile';
      dom.profileBtn.classList.toggle('is-active', active);
      if (active) {
        dom.profileBtn.setAttribute('aria-current', 'page');
      } else {
        dom.profileBtn.removeAttribute('aria-current');
      }
    }

    if (dom.opsBtn) {
      const active = state.route.view === 'ops';
      dom.opsBtn.classList.toggle('is-active', active);
      if (active) {
        dom.opsBtn.setAttribute('aria-current', 'page');
      } else {
        dom.opsBtn.removeAttribute('aria-current');
      }
    }
  }

  function formatVisualFileMeta(file, dimensions) {
    const parts = [];
    if (dimensions && dimensions.width && dimensions.height) {
      parts.push(dimensions.width + ' × ' + dimensions.height + ' px');
    }
    if (file && file.size) {
      parts.push(formatBytes(file.size));
    }
    if (file && file.type) {
      parts.push(file.type.replace('image/', '').toUpperCase());
    }
    return parts.join(' · ') || t("Reference photograph ready");
  }

  function renderSkeletonGrid(count) {
    let cards = '';
    for (let i = 0; i < count; i += 1) {
      cards +=
        '<div class="product-card" aria-hidden="true">' +
        '<div class="skeleton skeleton-card__media"></div>' +
        '<div class="skeleton skeleton-line skeleton-line--short"></div>' +
        '<div class="skeleton skeleton-line skeleton-line--title"></div>' +
        '<div class="skeleton skeleton-line skeleton-line--mid"></div>' +
        '</div>';
    }
    return ('<div class="product-grid" aria-busy="true" aria-label="' + t("Loading products") + '">') + cards + '</div>';
  }

  function renderProductCard(sourceProduct, options) {
    const product = localizedProduct(sourceProduct);
    const opts = options || {};
    const slug = product.slug || '';
    const href = slug ? buildRouteUrl({ view: 'product', slug: slug }) : '#';
    const imgUrl = safeUrl(product.image || (Array.isArray(product.images) ? product.images[0] : ''), false);
    const stock = getStockInfo(product.stock);
    const inBag = getCartQuantityForProduct(product.id);
    const isPending = state.cart.pendingIds.has(String(product.id));
    const atLimit = stock.available && inBag >= stock.count;

    const badges = [];
    if (opts.badgeLabel) {
      badges.push(
        '<span class="badge badge--cobalt">' + escapeHtml(opts.badgeLabel) + '</span>'
      );
    }
    if (!stock.available) {
      badges.push(
        ('<span class="badge badge--danger"><span class="badge__dot" aria-hidden="true"></span>' + t("Out of stock") + '</span>')
      );
    } else if (stock.shortClass === 'low') {
      badges.push(
        '<span class="badge badge--warn"><span class="badge__dot" aria-hidden="true"></span>' +
          escapeHtml(stock.label) +
          '</span>'
      );
    }

    const metaParts = [];
    if (product.kind) metaParts.push(t(product.kind));
    if (product.collection) metaParts.push(getCollectionLabel(product.collection));

    let addLabel = t("+ Add");
    if (!stock.available) {
      addLabel = t("Unavailable");
    } else if (isPending) {
      addLabel = t("Updating…");
    } else if (atLimit) {
      addLabel = t("In bag (") + inBag + ')';
    } else if (inBag > 0) {
      addLabel = t("+ Add (") + inBag + ')';
    }

    let claimTransition = false;
    if (
      slug &&
      state.ui.pendingTransitionSlug === slug &&
      !state.ui.transitionClaimed
    ) {
      claimTransition = true;
      state.ui.transitionClaimed = true;
    }

    return (
      '<article class="product-card' +
      (opts.featuredBento ? ' product-card--anchor' : '') +
      (claimTransition ? ' is-transitioning' : '') +
      '" data-product-slug="' +
      escapeHtml(slug) +
      '">' +
      '<div class="product-card__quick-actions">' +
      '<button type="button" class="product-card__quickview" data-action="quick-view" data-product-id="' +
      escapeHtml(product.id) +
      ('" aria-label="' + t("Quick view ")) +
      escapeHtml(product.title || t('Product')) +
      ('" title="' + t("Quick view") + '">') +
      '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M1.75 10S4.75 4.5 10 4.5 18.25 10 18.25 10 15.25 15.5 10 15.5 1.75 10 1.75 10Z"/>' +
      '<circle cx="10" cy="10" r="2.5"/>' +
      '</svg>' +
      ('<span>' + t("Quick view") + '</span>') +
      '</button>' +
      '</div>' +
      '<a class="product-card__main-link" href="' +
      escapeHtml(href) +
      '">' +
      '<div class="product-card__media">' +
      (badges.length ? '<div class="product-card__badges">' + badges.join('') + '</div>' : '') +
      '<span class="product-card__arrow" aria-hidden="true">&#8599;</span>' +
      (imgUrl
        ? '<img class="product-card__img" src="' +
          escapeHtml(imgUrl) +
          '" alt="' +
          escapeHtml(product.title || t("Catalog product")) +
          '" width="480" height="480" loading="lazy" decoding="async" data-fallback-label="' +
          escapeHtml(product.title || t("Product")) +
          '">'
        : ('<span class="product-card__img-fallback">' + t("No image") + '</span>')) +
      '</div>' +
      '<div class="product-card__body">' +
      (product.brand
        ? '<p class="product-card__brand">' + escapeHtml(product.brand) + '</p>'
        : '') +
      '<h3 class="product-card__title">' +
      escapeHtml(product.title || t("Untitled object")) +
      '</h3>' +
      (product.description
        ? '<p class="product-card__desc">' + escapeHtml(product.description) + '</p>'
        : '') +
      (metaParts.length
        ? '<p class="product-card__meta">' + escapeHtml(metaParts.join(' · ')) + '</p>'
        : '') +
      (opts.reason
        ? '<p class="product-card__reason">' + escapeHtml(t(opts.reason)) + '</p>'
        : '') +
      '</div>' +
      '</a>' +
      '<div class="product-card__footer">' +
      '<div class="product-card__pricing">' +
      '<span class="product-card__price">' +
      escapeHtml(formatUsd(product.price_cents)) +
      '</span>' +
      '<span class="product-card__stock product-card__stock--' +
      stock.shortClass +
      '">' +
      escapeHtml(stock.label) +
      '</span>' +
      '</div>' +
      '<button type="button" class="btn ' +
      (inBag > 0 ? 'btn--subtle' : 'btn--cobalt-tonal') +
      ' product-card__add" data-action="quick-add" data-product-id="' +
      escapeHtml(product.id) +
      '"' +
      (!stock.available || isPending || atLimit ? ' disabled' : '') +
      (' aria-label="' + t("Add ")) +
      escapeHtml(product.title || t('item')) +
      ' to bag">' +
      escapeHtml(addLabel) +
      '</button>' +
      renderSaveControl(sourceProduct, { compact: true }) +
      '</div>' +
      '</article>'
    );
  }

  function renderEditorialHero() {
    const heroProd = localizedProduct(state.catalog.heroProduct);
    const heroHref =
      heroProd && heroProd.slug
        ? buildRouteUrl({ view: 'product', slug: heroProd.slug })
        : '';
    const heroThumbnail = heroProd ? safeUrl(heroProd.image, false) : '';
    const shouldEnter = !state.ui.heroEntered;
    if (shouldEnter) {
      state.ui.heroEntered = true;
      window.setTimeout(function () {
        const heroEl = dom.appRoot && dom.appRoot.querySelector('.hero.is-entering');
        if (heroEl) heroEl.classList.remove('is-entering');
      }, 1050);
    }

    const quickPrompts = [t("velvet chair"), t("brass lamp"), t("cognac leather"), 'macbook', t("coffee press")];
    const promptChipsHtml = quickPrompts
      .map(function (term) {
        return (
          '<a class="hero__chip" href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: term, collection: '' })) +
          '">' +
          escapeHtml(term) +
          '</a>'
        );
      })
      .join('');

    return (
      '<section class="hero' +
      (shouldEnter ? ' is-entering' : '') +
      ('" aria-label="' + t("Editorial feature") + '">') +
      '<div class="hero__media">' +
      '<img class="hero__img" src="' +
      HERO_IMAGE_PATH +
      '" alt="' + t("Editorial room interior featuring live catalog furniture") + '" width="1120" height="760" fetchpriority="high" decoding="async" data-hero-img="1">' +
      (heroProd && heroHref
        ? '<a class="hero__pin" href="' +
          escapeHtml(heroHref) +
          ('" aria-label="' + t("Inspect ")) +
          escapeHtml((heroProd.brand ? heroProd.brand + ' ' : '') + heroProd.title) +
          '">+</a>' +
          ('<span class="hero__media-tag">' + t("Live scene &middot; Tap pin to inspect") + '</span>') +
          '<a class="hero__caption" href="' +
          escapeHtml(heroHref) +
          '">' +
          (heroThumbnail
            ? '<img class="hero__caption-thumb" src="' + escapeHtml(heroThumbnail) +
              '" width="56" height="56" alt="" decoding="async">'
            : '') +
          '<span class="hero__caption-content">' +
          (heroProd.brand
            ? '<span class="hero__caption-brand">' +
              escapeHtml(heroProd.brand) +
              '</span><span class="hero__caption-sep" aria-hidden="true">/</span>'
            : '') +
          '<span class="hero__caption-title">' +
          (t("Aiden leather chair") + '</span>') +
          '<span class="hero__caption-price">' +
          escapeHtml(formatUsd(heroProd.price_cents)) +
          '</span>' +
          '</span>' +
          '<span class="hero__caption-arrow" aria-hidden="true">&#8599;</span>' +
          '</a>'
        : '') +
      '</div>' +
      '<div class="hero__panel">' +
      '<h1 class="hero__title">' +
      bi('Find it', 'اعثر على ما يعجبك') +
      ' <span class="hero__title-accent">' + bi('from a photo.', 'من صورة.') + '</span></h1>' +
      ('<p class="hero__desc">' + t("Upload any room or product shot to retrieve visually matching pieces, refine by material or silhouette, and explore 250 curated objects.") + '</p>') +
      '<div class="hero__actions">' +
      '<button type="button" class="btn btn--cobalt" data-action="home-upload-photo">' +
      '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M2.5 6.5A1.75 1.75 0 0 1 4.25 4.75h1.9l1.15-1.5h5.4l1.15 1.5h1.9A1.75 1.75 0 0 1 17.5 6.5v8.25a1.75 1.75 0 0 1-1.75 1.75H4.25a1.75 1.75 0 0 1-1.75-1.75V6.5Z"/>' +
      '<circle cx="10" cy="10.5" r="3"/>' +
      '</svg>' +
      ('<span>' + t("Upload a photo") + '</span>') +
      '</button>' +
      ('<button type="button" class="btn btn--outline" data-action="home-demo-sample">' + t("Try sample room photo") + '</button>') +
      '<a href="#catalog-section" class="btn btn--ghost-ink hero__browse" data-scroll-target="catalog-section">' +
      (t("Browse all") + ' <span aria-hidden="true">&#8595;</span></a>') +
      '</div>' +
      ('<div class="hero__prompts" aria-label="' + t("Popular searches") + '">') +
      ('<span class="hero__prompts-label">' + t("Try:") + '</span>') +
      promptChipsHtml +
      '</div>' +
      ('<div class="hero__trust" aria-label="' + t("Storefront capabilities") + '">') +
      ('<span class="hero__trust-item"><strong>250</strong> ' + t("live objects") + '</span>') +
      '<span aria-hidden="true">&middot;</span>' +
      ('<span class="hero__trust-item"><strong>13</strong> ' + t("departments") + '</span>') +
      '</div>' +
      '</div>' +
      '</section>'
    );
  }

  function pickRepresentativeForCollection(products, colId, preferredIds) {
    if (!Array.isArray(products) || !products.length) return null;
    if (Array.isArray(preferredIds)) {
      for (let i = 0; i < preferredIds.length; i += 1) {
        const found = state.productIndex.get(String(preferredIds[i]));
        if (found && found.image) return found;
      }
    }
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (String(p.collection) === String(colId) && p.image && Number(p.stock) > 0) {
        return p;
      }
    }
    return null;
  }

  function renderHomeDepartmentsShowcase(products) {
    if (!Array.isArray(products) || products.length === 0) return '';

    const curatedDepts = [
      { id: 'home', title: t("Home & Living"), sub: t("Accent chairs, sofas & statement tables"), ids: [1000, 12, 11] },
      { id: 'workspace', title: t("Workspace & Lighting"), sub: t("Brass lamps, studio seating & desk gear"), ids: [1032, 1033, 14] },
      { id: 'style', title: t("Style & Carry"), sub: t("Leather bags, watches & travel cases"), ids: [1059, 93, 1061] },
      { id: 'kitchen', title: t("Kitchen & Dining"), sub: t("Coffee presses, serveware & culinary tools"), ids: [1046, 1047, 48] },
      { id: 'computers', title: t("Tech & Computing"), sub: t("Laptops, tablets & smart studio hardware"), ids: [78, 159, 99] },
      { id: 'beauty', title: t("Beauty & Fragrance"), sub: t("Signature scents, skincare & essentials"), ids: [7, 8, 6] },
    ];

    const countMap = new Map();
    for (let i = 0; i < state.collections.length; i += 1) {
      countMap.set(String(state.collections[i].id), Number(state.collections[i].count) || 0);
    }

    const cardsHtml = curatedDepts
      .map(function (dept) {
        const rep = pickRepresentativeForCollection(products, dept.id, dept.ids);
        if (!rep) return '';
        const imgUrl = safeUrl(rep.image, false);
        const cnt = countMap.get(dept.id) || '';
        const href = buildRouteUrl({ view: 'catalog', q: '', collection: dept.id });
        return (
          '<a class="dept-card" href="' +
          escapeHtml(href) +
          '">' +
          '<div class="dept-card__media">' +
          (imgUrl
            ? '<img class="dept-card__img" src="' +
              escapeHtml(imgUrl) +
              '" alt="" width="360" height="360" loading="lazy" decoding="async">'
            : '') +
          '</div>' +
          '<div class="dept-card__body">' +
          '<div class="dept-card__top">' +
          '<h3 class="dept-card__title">' +
          escapeHtml(dept.title) +
          '</h3>' +
          (cnt ? '<span class="dept-card__count">' + escapeHtml(cnt) + '</span>' : '') +
          '</div>' +
          '<p class="dept-card__sub">' +
          escapeHtml(dept.sub) +
          '</p>' +
          '<span class="dept-card__cta" aria-hidden="true">' +
          '<span class="dept-card__cta-label">' + t("Explore department") + '</span>' +
          ' <span class="dept-card__arrow">' + bi('&rarr;', '&larr;') + '</span></span>' +
          '</div>' +
          '</a>'
        );
      })
      .filter(Boolean)
      .join('');

    if (!cardsHtml) return '';

    return (
      '<section class="home-section" aria-labelledby="depts-heading">' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      '<div>' +
      ('<p class="section-eyebrow">' + t("Curated Spaces") + '</p>') +
      ('<h2 class="section-title" id="depts-heading">' + t("Shop by department") + '</h2>') +
      '</div>' +
      '</div>' +
      '<div class="section-header__right">' +
      ('<a href="#catalog-section" class="text-link" data-scroll-target="catalog-section">' + t("All 13 departments") + ' <span aria-hidden="true">&#8595;</span></a>') +
      '</div>' +
      '</div>' +
      '<div class="dept-grid">' +
      cardsHtml +
      '</div>' +
      '</section>'
    );
  }

  function renderHomeSpotlightBento(products) {
    if (!Array.isArray(products) || products.length < 5) return '';

    const preferredSpotlightIds = [1000, 1032, 1002, 14, 1033, 12, 78, 93];
    const picked = [];
    const seen = new Set();

    for (let i = 0; i < preferredSpotlightIds.length && picked.length < 5; i += 1) {
      const p = state.productIndex.get(String(preferredSpotlightIds[i]));
      if (p && Number(p.stock) > 0 && !seen.has(String(p.id))) {
        seen.add(String(p.id));
        picked.push(p);
      }
    }

    for (let i = 0; i < products.length && picked.length < 5; i += 1) {
      const p = products[i];
      if (p && Number(p.stock) > 0 && p.brand && !seen.has(String(p.id))) {
        seen.add(String(p.id));
        picked.push(p);
      }
    }

    if (picked.length < 5) return '';

    const anchor = picked[0];
    const rest = picked.slice(1, 5);

    return (
      '<section class="home-section" aria-labelledby="spotlight-heading">' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      '<div>' +
      ('<p class="section-eyebrow">' + t("Architectural Edit") + '</p>') +
      ('<h2 class="section-title" id="spotlight-heading">' + t("Studio spotlight") + '</h2>') +
      '</div>' +
      '</div>' +
      '<div class="section-header__right">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: 'home' })) +
      ('" class="text-link">' + t("View Home &amp; Living") + ' <span aria-hidden="true">&rarr;</span></a>') +
      '</div>' +
      '</div>' +
      '<div class="bento-spotlight">' +
      '<div class="bento-spotlight__anchor">' +
      renderProductCard(anchor, { featuredBento: true, badgeLabel: t("Editor’s pick") }) +
      '</div>' +
      '<div class="bento-spotlight__grid">' +
      rest
        .map(function (p) {
          return renderProductCard(p);
        })
        .join('') +
      '</div>' +
      '</div>' +
      '</section>'
    );
  }

  function renderHomeContextSection() {
    const persisted = getPersistedContext();
    const hasPersisted = Boolean(persisted.q || persisted.viewed);
    const hc = state.homeContext;

    if (hc.loading && !hc.loaded && !hasPersisted) {
      return (
        ('<section aria-label="' + t("Recommended for you") + '">') +
        '<div class="section-header">' +
        ('<div class="section-header__left"><h2 class="section-title">' + t("Picked for you") + '</h2></div>') +
        '</div>' +
        renderSkeletonGrid(4) +
        '</section>'
      );
    }

    if (hc.error && !hasPersisted) {
      return '';
    }

    if (!hc.loading && (!hc.products || hc.products.length === 0) && !hasPersisted) {
      return '';
    }

    const heading = t("Continue exploring");
    const topic = persisted.q || persisted.viewedTitle || hc.label || '';
    const contextBarHtml = hasPersisted ?
      '<div class="context-bar"><div class="context-bar__info">' +
      '<span class="context-topic" title="' + escapeHtml(topic) + '">' +
      escapeHtml((persisted.q ? t("Last search: ") : t("Last viewed: ")) + topic) +
      ('</span></div><button type="button" class="btn btn--outline btn--sm" data-action="clear-context">' + t("Clear") + '</button></div>')
      : '';

    let bodyHtml = '';
    if (hc.loading) {
      bodyHtml = renderSkeletonGrid(4);
    } else if (hc.error) {
      bodyHtml =
        '<div class="alert alert--warn" role="alert">' +
        ('<div class="alert__body"><strong>' + t("Could not refresh personalized picks.") + '</strong><span>') +
        escapeHtml(hc.error) +
        '</span></div>' +
        ('<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-home-context">' + t("Retry") + '</button></div>') +
        '</div>';
    } else if (hc.products && hc.products.length > 0) {
      bodyHtml =
        '<div class="product-grid">' +
        hc.products
          .map(function (p) {
            return renderProductCard(p);
          })
          .join('') +
        '</div>';
    }

    return (
      '<section aria-labelledby="home-context-heading">' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      '<h2 class="section-title" id="home-context-heading">' +
      escapeHtml(heading) +
      '</h2>' +
      '</div>' +
      '<div class="section-header__right">' +
      (hc.products && hc.products.length
        ? '<span class="object-count">' + escapeHtml(pluralize(hc.products.length, 'object', 'objects')) + '</span>'
        : '') +
      '</div>' +
      '</div>' +
      contextBarHtml +
      bodyHtml +
      '</section>'
    );
  }

  function renderCollectionFilterStrip(activeCollection, currentQ) {
    if (!state.collections.length) return '';

    const totalAll = state.collections.reduce(function (sum, c) {
      return sum + (Number(c.count) || 0);
    }, 0);

    let html = ('<div class="filter-strip" role="navigation" aria-label="' + t("Filter by collection") + '">');
    html +=
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: currentQ, collection: '' })) +
      '" class="filter-pill' +
      (!activeCollection ? ' is-active' : '') +
      ('">' + t("All")) +
      (totalAll > 0 ? ' <span class="filter-pill__count">' + totalAll + '</span>' : '') +
      '</a>';

    for (let i = 0; i < state.collections.length; i += 1) {
      const col = state.collections[i];
      const active = String(activeCollection) === String(col.id);
      const href = buildRouteUrl({
        view: 'catalog',
        q: currentQ,
        collection: String(col.id),
      });
      html +=
        '<a href="' +
        escapeHtml(href) +
        '" class="filter-pill' +
        (active ? ' is-active' : '') +
        '">' +
        escapeHtml(getCollectionLabel(col.id)) +
        (col.count != null
          ? ' <span class="filter-pill__count">' + escapeHtml(col.count) + '</span>'
          : '') +
        '</a>';
    }

    html += '</div>';
    return html;
  }

  function getSortedCatalogProducts(products, isHome) {
    if (!Array.isArray(products)) return [];
    const list = products.slice();
    const sortBy = state.ui.sortBy || 'featured';

    if (sortBy === 'price-asc') {
      list.sort(function (a, b) {
        return (Number(a.price_cents) || 0) - (Number(b.price_cents) || 0);
      });
      return list;
    }

    if (sortBy === 'price-desc') {
      list.sort(function (a, b) {
        return (Number(b.price_cents) || 0) - (Number(a.price_cents) || 0);
      });
      return list;
    }

    if (sortBy === 'stock-desc') {
      list.sort(function (a, b) {
        return (Number(b.stock) || 0) - (Number(a.stock) || 0);
      });
      return list;
    }

    // On unfiltered Home, surface curated living, workspace, tech & style objects first
    if (isHome) {
      const priorityCols = {
        home: 1,
        workspace: 2,
        computers: 3,
        style: 4,
        audio: 5,
        tablets: 6,
        phones: 7,
        kitchen: 8,
        beauty: 9,
        accessories: 10,
        sports: 11,
        pets: 12,
        pantry: 13,
      };
      list.sort(function (a, b) {
        const aStock = Number(a.stock) > 0 ? 0 : 1;
        const bStock = Number(b.stock) > 0 ? 0 : 1;
        if (aStock !== bStock) return aStock - bStock;
        const aBrand = a.brand ? 0 : 1;
        const bBrand = b.brand ? 0 : 1;
        if (aBrand !== bBrand) return aBrand - bBrand;
        const aRank = priorityCols[a.collection] || 99;
        const bRank = priorityCols[b.collection] || 99;
        if (aRank !== bRank) return aRank - bRank;
        return 0;
      });
    }

    return list;
  }

  function renderCatalogToolbar(shownCount, totalCount) {
    const mode = state.ui.gridMode || 'large';
    const sortBy = state.ui.sortBy || 'featured';

    return (
      ('<div class="catalog-toolbar" role="region" aria-label="' + t("Display and sort controls") + '">') +
      '<p class="catalog-toolbar__summary">' +
      (t("Showing") + ' <strong>') +
      escapeHtml(COUNT_FORMATTER.format(shownCount)) +
      ('</strong> ' + t("of") + ' <strong>') +
      escapeHtml(COUNT_FORMATTER.format(totalCount)) +
      ('</strong> ' + bi('objects', totalCount >= 3 && totalCount <= 10 ? 'منتجات' : 'منتجًا')) +
      '</p>' +
      '<div class="catalog-toolbar__controls">' +
      '<label class="toolbar-sort">' +
      ('<span class="toolbar-sort__label">' + t("Sort") + '</span>') +
      ('<select class="toolbar-sort__select" id="catalog-sort-select" aria-label="' + t("Sort catalog objects") + '">') +
      '<option value="featured"' + (sortBy === 'featured' ? ' selected' : '') + ('>' + t(state.route.q ? 'Most relevant' : 'Featured') + '</option>') +
      '<option value="price-asc"' + (sortBy === 'price-asc' ? ' selected' : '') + ('>' + t("Price: Low to High") + '</option>') +
      '<option value="price-desc"' + (sortBy === 'price-desc' ? ' selected' : '') + ('>' + t("Price: High to Low") + '</option>') +
      '<option value="stock-desc"' + (sortBy === 'stock-desc' ? ' selected' : '') + ('>' + t("Most in Stock") + '</option>') +
      '</select>' +
      '</label>' +
      ('<div class="view-switcher" role="group" aria-label="' + t("Product card size") + '">') +
      '<button type="button" class="view-switcher__btn' +
      (mode === 'large' ? ' is-active' : '') +
      '" data-action="set-grid-mode" data-mode="large" aria-pressed="' +
      (mode === 'large' ? 'true' : 'false') +
      '" title="' + t("Large gallery photos (3 per row)") + '">' +
      '<svg viewBox="0 0 18 18" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2.5" width="4.2" height="13" rx="1"/><rect x="6.9" y="2.5" width="4.2" height="13" rx="1"/><rect x="12.3" y="2.5" width="4.2" height="13" rx="1"/></svg>' +
      ('<span>' + t("Large") + '</span>') +
      '</button>' +
      '<button type="button" class="view-switcher__btn' +
      (mode === 'grid' ? ' is-active' : '') +
      '" data-action="set-grid-mode" data-mode="grid" aria-pressed="' +
      (mode === 'grid' ? 'true' : 'false') +
      '" title="' + t("Standard grid (4 per row)") + '">' +
      '<svg viewBox="0 0 18 18" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2" width="6.5" height="6.2" rx="1"/><rect x="10" y="2" width="6.5" height="6.2" rx="1"/><rect x="1.5" y="9.8" width="6.5" height="6.2" rx="1"/><rect x="10" y="9.8" width="6.5" height="6.2" rx="1"/></svg>' +
      ('<span>' + t("Grid") + '</span>') +
      '</button>' +
      '<button type="button" class="view-switcher__btn' +
      (mode === 'list' ? ' is-active' : '') +
      '" data-action="set-grid-mode" data-mode="list" aria-pressed="' +
      (mode === 'list' ? 'true' : 'false') +
      '" title="' + t("Detailed editorial cards (2 per row)") + '">' +
      '<svg viewBox="0 0 18 18" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2.5" width="5.5" height="5.5" rx="1"/><rect x="8.5" y="3.2" width="8" height="1.8" rx="0.8"/><rect x="8.5" y="6" width="5.5" height="1.5" rx="0.7"/><rect x="1.5" y="10" width="5.5" height="5.5" rx="1"/><rect x="8.5" y="10.7" width="8" height="1.8" rx="0.8"/><rect x="8.5" y="13.5" width="5.5" height="1.5" rx="0.7"/></svg>' +
      ('<span>' + t("Detailed") + '</span>') +
      '</button>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function renderCatalogView() {
    const q = state.route.q || '';
    const collection = state.route.collection || '';
    const isHome = !q && !collection;
    const isSearch = Boolean(q);
    const cat = state.catalog;
    const mode = state.ui.gridMode || 'large';
    const gridClass =
      mode === 'list'
        ? 'product-grid product-grid--detailed'
        : mode === 'grid'
          ? 'product-grid product-grid--four'
          : 'product-grid product-grid--large';

    const parts = [];

    if (isHome) {
      parts.push(renderEditorialHero());
      if (!cat.loading && cat.products.length > 0) {
        const deptsHtml = renderHomeDepartmentsShowcase(cat.products);
        if (deptsHtml) parts.push(deptsHtml);
        const spotlightHtml = renderHomeSpotlightBento(cat.products);
        if (spotlightHtml) parts.push(spotlightHtml);
      }
    } else if (isSearch) {
      parts.push(
        '<section class="results-header">' +
          '<div>' +
          ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
          ('">' + t("Catalog") + '</a>') +
          '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
          ('<span class="breadcrumb__current">' + t("Search results") + '</span>') +
          '</nav>' +
          ('<h1 class="editorial-title">' + t("Results for &ldquo;")) +
          escapeHtml(q) +
          (t("&rdquo;") + '<span class="accent-dot">.</span></h1>') +
          '<div class="results-header__meta">' +
          (collection
            ? ('<span>' + t("&middot; Filtered to") + ' <strong>') +
              escapeHtml(getCollectionLabel(collection)) +
              '</strong></span>'
            : '') +
          '</div>' +
          '</div>' +
          '<div class="section-header__right">' +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: collection })) +
          ('" class="btn btn--outline btn--sm">' + t("Clear search") + '</a>') +
          ('<a href="?view=visual" class="btn btn--cobalt btn--sm">' + t("Try photo search") + '</a>') +
          '</div>' +
          '</section>'
      );
    } else if (collection) {
      parts.push(
        '<section class="results-header">' +
          '<div>' +
          ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
          ('">' + t("Home") + '</a>') +
          '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
          '<span class="breadcrumb__current">' +
          escapeHtml(getCollectionLabel(collection)) +
          '</span>' +
          '</nav>' +
          '<h1 class="editorial-title">' +
          escapeHtml(getCollectionLabel(collection)) +
          '<span class="accent-dot">.</span></h1>' +
          '</div>' +
          '<div class="section-header__right">' +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
          ('" class="btn btn--outline btn--sm">' + t("&larr; All departments") + '</a>') +
          '<a href="?view=visual&amp;collection=' +
          encodeURIComponent(collection) +
          '" class="btn btn--cobalt btn--sm">Photo search in ' +
          escapeHtml(getCollectionLabel(collection)) +
          '</a>' +
          '</div>' +
          '</section>'
      );
    }

    if (isHome) {
      const homeCtxHtml = renderHomeContextSection();
      if (homeCtxHtml) {
        parts.push(homeCtxHtml);
      }
    }

    const sectionHeading = isSearch
      ? collection
        ? getCollectionLabel(collection)
        : t("Matching objects")
      : collection
        ? t("Department catalog")
        : t("All catalog objects");

    let catalogBody = '';
    if (cat.loading) {
      catalogBody = renderSkeletonGrid(6);
    } else if (cat.error) {
      catalogBody =
        '<div class="alert alert--error" role="alert">' +
        ('<div class="alert__body"><strong>' + t("Could not load the catalog.") + '</strong><span>') +
        escapeHtml(cat.error) +
        '</span></div>' +
        ('<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-catalog">' + t("Try again") + '</button></div>') +
        '</div>';
    } else if (!cat.products.length) {
      catalogBody =
        '<div class="empty-state">' +
        ('<h3 class="empty-state__title">' + t("No catalog objects found") + '</h3>') +
        '<p class="empty-state__desc">' +
        (q
          ? t("No products matched “") +
            escapeHtml(q) +
            '”' +
            (collection ? t(" in ") + escapeHtml(getCollectionLabel(collection)) : '') +
            '. Try a broader word, remove a collection filter, or search with a photo.'
          : t("There are currently no objects in this collection.")) +
        '</p>' +
        '<div class="empty-state__actions">' +
        (q || collection
          ? '<a href="' +
            escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
            ('" class="btn btn--navy">' + t("Reset filters") + '</a>')
          : '') +
        ('<a href="?view=visual" class="btn btn--cobalt">' + t("Search by photo") + '</a>') +
        '</div>' +
        '</div>';
    } else {
      const sorted = getSortedCatalogProducts(cat.products, isHome);
      const limit = isHome ? Math.max(24, state.ui.homeLimit || 24) : sorted.length;
      const visible = sorted.slice(0, limit);
      const remaining = Math.max(0, sorted.length - visible.length);

      catalogBody =
        renderCatalogToolbar(visible.length, sorted.length) +
        '<div class="' +
        gridClass +
        '">' +
        visible
          .map(function (p) {
            return renderProductCard(p);
          })
          .join('') +
        '</div>' +
        (remaining > 0
          ? '<div class="catalog-more">' +
            ('<p class="catalog-more__status">' + t("Viewing") + ' ') +
            escapeHtml(visible.length) +
            t(" of ") +
            escapeHtml(sorted.length) +
            (' ' + t("catalog objects") + '</p>') +
            '<div class="catalog-more__actions">' +
            ('<button type="button" class="btn btn--navy" data-action="catalog-load-more">' + t("Show") + ' ') +
            escapeHtml(Math.min(24, remaining)) +
            (' ' + t("more objects") + '</button>') +
            (remaining > 24
              ? ('<button type="button" class="btn btn--outline" data-action="catalog-show-all">' + t("Show all") + ' ') +
                escapeHtml(sorted.length) +
                '</button>'
              : '') +
            '</div>' +
            '</div>'
          : '');
    }

    parts.push(
      '<section id="catalog-section" class="home-section" aria-labelledby="catalog-heading" tabindex="-1">' +
        '<div class="section-header">' +
        '<div class="section-header__left">' +
        '<div>' +
        (isHome ? ('<p class="section-eyebrow">' + t("Complete Index") + '</p>') : '') +
        '<h2 class="section-title" id="catalog-heading">' +
        escapeHtml(sectionHeading) +
        '</h2>' +
        '</div>' +
        '</div>' +
        '<div class="section-header__right">' +
        (!cat.loading && !cat.error
          ? '<span class="object-count">' +
            escapeHtml(pluralize(cat.total, 'object', 'objects')) +
            '</span>'
          : '') +
        '</div>' +
        '</div>' +
        renderCollectionFilterStrip(collection, q) +
        catalogBody +
        '</section>'
    );

    return '<div class="container view-stack' + (isHome ? ' storefront-home' : '') + '">' + parts.join('') + '</div>';
  }

  function renderVisualSearchView() {
    const v = state.visual;
    const hasFile = Boolean(v.file && v.previewUrl);

    let collectionOptions = ('<option value="">' + t("All collections") + '</option>');
    for (let i = 0; i < state.collections.length; i += 1) {
      const col = state.collections[i];
      const selected = String(v.collection) === String(col.id) ? ' selected' : '';
      collectionOptions +=
        '<option value="' +
        escapeHtml(col.id) +
        '"' +
        selected +
        '>' +
        escapeHtml(getCollectionLabel(col.id)) +
        (col.count != null ? ' (' + escapeHtml(col.count) + ')' : '') +
        '</option>';
    }

    const uploadAreaHtml = !hasFile
      ? '<div class="dropzone" id="visual-dropzone">' +
        '<div class="dropzone__icon" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M3 8a2 2 0 0 1 2-2h2.2l1.4-2h6.8l1.4 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/>' +
        '<circle cx="12" cy="13" r="3.5"/>' +
        '</svg>' +
        '</div>' +
        ('<h2 class="dropzone__title">' + t("Upload a room or product photo") + '</h2>') +
        ('<p class="dropzone__hint">' + t("Choose a JPEG, PNG, or WebP photograph, drag and drop it here, or paste from your clipboard. You can refine the visual matches with words afterwards.") + '</p>') +
        '<div class="dropzone__actions">' +
        ('<button type="button" class="btn btn--cobalt" data-action="visual-pick">' + t("Choose photo") + '</button>') +
        ('<button type="button" class="btn btn--subtle" data-action="visual-sample">' + t("Try sample room photo") + '</button>') +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        ('" class="btn btn--outline">' + t("Back to catalog") + '</a>') +
        '</div>' +
        '</div>'
      : '<div class="visual-ref-card' +
        (v.loading ? ' is-scanning' : '') +
        '" id="visual-dropzone">' +
        '<div class="visual-ref-card__media">' +
        '<img class="visual-ref-card__img" src="' +
        escapeHtml(safeUrl(v.previewUrl, true)) +
        ('" alt="' + t("Uploaded reference photograph: ")) +
        escapeHtml(v.file.name === "sample-query.webp" ? t("Sample photo") : v.file.name) +
        '">' +
        '</div>' +
        '<div class="visual-ref-card__body">' +
        ('<p class="visual-ref-card__overline">' + t("Your reference") + '</p>') +
        '<h2 class="visual-ref-card__name">' +
        escapeHtml(v.file.name || t("Uploaded image")) +
        '</h2>' +
        '<p class="visual-ref-card__meta" id="visual-ref-meta">' +
        escapeHtml(formatVisualFileMeta(v.file, v.dimensions)) +
        '</p>' +
        '<div class="visual-ref-card__actions">' +
        ('<button type="button" class="btn btn--white btn--sm" data-action="visual-pick">' + t("Replace photo") + '</button>') +
        ('<button type="button" class="btn btn--ghost-light btn--sm" data-action="visual-clear">' + t("Remove photo") + '</button>') +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        ('" class="text-link text-link--light">' + t("&larr; Back to catalog") + '</a>') +
        '</div>' +
        '</div>' +
        '</div>';

    const refineFormHtml =
      '<form class="visual-refine" id="visual-refine-form" novalidate>' +
      '<div class="visual-refine__grid">' +
      '<div class="field">' +
      ('<label class="field__label" for="visual-q-input">' + t("Refine with words (optional)") + '</label>') +
      '<input id="visual-q-input" class="field__input" type="search" dir="auto" name="q" value="' +
      escapeHtml(v.q) +
      ('" placeholder="' + t("e.g. navy velvet, cognac leather, armless, wood legs") + '" autocomplete="off">') +
      '</div>' +
      '<div class="field">' +
      ('<label class="field__label" for="visual-collection-select">' + t("Collection") + '</label>') +
      '<select id="visual-collection-select" class="field__select" name="collection">' +
      collectionOptions +
      '</select>' +
      '</div>' +
      '<div class="visual-refine__actions">' +
      '<button type="submit" class="btn btn--cobalt"' +
      (v.loading ? ' disabled' : '') +
      '>' +
      (hasFile ? t("Refine results") : t("Search with photo")) +
      '</button>' +
      (hasFile && (v.q || v.collection || v.lastSubmittedQ || v.lastSubmittedCollection)
        ? '<button type="button" class="btn btn--outline" data-action="visual-clear-filters"' +
          (v.loading ? ' disabled' : '') +
          ('>' + t("Clear") + '</button>')
        : '') +
      '</div>' +
      '</div>' +
      '</form>';

    let feedbackHtml = '';
    if (v.loading) {
      feedbackHtml =
        '<div class="visual-loading" role="status" aria-live="polite">' +
        '<div class="visual-loading__left">' +
        '<p class="visual-loading__title">' +
        (v.lastSubmittedQ
          ? t("Refining photo matches for &ldquo;") + escapeHtml(v.lastSubmittedQ) + t("&rdquo;&hellip;")
          : t("Analyzing your photo against the catalog&hellip;")) +
        '</p>' +
        ('<p class="visual-loading__sub">' + t("Sending your image to visual retrieval. You can cancel anytime.") + '</p>') +
        '<div class="loading-bar" aria-hidden="true"></div>' +
        '</div>' +
        ('<button type="button" class="btn btn--outline" data-action="visual-abort">' + t("Cancel search") + '</button>') +
        '</div>';
    } else if (v.aborted) {
      feedbackHtml =
        '<div class="alert alert--info" role="status">' +
        '<div class="alert__body">' +
        ('<strong>' + t("Photo search cancelled.") + '</strong>') +
        ('<span>' + t("Your reference photo is still loaded. Adjust your refinement or retry below.") + '</span>') +
        '</div>' +
        '<div class="alert__actions">' +
        ('<button type="button" class="btn btn--cobalt btn--sm" data-action="visual-retry">' + t("Retry search") + '</button>') +
        '</div>' +
        '</div>';
    } else if (v.error) {
      feedbackHtml =
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body">' +
        ('<strong>' + t("Visual search could not complete.") + '</strong>') +
        '<span>' +
        escapeHtml(v.error) +
        '</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        (hasFile
          ? ('<button type="button" class="btn btn--outline btn--sm" data-action="visual-retry">' + t("Retry") + '</button>')
          : '') +
        ('<button type="button" class="btn btn--cobalt btn--sm" data-action="visual-pick">' + t("Choose another photo") + '</button>') +
        '</div>' +
        '</div>';
    }

    let resultsHtml = '';
    if (!v.loading && Array.isArray(v.products)) {
      if (v.products.length === 0) {
        const hasFilters = Boolean(v.lastSubmittedQ || v.lastSubmittedCollection);
        resultsHtml =
          '<section class="empty-state">' +
          ('<h2 class="empty-state__title">' + t("No visual matches found") + '</h2>') +
          '<p class="empty-state__desc">' +
          (hasFilters
            ? t("No catalog objects matched this photo with your current text or collection filter.")
            : t("We could not find close catalog matches for this photo. Try a clearer angle or a different photograph.")) +
          '</p>' +
          '<div class="empty-state__actions">' +
          (hasFilters
            ? ('<button type="button" class="btn btn--cobalt" data-action="visual-clear-filters">' + t("Search photo without filters") + '</button>')
            : '') +
          ('<button type="button" class="btn btn--outline" data-action="visual-pick">' + t("Try another photo") + '</button>') +
          '</div>' +
          '</section>';
      } else {
        let exactProduct = null;
        const similarProducts = [];
        for (let i = 0; i < v.products.length; i += 1) {
          const item = v.products[i];
          if (
            !exactProduct &&
            v.samePhotoId != null &&
            String(item.id) === String(v.samePhotoId)
          ) {
            exactProduct = localizedProduct(item);
          } else {
            similarProducts.push(item);
          }
        }

        if (exactProduct) {
          const exactHref = buildRouteUrl({ view: 'product', slug: exactProduct.slug || '' });
          const exactImg = safeUrl(
            exactProduct.image || (Array.isArray(exactProduct.images) ? exactProduct.images[0] : ''),
            false
          );
          const exactStock = getStockInfo(exactProduct.stock);
          const inBag = getCartQuantityForProduct(exactProduct.id);
          const atLimit = exactStock.available && inBag >= exactStock.count;

          resultsHtml +=
            '<section aria-labelledby="visual-exact-heading">' +
            '<div class="section-header">' +
            '<div class="section-header__left">' +
            ('<h2 class="section-title" id="visual-exact-heading">' + t("In the photo") + '</h2>') +
            ('<span class="badge badge--cobalt">' + t("Same photo match") + '</span>') +
            '</div>' +
            '<div class="section-header__right">' +
            ('<span class="object-count">' + t("Catalog reference") + '</span>') +
            '</div>' +
            '</div>' +
            '<article class="featured-match">' +
            '<a href="' +
            escapeHtml(exactHref) +
            '" class="featured-match__media">' +
            (exactImg
              ? '<img class="featured-match__img" src="' +
                escapeHtml(exactImg) +
                '" alt="' +
                escapeHtml(exactProduct.title) +
                '" data-fallback-label="' +
                escapeHtml(exactProduct.title) +
                '">'
              : ('<span class="product-card__img-fallback">' + t("No image") + '</span>')) +
            '</a>' +
            '<div class="featured-match__body">' +
            (exactProduct.brand
              ? '<p class="featured-match__brand">' + escapeHtml(exactProduct.brand) + '</p>'
              : '') +
            '<h3 class="featured-match__title">' +
            escapeHtml(exactProduct.title) +
            '</h3>' +
            (exactProduct.description
              ? '<p class="featured-match__desc">' + escapeHtml(exactProduct.description) + '</p>'
              : '') +
            '<div class="featured-match__price-row">' +
            '<span class="featured-match__price">' +
            escapeHtml(formatUsd(exactProduct.price_cents)) +
            '</span>' +
            '<span class="badge badge--' +
            exactStock.tone +
            '"><span class="badge__dot" aria-hidden="true"></span>' +
            escapeHtml(exactStock.label) +
            '</span>' +
            '</div>' +
            '<div class="featured-match__actions">' +
            '<a href="' +
            escapeHtml(exactHref) +
            ('" class="text-link">' + t("View object") + ' <span aria-hidden="true">&#8599;</span></a>') +
            '<button type="button" class="btn btn--cobalt btn--sm" data-action="quick-add" data-product-id="' +
            escapeHtml(exactProduct.id) +
            '"' +
            (!exactStock.available || atLimit ? ' disabled' : '') +
            '>' +
            (!exactStock.available
              ? t("Out of stock")
              : atLimit
                ? t("Max in bag (") + inBag + ')'
                : t("Add to bag")) +
            '</button>' +
            '</div>' +
            '</div>' +
            '</article>' +
            '</section>';
        }

        if (similarProducts.length > 0) {
          const gridTitle = exactProduct ? t("Similar silhouettes") : t("Visual matches");
          const refineNote = v.lastSubmittedQ
            ? t("Refined by “") + v.lastSubmittedQ + '”'
            : v.lastSubmittedCollection
              ? t("Filtered to ") + getCollectionLabel(v.lastSubmittedCollection)
              : '';

          resultsHtml +=
            '<section aria-labelledby="visual-grid-heading">' +
            '<div class="section-header">' +
            '<div class="section-header__left">' +
            '<h2 class="section-title" id="visual-grid-heading">' +
            escapeHtml(gridTitle) +
            '</h2>' +
            (refineNote
              ? '<span class="badge badge--info">' + escapeHtml(refineNote) + '</span>'
              : '') +
            '</div>' +
            '<div class="section-header__right">' +
            '<span class="object-count">' +
            escapeHtml(pluralize(similarProducts.length, 'object', 'objects')) +
            '</span>' +
            '</div>' +
            '</div>' +
            '<div class="product-grid">' +
            similarProducts
              .map(function (p) {
                return renderProductCard(p);
              })
              .join('') +
            '</div>' +
            '</section>';
        }
      }
    }

    return (
      '<div class="container view-stack">' +
      '<section>' +
      ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      ('">' + t("Catalog") + '</a>') +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      ('<span class="breadcrumb__current">' + t("Photo search") + '</span>') +
      '</nav>' +
      '<div class="visual-header">' +
      ('<h1 class="editorial-title">' + t("Shop the photo") + '<span class="accent-dot">.</span></h1>') +
      ('<p class="visual-header__sub">' + t("Upload a photograph to find matching objects in the live catalog, then steer results with words or a collection.") + '</p>') +
      '</div>' +
      '<input id="visual-file-input" type="file" accept="image/*" hidden>' +
      uploadAreaHtml +
      refineFormHtml +
      feedbackHtml +
      '</section>' +
      resultsHtml +
      '</div>'
    );
  }

  function renderProductDetailView() {
    const pd = state.productDetail;

    if (pd.loading) {
      return (
        '<div class="container view-stack">' +
        ('<div class="pdp-grid" aria-busy="true" aria-label="' + t("Loading product details") + '">') +
        '<div class="skeleton skeleton-pdp-media"></div>' +
        '<div>' +
        '<div class="skeleton skeleton-line skeleton-line--short"></div>' +
        '<div class="skeleton skeleton-line skeleton-line--title skeleton-pdp-title"></div>' +
        '<div class="skeleton skeleton-line"></div>' +
        '<div class="skeleton skeleton-line skeleton-line--mid"></div>' +
        '</div>' +
        '</div>' +
        '</div>'
      );
    }

    if (pd.error || !pd.product) {
      return (
        '<div class="container view-stack">' +
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body">' +
        ('<strong>' + t("Could not load product.") + '</strong>') +
        '<span>' +
        escapeHtml(pd.error || t("This product was not found in the catalog.")) +
        '</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        ('<button type="button" class="btn btn--outline btn--sm" data-action="retry-product">' + t("Retry") + '</button>') +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        ('" class="btn btn--navy btn--sm">' + t("Back to catalog") + '</a>') +
        '</div>' +
        '</div>' +
        '</div>'
      );
    }

    const p = localizedProduct(pd.product);
    const images = getProductImages(p);
    const activeIdx = Math.min(pd.activeImageIndex, Math.max(0, images.length - 1));
    const activeImg = images[activeIdx] || '';
    const stock = getStockInfo(p.stock);
    const inBag = getCartQuantityForProduct(p.id);
    const remainingToAdd = Math.max(0, stock.count - inBag);
    const qty = Math.max(1, Math.min(pd.selectedQty, Math.max(1, remainingToAdd)));
    const isPending = state.cart.pendingIds.has(String(p.id));
    const collectionLabel = p.collection ? getCollectionLabel(p.collection) : '';

    let thumbsHtml = '';
    if (images.length > 1) {
      thumbsHtml =
        ('<div class="gallery__thumbs" role="group" aria-label="' + t("Product angles") + '">') +
        images
          .map(function (url, idx) {
            const active = idx === activeIdx;
            return (
              '<button type="button" class="gallery__thumb' +
              (active ? ' is-active' : '') +
              '" data-action="gallery-select" data-index="' +
              idx +
              ('" aria-label="' + t("View image ")) +
              (idx + 1) +
              t(" of ") +
              images.length +
              '" aria-pressed="' +
              (active ? 'true' : 'false') +
              '">' +
              '<img src="' +
              escapeHtml(url) +
              '" alt="" loading="lazy" decoding="async">' +
              '</button>'
            );
          })
          .join('') +
        '</div>';
    }

    const similarHtml =
      pd.similar.length > 0
        ? '<section class="recs-section" aria-labelledby="similar-heading">' +
          '<div class="section-header">' +
          '<div class="section-header__left">' +
          ('<h2 class="section-title" id="similar-heading">' + t("Similar silhouettes") + '</h2>') +
          '</div>' +
          '<div class="section-header__right">' +
          '<span class="object-count">' +
          escapeHtml(pluralize(pd.similar.length, 'alternative', 'alternatives')) +
          '</span>' +
          '</div>' +
          '</div>' +
          '<div class="product-grid">' +
          pd.similar
            .filter(function (entry) {
              return entry && entry.product;
            })
            .map(function (entry) {
              return renderProductCard(entry.product, { reason: entry.reason || '' });
            })
            .join('') +
          '</div>' +
          '</section>'
        : '';

    const complementsHtml =
      pd.complements.length > 0
        ? '<section class="recs-section" aria-labelledby="complements-heading">' +
          '<div class="section-header">' +
          '<div class="section-header__left">' +
          ('<h2 class="section-title" id="complements-heading">' + t("Complements &amp; pairings") + '</h2>') +
          '</div>' +
          '<div class="section-header__right">' +
          '<span class="object-count">' +
          escapeHtml(pluralize(pd.complements.length, 'pairing', 'pairings')) +
          '</span>' +
          '</div>' +
          '</div>' +
          '<div class="product-grid">' +
          pd.complements
            .filter(function (entry) {
              return entry && entry.product;
            })
            .map(function (entry) {
              return renderProductCard(entry.product, { reason: entry.reason || '' });
            })
            .join('') +
          '</div>' +
          '</section>'
        : '';

    return (
      '<div class="container view-stack">' +
      '<div>' +
      ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      ('">' + t("Catalog") + '</a>') +
      (p.collection
        ? '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: String(p.collection) })) +
          '">' +
          escapeHtml(collectionLabel) +
          '</a>'
        : '') +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<span class="breadcrumb__current">' +
      escapeHtml(p.title) +
      '</span>' +
      '</nav>' +
      '<div class="pdp-grid">' +
      '<div class="gallery" id="pdp-gallery">' +
      '<div class="gallery__stage">' +
      (activeImg
        ? '<img class="gallery__img" src="' +
          escapeHtml(activeImg) +
          '" alt="' +
          escapeHtml(p.title) +
          (images.length > 1 ? t(" — angle ") + (activeIdx + 1) + t(" of ") + images.length : '') +
          '" data-fallback-label="' +
          escapeHtml(p.title) +
          '">'
        : ('<span class="product-card__img-fallback">' + t("No product image") + '</span>')) +
      (images.length > 1
        ? ('<button type="button" class="gallery__nav gallery__nav--prev" data-action="gallery-prev" aria-label="' + t("Previous image") + '">&larr;</button>') +
          ('<button type="button" class="gallery__nav gallery__nav--next" data-action="gallery-next" aria-label="' + t("Next image") + '">&rarr;</button>') +
          '<span class="gallery__counter" aria-live="polite">' +
          (activeIdx + 1) +
          ' / ' +
          images.length +
          '</span>'
        : '') +
      '</div>' +
      thumbsHtml +
      '</div>' +
      '<div class="pdp-panel">' +
      '<div class="pdp-overline">' +
      (p.brand ? '<span class="pdp-brand">' + escapeHtml(p.brand) + '</span>' : '') +
      (p.kind ? '<span class="badge">' + escapeHtml(t(p.kind)) + '</span>' : '') +
      '</div>' +
      '<h1 class="pdp-title">' +
      escapeHtml(p.title) +
      '</h1>' +
      '<div class="pdp-price-block">' +
      '<span class="pdp-price">' +
      escapeHtml(formatUsd(p.price_cents)) +
      '</span>' +
      '<span class="badge badge--' +
      stock.tone +
      '"><span class="badge__dot" aria-hidden="true"></span>' +
      escapeHtml(stock.label) +
      '</span>' +
      '</div>' +
      (p.description
        ? '<p class="pdp-desc">' + escapeHtml(p.description) + '</p>'
        : '') +
      '<div class="pdp-buy-controls">' +
      ('<div class="stepper" role="group" aria-label="' + t("Quantity to add") + '">') +
      ('<button type="button" class="stepper__btn" data-action="pdp-qty-dec" aria-label="' + t("Decrease quantity") + '"') +
      (!stock.available || remainingToAdd === 0 || qty <= 1 ? ' disabled' : '') +
      '>&minus;</button>' +
      '<span class="stepper__value" id="pdp-qty-value">' +
      (stock.available && remainingToAdd > 0 ? qty : 0) +
      '</span>' +
      ('<button type="button" class="stepper__btn" data-action="pdp-qty-inc" aria-label="' + t("Increase quantity") + '"') +
      (!stock.available || remainingToAdd === 0 || qty >= remainingToAdd ? ' disabled' : '') +
      '>+</button>' +
      '</div>' +
      '<button type="button" class="btn btn--cobalt" data-action="pdp-add-to-bag"' +
      (!stock.available || remainingToAdd === 0 || isPending ? ' disabled' : '') +
      '>' +
      (!stock.available
        ? t("Out of stock")
        : remainingToAdd === 0
          ? t("Max stock in bag (") + inBag + ')'
          : isPending
            ? t("Updating bag…")
            : t("Add to bag — ") + escapeHtml(formatUsd((Number(p.price_cents) || 0) * qty))) +
      '</button>' +
      '</div>' +
      renderSaveControl(pd.product) +
      (inBag > 0
        ? '<div class="pdp-in-bag">' +
          '<span><strong>' +
          escapeHtml(pluralize(inBag, 'unit', 'units')) +
          ('</strong> ' + t("currently in your bag.") + '</span>') +
          ('<a href="/?view=cart" class="text-link">' + t("Review bag &amp; checkout &rarr;") + '</a>') +
          '</div>'
        : '') +
      '<dl class="spec-list">' +
      (p.brand
        ? ('<div class="spec-list__row"><dt>' + t("Brand") + '</dt><dd>') + escapeHtml(p.brand) + '</dd></div>'
        : '') +
      (collectionLabel
        ? ('<div class="spec-list__row"><dt>' + t("Collection") + '</dt><dd>') + escapeHtml(collectionLabel) + '</dd></div>'
        : '') +
      (p.kind
        ? ('<div class="spec-list__row"><dt>' + t("Category") + '</dt><dd>') + escapeHtml(t(p.kind)) + '</dd></div>'
        : '') +
      ('<div class="spec-list__row"><dt>' + t("Availability") + '</dt><dd>') +
      escapeHtml(stock.label) +
      '</dd></div>' +
      ('<div class="spec-list__row"><dt>' + t("Catalog ID") + '</dt><dd class="mono">') +
      escapeHtml(p.id) +
      '</dd></div>' +
      '</dl>' +
      '<div class="sandbox-note">' +
      ('<strong>' + t("Sandbox commerce") + '</strong> ' + t("&mdash; Stock reservation and checkout are simulated for testing. No payment card is collected.")) +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      similarHtml +
      complementsHtml +
      '</div>'
    );
  }

  function renderCartView() {
    const cart = state.cart;
    const co = state.checkout;
    const totalCount = getCartTotalCount();

    let contentHtml = '';
    if (cart.loading && !cart.loaded) {
      contentHtml =
        ('<div class="initial-loading" role="status"><div class="loading-bar" aria-hidden="true"></div><p class="muted">' + t("Loading your bag&hellip;") + '</p></div>');
    } else if (cart.error && !cart.loaded) {
      contentHtml =
        '<div class="alert alert--error" role="alert">' +
        ('<div class="alert__body"><strong>' + t("Could not load shopping bag.") + '</strong><span>') +
        escapeHtml(cart.error) +
        '</span></div>' +
        ('<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-cart">' + t("Retry") + '</button></div>') +
        '</div>';
    } else if (!cart.items.length) {
      contentHtml =
        '<div class="empty-state">' +
        ('<h2 class="empty-state__title">' + t("Your bag is empty") + '</h2>') +
        ('<p class="empty-state__desc">' + t("Browse the catalog or upload a photograph to find objects and test the sandbox checkout flow.") + '</p>') +
        '<div class="empty-state__actions">' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        ('" class="btn btn--navy">' + t("Explore catalog") + '</a>') +
        ('<a href="?view=visual" class="btn btn--cobalt">' + t("Photo search") + '</a>') +
        ('<a href="?view=orders" class="btn btn--outline">' + t("View past orders") + '</a>') +
        '</div>' +
        '</div>';
    } else {
      const itemsHtml = cart.items
        .map(function (entry) {
          const p = localizedProduct(entry.product) || {};
          const qty = Number(entry.quantity) || 0;
          const stock = getStockInfo(p.stock);
          const pending = cart.pendingIds.has(String(p.id));
          const href = p.slug ? buildRouteUrl({ view: 'product', slug: p.slug }) : '#';
          const imgUrl = safeUrl(p.image || (Array.isArray(p.images) ? p.images[0] : ''), false);
          const hasKnownStock = p.stock != null && Number.isFinite(Number(p.stock));
          const canIncrement = !pending && (!hasKnownStock || qty < stock.count);
          const lineCents = (Number(p.price_cents) || 0) * qty;

          return (
            '<article class="cart-item">' +
            '<a href="' +
            escapeHtml(href) +
            '" class="cart-item__media">' +
            (imgUrl
              ? '<img class="cart-item__img" src="' +
                escapeHtml(imgUrl) +
                '" alt="' +
                escapeHtml(p.title || t("Bag item")) +
                '" data-fallback-label="' +
                escapeHtml(p.title || t("Item")) +
                '">'
              : ('<span class="product-card__img-fallback">' + t("No image") + '</span>')) +
            '</a>' +
            '<div class="cart-item__info">' +
            (p.brand ? '<span class="cart-item__brand">' + escapeHtml(p.brand) + '</span>' : '') +
            '<a href="' +
            escapeHtml(href) +
            '" class="cart-item__title">' +
            escapeHtml(p.title || t("Catalog item")) +
            '</a>' +
            '<span class="cart-item__unit">' +
            escapeHtml(formatUsd(p.price_cents)) +
            t(" each &middot; ") +
            escapeHtml(stock.label) +
            '</span>' +
            '<div class="cart-item__controls">' +
            ('<div class="stepper stepper--compact" role="group" aria-label="' + t("Quantity for ")) +
            escapeHtml(p.title || t('item')) +
            '">' +
            '<button type="button" class="stepper__btn" data-action="cart-set-qty" data-product-id="' +
            escapeHtml(p.id) +
            '" data-qty="' +
            Math.max(0, qty - 1) +
            ('" aria-label="' + t("Decrease quantity of ")) +
            escapeHtml(p.title || t('item')) +
            '"' +
            (pending ? ' disabled' : '') +
            '>&minus;</button>' +
            '<span class="stepper__value">' +
            qty +
            '</span>' +
            '<button type="button" class="stepper__btn" data-action="cart-set-qty" data-product-id="' +
            escapeHtml(p.id) +
            '" data-qty="' +
            (qty + 1) +
            ('" aria-label="' + t("Increase quantity of ")) +
            escapeHtml(p.title || t('item')) +
            '"' +
            (!canIncrement ? ' disabled' : '') +
            '>+</button>' +
            '</div>' +
            '<button type="button" class="btn btn--outline btn--sm" data-action="cart-set-qty" data-product-id="' +
            escapeHtml(p.id) +
            '" data-qty="0"' +
            (pending ? ' disabled' : '') +
            ('>' + t("Remove") + '</button>') +
            '</div>' +
            '</div>' +
            '<div class="cart-item__total">' +
            escapeHtml(formatUsd(lineCents)) +
            '</div>' +
            '</article>'
          );
        })
        .join('');

      contentHtml =
        '<div class="cart-layout">' +
        '<div>' +
        '<div class="cart-list">' +
        itemsHtml +
        '</div>' +
        '</div>' +
        '<aside class="checkout-box" aria-labelledby="checkout-heading">' +
        '<div class="checkout-box__header">' +
        ('<p class="checkout-box__overline">' + t("Sandbox checkout &middot; No payment card") + '</p>') +
        ('<h2 class="checkout-box__title" id="checkout-heading">' + t("Order summary") + '</h2>') +
        '</div>' +
        '<div class="checkout-box__body">' +
        (co.totalChangedNotice
          ? '<div class="alert alert--warn" role="alert">' +
            ('<div class="alert__body"><strong>' + t("Bag total updated") + '</strong><span>' + t("Prices or availability changed on the server. Review the updated total below and confirm again.") + '</span></div>') +
            '</div>'
          : '') +
        (co.error
          ? '<div class="alert alert--error" role="alert">' +
            ('<div class="alert__body"><strong>' + t("Checkout could not proceed") + '</strong><span>') +
            escapeHtml(co.error) +
            '</span></div>' +
            '</div>'
          : '') +
        renderDeliveryQuote(cart.subtotal_cents) +
        '<button type="button" class="btn btn--cobalt btn--block" data-action="place-order"' +
        (co.submitting || cart.pendingIds.size > 0 ? ' disabled' : '') +
        '>' +
        (co.submitting
          ? t("Placing sandbox order…")
          : t("Place sandbox order — ") + escapeHtml(formatUsd(cart.subtotal_cents))) +
        '</button>' +
        ('<p class="request-id-note mono">' + t("Request ID:") + ' ') +
        escapeHtml(co.requestId) +
        '</p>' +
        '</div>' +
        '</aside>' +
        '</div>';
    }

    return (
      '<div class="container view-stack">' +
      '<section>' +
      ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      ('">' + t("Catalog") + '</a>') +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      ('<span class="breadcrumb__current">' + t("Shopping bag") + '</span>') +
      '</nav>' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      ('<h1 class="editorial-title">' + t("Your bag") + '<span class="accent-dot">.</span></h1>') +
      '</div>' +
      '<div class="section-header__right">' +
      '<span class="object-count">' +
      escapeHtml(pluralize(totalCount, 'item', 'items')) +
      '</span>' +
      '</div>' +
      '</div>' +
      contentHtml +
      '</section>' +
      '</div>'
    );
  }

  function renderOrdersListView() {
    const o = state.orders;

    let bodyHtml = '';
    if (o.loading) {
      bodyHtml =
        ('<div class="initial-loading" role="status"><div class="loading-bar" aria-hidden="true"></div><p class="muted">' + t("Loading sandbox orders&hellip;") + '</p></div>');
    } else if (o.error) {
      bodyHtml =
        '<div class="alert alert--error" role="alert">' +
        ('<div class="alert__body"><strong>' + t("Could not load orders.") + '</strong><span>') +
        escapeHtml(o.error) +
        '</span></div>' +
        ('<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-orders">' + t("Retry") + '</button></div>') +
        '</div>';
    } else if (!o.list.length) {
      bodyHtml =
        '<div class="empty-state">' +
        ('<h2 class="empty-state__title">' + t("No sandbox orders yet") + '</h2>') +
        ('<p class="empty-state__desc">' + t("Add objects to your bag and place a simulated sandbox order to inspect status transitions, payment, cancellation, and refund.") + '</p>') +
        '<div class="empty-state__actions">' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        ('" class="btn btn--navy">' + t("Explore catalog") + '</a>') +
        ('<a href="?view=cart" class="btn btn--outline">' + t("Open bag") + '</a>') +
        '</div>' +
        '</div>';
    } else {
      bodyHtml =
        '<div class="orders-list">' +
        o.list
          .map(function (order) {
            const st = classifyOrderStatus(order.status);
            const items = Array.isArray(order.items) ? order.items : [];
            const qtyCount = items.reduce(function (acc, it) {
              return acc + (Number(it.quantity) || 1);
            }, 0);
            const timestamp = formatTimestamp(order.created_at || order.updated_at);
            const href = buildRouteUrl({ view: 'order', id: String(order.id) });

            return (
              '<a class="order-row" href="' +
              escapeHtml(href) +
              '">' +
              '<div>' +
              ('<div class="order-row__id">' + t("Order") + ' ') +
              escapeHtml(order.id) +
              '</div>' +
              '<div class="order-row__meta">' +
              escapeHtml(pluralize(qtyCount || items.length, 'item', 'items')) +
              (timestamp ? ' &middot; ' + escapeHtml(timestamp) : '') +
              '</div>' +
              '</div>' +
              '<span class="badge badge--' +
              st.tone +
              '"><span class="badge__dot" aria-hidden="true"></span>' +
              escapeHtml(st.label) +
              '</span>' +
              '<span class="order-row__total">' +
              escapeHtml(formatUsd(order.total_cents)) +
              '</span>' +
              ('<span class="text-link">' + t("Details") + ' <span aria-hidden="true">&#8599;</span></span>') +
              '</a>'
            );
          })
          .join('') +
        '</div>';
    }

    return (
      '<div class="container view-stack">' +
      '<section>' +
      ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      ('">' + t("Catalog") + '</a>') +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      ('<span class="breadcrumb__current">' + t("Orders") + '</span>') +
      '</nav>' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      ('<h1 class="editorial-title">' + t("Sandbox orders") + '<span class="accent-dot">.</span></h1>') +
      '</div>' +
      '<div class="section-header__right">' +
      ('<button type="button" class="btn btn--outline btn--sm" data-action="retry-orders">' + t("Refresh list") + '</button>') +
      '</div>' +
      '</div>' +
      bodyHtml +
      '</section>' +
      '</div>'
    );
  }

  function renderOrderDetailView() {
    const od = state.orderDetail;

    if (od.loading) {
      return (
        '<div class="container view-stack">' +
        ('<div class="initial-loading" role="status"><div class="loading-bar" aria-hidden="true"></div><p class="muted">' + t("Loading sandbox order&hellip;") + '</p></div>') +
        '</div>'
      );
    }

    if (od.error || !od.order) {
      return (
        '<div class="container view-stack">' +
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body">' +
        ('<strong>' + t("Could not load order.") + '</strong>') +
        '<span>' +
        escapeHtml(od.error || t("Order not found.")) +
        '</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        ('<button type="button" class="btn btn--outline btn--sm" data-action="retry-order">' + t("Retry") + '</button>') +
        ('<a href="?view=orders" class="btn btn--navy btn--sm">' + t("All orders") + '</a>') +
        '</div>' +
        '</div>' +
        '</div>'
      );
    }

    const order = od.order;
    const st = classifyOrderStatus(order.status);
    const session = getSessionState();
    const items = (Array.isArray(order.items) ? order.items : []).map(normalizeOrderItem);
    const createdAt = formatTimestamp(order.created_at_iso || order.created_at);
    const busy = Boolean(od.actionPending);

    // Build clear 3-stage status progression.
    let step1Class = 'is-done';
    let step2Class = '';
    let step3Class = '';
    let step2Label = t("Sandbox payment");
    let step2Note = t("Ready for simulated payment");
    let step3Label = t("Fulfillment & Post-payment");
    let step3Note = t("Pre-shipment refund or delivery progression");

    if (st.key === 'pending') {
      step1Class = 'is-done';
      step2Class = 'is-current';
      step2Note = t("Awaiting sandbox payment or cancellation");
    } else if (st.key === 'paid') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = t("Sandbox payment confirmed");
      step3Class = 'is-current';
      step3Note = t("Ready for shipment or pre-shipment refund");
    } else if (st.key === 'shipped') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = t("Sandbox payment confirmed");
      step3Class = 'is-current';
      step3Label = t("In transit (Shipped)");
      step3Note = t("Awaiting delivery confirmation");
    } else if (st.key === 'delivered') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = t("Sandbox payment confirmed");
      step3Class = 'is-done';
      step3Label = t("Delivered");
      step3Note = order.delivered_at_iso
        ? t("Delivered ") + formatTimestamp(order.delivered_at_iso)
        : t("Eligible for policy-checked return or Smart Exchange");
    } else if (st.key === 'cancelled' || st.key === 'expired') {
      step1Class = 'is-done';
      step2Class = 'is-cancelled';
      step2Label = st.key === 'expired' ? t("Expired") : t("Cancelled");
      step2Note = st.key === 'expired' ? t("15-minute reservation expired") : t("Order cancelled before payment");
      step3Label = t("Closed");
      step3Note = t("Stock restored to catalog");
    } else if (st.key === 'refunded') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = t("Sandbox payment recorded");
      step3Class = 'is-done';
      step3Label = t("Refunded");
      step3Note = t("Sandbox refund completed");
    }

    let actionGuidance = '';
    if (st.key === 'pending') {
      actionGuidance = t("Simulate payment completion or cancel this sandbox order below.");
    } else if (st.key === 'paid') {
      actionGuidance = t("Sandbox payment is complete. Issue a pre-shipment refund or simulate shipment.");
    } else if (st.key === 'shipped') {
      actionGuidance = t("Order is shipped. Direct pre-shipment refund is locked; simulate delivery to test returns.");
    } else if (st.key === 'delivered') {
      actionGuidance = t("Order delivered. Ask Copilot about your locked policy version or start a guided return.");
    } else if (st.key === 'cancelled' || st.key === 'expired') {
      actionGuidance = t("This sandbox order is closed. No further payment transitions apply.");
    } else if (st.key === 'refunded') {
      actionGuidance = t("This sandbox order has been refunded.");
    } else {
      actionGuidance = t("Available sandbox lifecycle actions are shown below.");
    }

    const receiptItemsHtml = items.length
      ? '<div class="receipt-list">' +
        items
          .map(function (it) {
            const href = it.slug ? buildRouteUrl({ view: 'product', slug: it.slug }) : '';
            const titleEl = href
              ? '<a href="' + escapeHtml(href) + '" class="cart-item__title">' + escapeHtml(it.title) + '</a>'
              : '<span class="cart-item__title">' + escapeHtml(it.title) + '</span>';

            return (
              '<div class="receipt-item">' +
              '<div class="receipt-item__media">' +
              (it.image
                ? '<img class="receipt-item__img" src="' +
                  escapeHtml(it.image) +
                  '" alt="' +
                  escapeHtml(it.title) +
                  '" data-fallback-label="' +
                  escapeHtml(it.title) +
                  '">'
                : ('<span class="product-card__img-fallback">' + t("Item") + '</span>')) +
              '</div>' +
              '<div class="cart-item__info">' +
              (it.brand ? '<span class="cart-item__brand">' + escapeHtml(it.brand) + '</span>' : '') +
              titleEl +
              ('<span class="cart-item__unit">' + t("Qty") + ' ') +
              escapeHtml(it.quantity) +
              (it.unitCents != null ? ' &times; ' + escapeHtml(formatUsd(it.unitCents)) : '') +
              '</span>' +
              '</div>' +
              '<div class="cart-item__total">' +
              (it.lineCents != null ? escapeHtml(formatUsd(it.lineCents)) : '—') +
              '</div>' +
              '</div>'
            );
          })
          .join('') +
        '</div>'
      : ('<p class="muted">' + t("No line items were returned for this order.") + '</p>');

    return (
      '<div class="container view-stack">' +
      '<section class="view-stack">' +
      '<div>' +
      ('<nav class="breadcrumb" aria-label="' + t("Breadcrumb") + '">') +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      ('">' + t("Catalog") + '</a>') +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      ('<a href="?view=orders">' + t("Orders") + '</a>') +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<span class="breadcrumb__current mono">' +
      escapeHtml(order.id) +
      '</span>' +
      '</nav>' +
      '<div class="order-banner">' +
      '<div>' +
      ('<p class="order-banner__overline">' + t("Sandbox order &middot; No real payment") + '</p>') +
      ('<h1 class="order-banner__id">' + t("Order") + ' ') +
      escapeHtml(order.id) +
      '</h1>' +
      '<p class="order-banner__sub">' +
      (createdAt ? t("Placed ") + escapeHtml(createdAt) + ' &middot; ' : '') +
      escapeHtml(pluralize(items.length, 'line item', 'line items')) +
      '</p>' +
      '</div>' +
      '<div class="order-banner__right">' +
      (order.policy_version
        ? ('<span class="badge badge--cobalt">' + t("Policy") + ' ') +
          escapeHtml(order.policy_version) +
          '</span>'
        : '') +
      '<span class="badge badge--' +
      st.tone +
      '"><span class="badge__dot" aria-hidden="true"></span>' +
      escapeHtml(st.label) +
      '</span>' +
      '<span class="order-banner__total">' +
      escapeHtml(formatUsd(order.total_cents)) +
      '</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      ('<ol class="order-timeline" aria-label="' + t("Order progress") + '">') +
      '<li class="timeline-step ' +
      step1Class +
      ('"><div class="timeline-step__label">' + t("1. Order created") + '</div><div class="timeline-step__note">' + t("Sandbox stock reserved and total locked") + '</div></li>') +
      '<li class="timeline-step ' +
      step2Class +
      '"><div class="timeline-step__label">2. ' +
      escapeHtml(step2Label) +
      '</div><div class="timeline-step__note">' +
      escapeHtml(step2Note) +
      '</div></li>' +
      '<li class="timeline-step ' +
      step3Class +
      '"><div class="timeline-step__label">3. ' +
      escapeHtml(step3Label) +
      '</div><div class="timeline-step__note">' +
      escapeHtml(step3Note) +
      '</div></li>' +
      '</ol>' +
      (od.actionError
        ? '<div class="alert alert--error" role="alert">' +
          ('<div class="alert__body"><strong>' + t("Order update failed.") + '</strong><span>') +
          escapeHtml(od.actionError) +
          '</span></div>' +
          '</div>'
        : '') +
      '<div class="order-actions-card">' +
      '<div>' +
      ('<strong>' + t("Sandbox order controls") + '</strong>') +
      '<p class="order-actions-card__guidance">' +
      escapeHtml(actionGuidance) +
      '</p>' +
      '</div>' +
      '<div class="order-actions-card__btns">' +
      (st.canPay
        ? '<button type="button" class="btn btn--cobalt" data-action="order-pay"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'pay' ? t("Processing payment…") : t("Complete sandbox payment")) +
          '</button>'
        : '') +
      (st.canCancel
        ? '<button type="button" class="btn btn--danger-outline" data-action="order-cancel"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'cancel' ? t("Cancelling…") : t("Cancel order")) +
          '</button>'
        : '') +
      (st.canRefund
        ? '<button type="button" class="btn btn--outline" data-action="order-refund"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'refund' ? t("Refunding…") : t("Issue sandbox refund")) +
          '</button>'
        : '') +
      (session.demo_mode && st.canShip
        ? '<button type="button" class="btn btn--outline" data-action="order-ship"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'ship' ? t("Shipping…") : t("Simulate shipment")) +
          '</button>'
        : '') +
      (session.demo_mode && st.canDeliver
        ? '<button type="button" class="btn btn--cobalt" data-action="order-deliver"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'deliver' ? t("Delivering…") : t("Simulate delivery")) +
          '</button>'
        : '') +
      (st.canReturn
        ? ('<button type="button" class="btn btn--navy" data-action="order-start-return">' + t("Start return / exchange") + '</button>')
        : '') +
      ('<button type="button" class="btn btn--subtle" data-action="order-ask-copilot">' + t("Ask Copilot about this order") + '</button>') +
      '<button type="button" class="btn btn--subtle" data-action="retry-order"' +
      (busy ? ' disabled' : '') +
      ('>' + t("Refresh status") + '</button>') +
      '</div>' +
      '</div>' +
      '<section aria-labelledby="receipt-heading">' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      ('<h2 class="section-title" id="receipt-heading">' + t("Order receipt") + '</h2>') +
      '</div>' +
      '<div class="section-header__right">' +
      ('<span class="object-count">' + t("Total") + ' ') +
      escapeHtml(formatUsd(order.total_cents)) +
      '</span>' +
      '</div>' +
      '</div>' +
      receiptItemsHtml +
      '</section>' +
      '<div class="order-footer-nav">' +
      ('<a href="?view=orders" class="btn btn--outline">' + t("&larr; All orders") + '</a>') +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      ('" class="btn btn--navy">' + t("Continue shopping") + '</a>') +
      '</div>' +
      '</section>' +
      '</div>'
    );
  }

  function updateProductGalleryDom() {
    const p = localizedProduct(state.productDetail.product);
    if (!p) return;
    const images = getProductImages(p);
    if (!images.length) return;
    const activeIdx = Math.min(state.productDetail.activeImageIndex, images.length - 1);
    const activeImgUrl = images[activeIdx];
    const gallery = document.getElementById('pdp-gallery');
    if (!gallery) {
      render();
      return;
    }

    const stage = gallery.querySelector('.gallery__stage');
    if (stage) {
      let imgEl = stage.querySelector('.gallery__img');
      if (!imgEl) {
        const fallback = stage.querySelector('.product-card__img-fallback');
        imgEl = document.createElement('img');
        imgEl.className = 'gallery__img';
        if (fallback) {
          stage.replaceChild(imgEl, fallback);
        } else {
          stage.insertBefore(imgEl, stage.firstChild);
        }
      }
      delete imgEl.dataset.errorHandled;
      imgEl.dataset.fallbackLabel = p.title || t("Product");
      imgEl.src = activeImgUrl;
      imgEl.alt =
        (p.title || t("Product")) +
        (images.length > 1 ? t(" — angle ") + (activeIdx + 1) + t(" of ") + images.length : '');

      const counter = stage.querySelector('.gallery__counter');
      if (counter) {
        counter.textContent = activeIdx + 1 + ' / ' + images.length;
      }
    }

    const thumbs = gallery.querySelectorAll('.gallery__thumb');
    thumbs.forEach(function (thumb) {
      const idx = Number(thumb.getAttribute('data-index'));
      const active = idx === activeIdx;
      thumb.classList.toggle('is-active', active);
      thumb.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function updatePdpQuantityDom() {
    const p = localizedProduct(state.productDetail.product);
    if (!p) return;
    const stock = getStockInfo(p.stock);
    const inBag = getCartQuantityForProduct(p.id);
    const remainingToAdd = Math.max(0, stock.count - inBag);
    const qty = Math.max(1, Math.min(state.productDetail.selectedQty, Math.max(1, remainingToAdd)));
    state.productDetail.selectedQty = qty;

    const qtyEl = document.getElementById('pdp-qty-value');
    const decBtn = dom.appRoot && dom.appRoot.querySelector('[data-action="pdp-qty-dec"]');
    const incBtn = dom.appRoot && dom.appRoot.querySelector('[data-action="pdp-qty-inc"]');
    const addBtn = dom.appRoot && dom.appRoot.querySelector('[data-action="pdp-add-to-bag"]');

    if (!qtyEl || !decBtn || !incBtn || !addBtn) {
      render();
      return;
    }

    const isPending = state.cart.pendingIds.has(String(p.id));
    qtyEl.textContent = String(stock.available && remainingToAdd > 0 ? qty : 0);
    decBtn.disabled = !stock.available || remainingToAdd === 0 || qty <= 1;
    incBtn.disabled = !stock.available || remainingToAdd === 0 || qty >= remainingToAdd;
    addBtn.disabled = !stock.available || remainingToAdd === 0 || isPending;
    if (stock.available && remainingToAdd > 0 && !isPending) {
      addBtn.textContent = t("Add to bag — ") + formatUsd((Number(p.price_cents) || 0) * qty);
    }
  }

  function runRouteCleanups() {
    if (typeof activeViewCleanup === 'function') {
      activeViewCleanup();
      activeViewCleanup = null;
    }
    if (typeof activePdpCleanup === 'function') {
      activePdpCleanup();
      activePdpCleanup = null;
    }
  }

  function render() {
    if (!dom.appRoot) return;
    runRouteCleanups();
    state.ui.transitionClaimed = false;
    let html = '';
    const v = state.route.view;

    if (v === 'profile') {
      dom.appRoot.replaceChildren();
      activeViewCleanup = mountProfileView(dom.appRoot, {
        initialTab: state.route.tab || 'overview',
        navigate: navigate,
        showToast: showToast,
        announce: announce,
        openAuthDialog: openAuthDialog,
        reloadCart: loadCart,
      });
      return;
    }

    if (v === 'ops') {
      dom.appRoot.replaceChildren();
      activeViewCleanup = mountOpsView(dom.appRoot, {
        navigate: navigate,
        showToast: showToast,
        announce: announce,
        openAuthDialog: openAuthDialog,
      });
      return;
    }

    if (v === 'catalog') {
      html = renderCatalogView();
    } else if (v === 'visual') {
      html = renderVisualSearchView();
    } else if (v === 'product') {
      html = renderProductDetailView();
    } else if (v === 'saved') {
      html = renderSavedProducts([...state.slugIndex.values()], { buildHref: buildRouteUrl, loading: savedLoading });
    } else if (v === 'about') {
      html = renderAboutView();
    } else if (v === 'cart') {
      html = renderCartView();
    } else if (v === 'orders') {
      html = renderOrdersListView();
    } else if (v === 'order') {
      html = renderOrderDetailView();
    } else {
      html = renderCatalogView();
    }

    dom.appRoot.innerHTML = html;
    bindViewSpecificInputs();
    if (v === 'product' && state.productDetail.product && !state.productDetail.loading && !state.productDetail.error) {
      activePdpCleanup = enhanceProductView(
        dom.appRoot,
        state.productDetail.rawPage || {
          product: state.productDetail.product,
          similar: state.productDetail.similar,
          complements: state.productDetail.complements,
        },
        { navigate: navigate, showToast: showToast, announce: announce }
      );
    }
    if (dom.quickDialog && dom.quickDialog.open && state.ui.quickViewId) {
      renderQuickViewDialog();
    }
  }

  function renderQuickViewDialog() {
    if (!dom.quickDialog || !dom.quickDialogBody) return;
    const product = localizedProduct(findProductById(state.ui.quickViewId));
    if (!product) return;

    const imgUrl = safeUrl(
      product.image || (Array.isArray(product.images) ? product.images[0] : ''),
      false
    );
    const stock = getStockInfo(product.stock);
    const inBag = getCartQuantityForProduct(product.id);
    const remaining = Math.max(0, stock.count - inBag);
    const qty = Math.max(1, Math.min(state.ui.quickViewQty || 1, Math.max(1, remaining)));
    state.ui.quickViewQty = qty;
    const isPending = state.cart.pendingIds.has(String(product.id));
    const pdpHref = product.slug ? buildRouteUrl({ view: 'product', slug: product.slug }) : '#';
    const colLabel = product.collection ? getCollectionLabel(product.collection) : '';

    dom.quickDialogBody.innerHTML =
      ('<button type="button" class="quick-dialog__close" data-action="quick-view-close" aria-label="' + t("Close quick view") + '">&times;</button>') +
      '<div class="quick-dialog__grid">' +
      '<div class="quick-dialog__media">' +
      (imgUrl
        ? '<img class="quick-dialog__img" src="' +
          escapeHtml(imgUrl) +
          '" alt="' +
          escapeHtml(product.title || t("Catalog product")) +
          '" width="560" height="560" decoding="async">'
        : ('<span class="product-card__img-fallback">' + t("No image") + '</span>')) +
      '</div>' +
      '<div class="quick-dialog__panel">' +
      '<div class="pdp-overline">' +
      (product.brand ? '<span class="pdp-brand">' + escapeHtml(product.brand) + '</span>' : '') +
      (colLabel ? '<span class="badge">' + escapeHtml(colLabel) + '</span>' : '') +
      (product.kind ? '<span class="badge">' + escapeHtml(t(product.kind)) + '</span>' : '') +
      '</div>' +
      '<h2 class="quick-dialog__title" id="quick-view-title">' +
      escapeHtml(product.title || t("Catalog object")) +
      '</h2>' +
      '<div class="pdp-price-block">' +
      '<span class="pdp-price">' +
      escapeHtml(formatUsd(product.price_cents)) +
      '</span>' +
      '<span class="badge badge--' +
      stock.tone +
      '"><span class="badge__dot" aria-hidden="true"></span>' +
      escapeHtml(stock.label) +
      '</span>' +
      '</div>' +
      (product.description
        ? '<p class="pdp-desc">' + escapeHtml(product.description) + '</p>'
        : '') +
      '<div class="pdp-buy-controls">' +
      ('<div class="stepper" role="group" aria-label="' + t("Quantity to add") + '">') +
      ('<button type="button" class="stepper__btn" data-action="qv-qty-dec" aria-label="' + t("Decrease quantity") + '"') +
      (!stock.available || remaining === 0 || qty <= 1 ? ' disabled' : '') +
      '>&minus;</button>' +
      '<span class="stepper__value">' +
      (stock.available && remaining > 0 ? qty : 0) +
      '</span>' +
      ('<button type="button" class="stepper__btn" data-action="qv-qty-inc" aria-label="' + t("Increase quantity") + '"') +
      (!stock.available || remaining === 0 || qty >= remaining ? ' disabled' : '') +
      '>+</button>' +
      '</div>' +
      '<button type="button" class="btn btn--cobalt" data-action="qv-add-to-bag"' +
      (!stock.available || remaining === 0 || isPending ? ' disabled' : '') +
      '>' +
      (!stock.available
        ? t("Out of stock")
        : remaining === 0
          ? t("Max stock in bag (") + inBag + ')'
          : isPending
            ? t("Updating…")
            : t("Add to bag — ") + escapeHtml(formatUsd((Number(product.price_cents) || 0) * qty))) +
      '</button>' +
      '</div>' +
      (inBag > 0
        ? '<div class="pdp-in-bag">' +
          '<span><strong>' +
          escapeHtml(pluralize(inBag, 'unit', 'units')) +
          ('</strong> ' + t("in your bag.") + '</span>') +
          ('<a href="/?view=cart" class="text-link">' + t("Open bag &rarr;") + '</a>') +
          '</div>'
        : '') +
      '<div class="quick-dialog__footer">' +
      '<a href="' +
      escapeHtml(pdpHref) +
      ('" class="btn btn--outline btn--sm">' + t("Full product details &amp; similar items &rarr;") + '</a>') +
      '</div>' +
      '</div>' +
      '</div>';
  }

  function openQuickView(productId) {
    if (!dom.quickDialog) return;
    const product = findProductById(productId);
    if (!product) return;
    state.ui.quickViewId = String(product.id);
    state.ui.quickViewQty = 1;
    renderQuickViewDialog();
    persistViewedProduct(product);
    if (!dom.quickDialog.open && typeof dom.quickDialog.showModal === 'function') {
      dom.quickDialog.showModal();
    }
  }

  function closeQuickView() {
    if (dom.quickDialog && dom.quickDialog.open) {
      dom.quickDialog.close();
    }
    state.ui.quickViewId = '';
  }

  // Fallback for browsers without <dialog closedby="any"> support (modern-web-guidance: light-dismiss-a-dialog)
  if (dom.quickDialog && !('closedBy' in window.HTMLDialogElement.prototype)) {
    dom.quickDialog.addEventListener('click', function (ev) {
      if (ev.target !== dom.quickDialog) return;
      const rect = dom.quickDialog.getBoundingClientRect();
      const inside =
        rect.top <= ev.clientY &&
        ev.clientY <= rect.top + rect.height &&
        rect.left <= ev.clientX &&
        ev.clientX <= rect.left + rect.width;
      if (!inside) {
        dom.quickDialog.close();
      }
    });
  }

  function renderPhotoSearchModal(prefill) {
    if (!dom.photoDialogBody) return;
    const initQ = prefill && prefill.q != null ? prefill.q : state.visual.q || '';
    const initCol =
      prefill && prefill.collection != null ? prefill.collection : state.visual.collection || '';

    let colOptions = ('<option value="">' + t("All collections") + '</option>');
    for (let i = 0; i < state.collections.length; i += 1) {
      const col = state.collections[i];
      const selected = String(initCol) === String(col.id) ? ' selected' : '';
      colOptions +=
        '<option value="' +
        escapeHtml(col.id) +
        '"' +
        selected +
        '>' +
        escapeHtml(getCollectionLabel(col.id)) +
        (col.count != null ? ' (' + escapeHtml(col.count) + ')' : '') +
        '</option>';
    }

    dom.photoDialogBody.innerHTML =
      ('<button type="button" class="quick-dialog__close" data-action="photo-modal-close" aria-label="' + t("Close photo search") + '">&times;</button>') +
      '<div class="photo-dialog__header">' +
      ('<h2 class="photo-dialog__title" id="photo-dialog-title">' + t("Search by photo") + '<span class="accent-dot">.</span></h2>') +
      ('<p class="photo-dialog__sub">' + t("Upload, drag &amp; drop, or paste any room or product photo to jump straight to live visual matches.") + '</p>') +
      '</div>' +
      '<input id="photo-modal-file-input" type="file" accept="image/*" hidden>' +
      '<div class="dropzone photo-dialog__dropzone" id="photo-modal-dropzone">' +
      '<div class="dropzone__icon" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M3 8a2 2 0 0 1 2-2h2.2l1.4-2h6.8l1.4 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/>' +
      '<circle cx="12" cy="13" r="3.5"/>' +
      '</svg>' +
      '</div>' +
      ('<h3 class="dropzone__title">' + t("Drop a photo here or browse") + '</h3>') +
      ('<p class="dropzone__hint">' + t("JPEG, PNG, or WebP &middot; Paste from clipboard with Ctrl+V") + '</p>') +
      '<div class="dropzone__actions">' +
      ('<button type="button" class="btn btn--cobalt" data-action="photo-modal-pick">' + t("Choose photo") + '</button>') +
      ('<button type="button" class="btn btn--subtle" data-action="photo-modal-sample">' + t("Try sample room photo") + '</button>') +
      '</div>' +
      '</div>' +
      '<div class="photo-dialog__refine">' +
      '<div class="field">' +
      ('<label class="field__label" for="photo-modal-q">' + t("Refine with words (optional)") + '</label>') +
      '<input id="photo-modal-q" class="field__input" type="search" dir="auto" value="' +
      escapeHtml(initQ) +
      ('" placeholder="' + t("e.g. navy velvet, cognac leather, brass lamp…") + '" autocomplete="off">') +
      '</div>' +
      '<div class="field">' +
      ('<label class="field__label" for="photo-modal-collection">' + t("Collection") + '</label>') +
      '<select id="photo-modal-collection" class="field__select">' +
      colOptions +
      '</select>' +
      '</div>' +
      '</div>';

    const fileInput = document.getElementById('photo-modal-file-input');
    if (fileInput) {
      fileInput.addEventListener('change', function () {
        if (fileInput.files && fileInput.files[0]) {
          const picked = fileInput.files[0];
          fileInput.value = '';
          submitPhotoFromModal(picked);
        }
      });
    }

    const dropzone = document.getElementById('photo-modal-dropzone');
    if (dropzone) {
      ['dragenter', 'dragover'].forEach(function (evtName) {
        dropzone.addEventListener(evtName, function (ev) {
          ev.preventDefault();
          dropzone.classList.add('is-dragover');
        });
      });

      ['dragleave', 'drop'].forEach(function (evtName) {
        dropzone.addEventListener(evtName, function (ev) {
          ev.preventDefault();
          dropzone.classList.remove('is-dragover');
        });
      });

      dropzone.addEventListener('drop', function (ev) {
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files[0]) {
          submitPhotoFromModal(files[0]);
        }
      });
    }
  }

  function openPhotoSearchModal(prefill) {
    if (!dom.photoDialog) {
      navigate({
        view: 'visual',
        q: (prefill && prefill.q) || '',
        collection: (prefill && prefill.collection) || '',
      });
      return;
    }
    ensureCollectionsLoaded();
    renderPhotoSearchModal(prefill || {});
    if (!dom.photoDialog.open && typeof dom.photoDialog.showModal === 'function') {
      dom.photoDialog.showModal();
    }
  }

  function closePhotoSearchModal() {
    if (dom.photoDialog && dom.photoDialog.open) {
      dom.photoDialog.close();
    }
  }

  function readPhotoModalFilters() {
    const qEl = document.getElementById('photo-modal-q');
    const colEl = document.getElementById('photo-modal-collection');
    return {
      q: qEl ? qEl.value.trim() : '',
      collection: colEl ? colEl.value.trim() : '',
    };
  }

  function submitPhotoFromModal(file) {
    if (!file) return;
    const filters = readPhotoModalFilters();
    selectVisualPhoto(file, (selected) => {
      state.visual.q = filters.q;
      state.visual.collection = filters.collection;
      closePhotoSearchModal();
      navigate({ view: 'visual', q: filters.q, collection: filters.collection });
      setVisualFile(selected);
    });
  }

  if (dom.photoDialog && !('closedBy' in window.HTMLDialogElement.prototype)) {
    dom.photoDialog.addEventListener('click', function (ev) {
      if (ev.target !== dom.photoDialog) return;
      const rect = dom.photoDialog.getBoundingClientRect();
      const inside =
        rect.top <= ev.clientY &&
        ev.clientY <= rect.top + rect.height &&
        rect.left <= ev.clientX &&
        ev.clientX <= rect.left + rect.width;
      if (!inside) {
        dom.photoDialog.close();
      }
    });
  }

  if (dom.homeVisualInput) {
    dom.homeVisualInput.addEventListener('change', function () {
      if (dom.homeVisualInput.files && dom.homeVisualInput.files[0]) {
        const picked = dom.homeVisualInput.files[0];
        dom.homeVisualInput.value = '';
        selectVisualPhoto(picked, (selected) => {
          state.visual.q = '';
          state.visual.collection = '';
          navigate({ view: 'visual', q: '', collection: '' });
          setVisualFile(selected);
        });
      }
    });
  }

  function bindViewSpecificInputs() {
    if (state.route.view === 'catalog') {
      const sortSelect = document.getElementById('catalog-sort-select');
      if (sortSelect) {
        sortSelect.addEventListener('change', function () {
          state.ui.sortBy = sortSelect.value || 'featured';
          render();
        });
      }
    }

    if (state.route.view === 'visual') {
      const fileInput = document.getElementById('visual-file-input');
      if (fileInput) {
        fileInput.addEventListener('change', function () {
          if (fileInput.files && fileInput.files[0]) {
            selectVisualPhoto(fileInput.files[0]);
            fileInput.value = '';
          }
        });
      }

      const refineForm = document.getElementById('visual-refine-form');
      const qInput = document.getElementById('visual-q-input');
      const colSelect = document.getElementById('visual-collection-select');

      if (qInput) {
        qInput.addEventListener('input', function () {
          state.visual.q = qInput.value;
        });
      }

      if (colSelect) {
        colSelect.addEventListener('change', function () {
          state.visual.collection = colSelect.value;
          if (state.visual.file) {
            executeVisualSearch();
          }
        });
      }

      if (refineForm) {
        refineForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          if (qInput) state.visual.q = qInput.value;
          if (colSelect) state.visual.collection = colSelect.value;
          executeVisualSearch();
        });
      }

      const dropzone = document.getElementById('visual-dropzone');
      if (dropzone) {
        ['dragenter', 'dragover'].forEach(function (evtName) {
          dropzone.addEventListener(evtName, function (ev) {
            ev.preventDefault();
            dropzone.classList.add('is-dragover');
          });
        });

        ['dragleave', 'drop'].forEach(function (evtName) {
          dropzone.addEventListener(evtName, function (ev) {
            ev.preventDefault();
            dropzone.classList.remove('is-dragover');
          });
        });

        dropzone.addEventListener('drop', function (ev) {
          const files = ev.dataTransfer && ev.dataTransfer.files;
          if (files && files[0]) {
            selectVisualPhoto(files[0]);
          }
        });
      }
    }
  }

  /* ========================================================================
     9. Global Event Delegation & Initialization
     ======================================================================== */

  async function loadSampleVisualPhoto() {
    try {
      const res = await window.fetch('/assets/sample-query.webp');
      if (!res.ok) {
        throw new Error(t("Could not load sample photograph."));
      }
      const blob = await res.blob();
      const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/webp';
      const sampleFile = new File([blob], 'sample-query.webp', {
        type: mime,
      });
      setVisualFile(sampleFile);
    } catch (err) {
      showToast((err && err.message) || t("Could not load sample photo."), { tone: 'error' });
    }
  }

  // Header search form
  if (dom.searchInput) {
    dom.searchInput.addEventListener('input', function () {
      if (dom.searchClear) {
        dom.searchClear.hidden = !dom.searchInput.value;
      }
      if (dom.searchForm) {
        dom.searchForm.classList.toggle('has-value', Boolean(dom.searchInput.value));
      }
    });
  }

  if (dom.searchClear) {
    dom.searchClear.addEventListener('click', function () {
      if (!dom.searchInput) return;
      dom.searchInput.value = '';
      dom.searchClear.hidden = true;
      if (dom.searchForm) {
        dom.searchForm.classList.remove('has-value');
      }
      dom.searchInput.focus();
      if (state.route.view === 'catalog' && state.route.q) {
        navigate({ view: 'catalog', q: '', collection: state.route.collection || '' });
      }
    });
  }

  if (dom.searchForm) {
    dom.searchForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      const q = dom.searchInput ? dom.searchInput.value.trim() : '';
      const collection = state.route.view === 'catalog' ? state.route.collection || '' : '';
      navigate({ view: 'catalog', q: q, collection: collection });
    });
  }

  // Delegated click handler for links & data-action controls
  document.addEventListener('click', function (ev) {
    const actionBtn = ev.target.closest('[data-action]');
    if (actionBtn) {
      const action = actionBtn.getAttribute('data-action');

      if (action === 'quick-add') {
        ev.preventDefault();
        const pid = actionBtn.getAttribute('data-product-id');
        const product = findProductById(pid);
        if (product) {
          addProductToBag(product, 1);
        }
        return;
      }

      if (action === 'quick-view') {
        ev.preventDefault();
        ev.stopPropagation();
        const pid = actionBtn.getAttribute('data-product-id');
        if (pid) {
          openQuickView(pid);
        }
        return;
      }

      if (action === 'quick-view-close') {
        ev.preventDefault();
        closeQuickView();
        return;
      }

      if (action === 'qv-qty-dec' || action === 'qv-qty-inc') {
        ev.preventDefault();
        const p = findProductById(state.ui.quickViewId);
        if (!p) return;
        const maxAdd = Math.max(1, (Number(p.stock) || 0) - getCartQuantityForProduct(p.id));
        const delta = action === 'qv-qty-inc' ? 1 : -1;
        state.ui.quickViewQty = Math.max(1, Math.min(maxAdd, (state.ui.quickViewQty || 1) + delta));
        renderQuickViewDialog();
        return;
      }

      if (action === 'qv-add-to-bag') {
        ev.preventDefault();
        const p = findProductById(state.ui.quickViewId);
        if (p) {
          const qtyToAdd = state.ui.quickViewQty || 1;
          state.ui.quickViewQty = 1;
          addProductToBag(p, qtyToAdd);
        }
        return;
      }

      if (action === 'set-grid-mode') {
        ev.preventDefault();
        const nextMode = actionBtn.getAttribute('data-mode') || 'large';
        state.ui.gridMode = nextMode;
        storageSet(STORAGE_KEYS.GRID_MODE, nextMode);
        render();
        return;
      }

      if (action === 'catalog-load-more') {
        ev.preventDefault();
        state.ui.homeLimit = (state.ui.homeLimit || 24) + 24;
        render();
        return;
      }

      if (action === 'catalog-show-all') {
        ev.preventDefault();
        state.ui.homeLimit = 9999;
        render();
        return;
      }

      if (action === 'photo-modal-close') {
        ev.preventDefault();
        closePhotoSearchModal();
        return;
      }

      if (action === 'photo-modal-pick') {
        ev.preventDefault();
        const input = document.getElementById('photo-modal-file-input');
        if (input) input.click();
        return;
      }

      if (action === 'photo-modal-sample') {
        ev.preventDefault();
        const filters = readPhotoModalFilters();
        state.visual.q = filters.q;
        state.visual.collection = filters.collection;
        closePhotoSearchModal();
        navigate({ view: 'visual', q: filters.q, collection: filters.collection });
        loadSampleVisualPhoto();
        return;
      }

      if (action === 'home-upload-photo') {
        ev.preventDefault();
        if (dom.homeVisualInput) {
          dom.homeVisualInput.click();
        } else {
          openPhotoSearchModal();
        }
        return;
      }

      if (action === 'home-demo-sample') {
        ev.preventDefault();
        navigate({ view: 'visual', q: '', collection: '' });
        loadSampleVisualPhoto();
        return;
      }

      if (action === 'clear-context') {
        ev.preventDefault();
        clearPersistedContext();
        showToast(t("Browsing context cleared."), { tone: 'info' });
        loadHomeContext();
        render();
        return;
      }

      if (action === 'retry-home-context') {
        ev.preventDefault();
        loadHomeContext();
        return;
      }

      if (action === 'retry-catalog') {
        ev.preventDefault();
        loadCatalog(state.route.q || '', state.route.collection || '');
        return;
      }

      if (action === 'retry-product') {
        ev.preventDefault();
        if (state.route.view === 'product') {
          loadProductDetail(state.route.slug);
        }
        return;
      }

      if (action === 'retry-cart') {
        ev.preventDefault();
        loadCart();
        return;
      }

      if (action === 'retry-orders') {
        ev.preventDefault();
        loadOrders();
        return;
      }

      if (action === 'retry-order') {
        ev.preventDefault();
        if (state.route.view === 'order') {
          loadOrderDetail(state.route.id, false);
        }
        return;
      }

      if (action === 'visual-pick') {
        ev.preventDefault();
        const input = document.getElementById('visual-file-input');
        if (input) input.click();
        return;
      }

      if (action === 'visual-sample') {
        ev.preventDefault();
        loadSampleVisualPhoto();
        return;
      }

      if (action === 'visual-clear') {
        ev.preventDefault();
        clearVisualPhoto();
        return;
      }

      if (action === 'visual-abort') {
        ev.preventDefault();
        abortVisualSearch();
        return;
      }

      if (action === 'visual-retry') {
        ev.preventDefault();
        executeVisualSearch();
        return;
      }

      if (action === 'visual-clear-filters') {
        ev.preventDefault();
        state.visual.q = '';
        state.visual.collection = '';
        executeVisualSearch();
        return;
      }

      if (action === 'gallery-select') {
        ev.preventDefault();
        const idx = Number(actionBtn.getAttribute('data-index'));
        if (Number.isFinite(idx) && idx >= 0) {
          state.productDetail.activeImageIndex = idx;
          updateProductGalleryDom();
        }
        return;
      }

      if (action === 'gallery-prev' || action === 'gallery-next') {
        ev.preventDefault();
        const imgs = getProductImages(state.productDetail.product);
        if (imgs.length > 1) {
          const delta = action === 'gallery-next' ? 1 : -1;
          state.productDetail.activeImageIndex =
            (state.productDetail.activeImageIndex + delta + imgs.length) % imgs.length;
          updateProductGalleryDom();
        }
        return;
      }

      if (action === 'pdp-qty-dec' || action === 'pdp-qty-inc') {
        ev.preventDefault();
        const p = state.productDetail.product;
        if (!p) return;
        const maxAdd = Math.max(1, (Number(p.stock) || 0) - getCartQuantityForProduct(p.id));
        const delta = action === 'pdp-qty-inc' ? 1 : -1;
        state.productDetail.selectedQty = Math.max(
          1,
          Math.min(maxAdd, state.productDetail.selectedQty + delta)
        );
        updatePdpQuantityDom();
        return;
      }

      if (action === 'pdp-add-to-bag') {
        ev.preventDefault();
        const p = state.productDetail.product;
        if (p) {
          const qtyToAdd = state.productDetail.selectedQty;
          state.productDetail.selectedQty = 1;
          addProductToBag(p, qtyToAdd);
        }
        return;
      }

      if (action === 'cart-set-qty') {
        ev.preventDefault();
        const pid = actionBtn.getAttribute('data-product-id');
        const nextQty = Number(actionBtn.getAttribute('data-qty'));
        const product = findProductById(pid);
        setCartQuantity(product ? product.id : pid, nextQty, {
          toastMessage:
            nextQty === 0
              ? t("Removed ") + (product ? localizedProduct(product).title : t('item')) + t(" from bag.")
              : t("Updated bag quantity to ") + nextQty + '.',
        });
        return;
      }

      if (action === 'place-order') {
        ev.preventDefault();
        submitSandboxCheckout();
        return;
      }

      if (
        action === 'order-pay' ||
        action === 'order-cancel' ||
        action === 'order-refund' ||
        action === 'order-ship' ||
        action === 'order-deliver'
      ) {
        ev.preventDefault();
        if (state.orderDetail.order && state.orderDetail.order.id != null) {
          const verb = action.replace('order-', '');
          runOrderLifecycleAction(state.orderDetail.order.id, verb);
        }
        return;
      }

      if (action === 'order-ask-copilot') {
        ev.preventDefault();
        if (state.orderDetail.order && state.orderDetail.order.id != null) {
          const ord = state.orderDetail.order;
          const copEv = new CustomEvent('sightcart:open-copilot', {
            bubbles: true,
            cancelable: true,
            detail: { orderId: ord.id, policyVersion: ord.policy_version || 'v2.0' },
          });
          const notCancelled = window.dispatchEvent(copEv);
          if (notCancelled && !window.__sightcartCopilotMounted) {
            showToast(
              t("Product & Policy Copilot is temporarily unavailable."),
              { tone: 'info' }
            );
          }
        }
        return;
      }

      if (action === 'order-start-return') {
        ev.preventDefault();
        if (state.orderDetail.order && state.orderDetail.order.id != null) {
          const ord = state.orderDetail.order;
          const retEv = new CustomEvent('sightcart:open-returns', {
            bubbles: true,
            cancelable: true,
            detail: { orderId: ord.id, order: ord },
          });
          const notCancelled = window.dispatchEvent(retEv);
          if (notCancelled && !window.__sightcartReturnsMounted) {
            showToast(
              t("Returns are temporarily unavailable."),
              { tone: 'info' }
            );
          }
        }
        return;
      }

      if (action === 'open-auth-modal') {
        ev.preventDefault();
        openAuthDialog('signin');
        return;
      }
    }

    // Smooth scroll links within the same page (e.g. Hero "Explore catalog")
    const scrollLink = ev.target.closest('a[data-scroll-target]');
    if (scrollLink) {
      const targetId = scrollLink.getAttribute('data-scroll-target');
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (targetEl) {
        ev.preventDefault();
        targetEl.focus({ preventScroll: true });
        targetEl.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
        return;
      }
    }

    // Intercept same-origin SPA navigation links
    const anchor = ev.target.closest('a[href]');
    if (!anchor || anchor.id === 'language-switch') return;
    if (
      ev.defaultPrevented ||
      ev.button !== 0 ||
      ev.metaKey ||
      ev.ctrlKey ||
      ev.shiftKey ||
      ev.altKey ||
      anchor.hasAttribute('download') ||
      (anchor.target && anchor.target !== '_self')
    ) {
      return;
    }

    const rawHref = anchor.getAttribute('href') || '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:')) {
      return;
    }

    let resolved;
    try {
      resolved = new URL(rawHref, window.location.href);
    } catch (_err) {
      return;
    }

    if (resolved.origin !== window.location.origin) {
      return;
    }
    if (!isSpaPathname(resolved.pathname)) {
      return;
    }

    ev.preventDefault();
    closeQuickView();
    const nextRoute = parseRouteFromUrl(resolved.href);
    if (nextRoute.view === 'visual' && state.route.view !== 'visual') {
      openPhotoSearchModal({ q: nextRoute.q || '', collection: nextRoute.collection || '' });
      return;
    }
    closePhotoSearchModal();
    clearTransitionClasses();
    if (state.route.view === 'product' && state.route.slug && nextRoute.view !== 'product') {
      state.ui.pendingTransitionSlug = state.route.slug;
    } else if (nextRoute.view === 'product' && nextRoute.slug) {
      const clickedCard = anchor.closest('.product-card');
      if (clickedCard) {
        clickedCard.classList.add('is-transitioning');
        state.ui.pendingTransitionSlug = nextRoute.slug;
      }
    }
    navigate(nextRoute);
  });

  // Quick '/' keyboard shortcut to focus search bar
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== '/' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = ev.target;
    if (
      t &&
      (t.tagName === 'INPUT' ||
        t.tagName === 'TEXTAREA' ||
        t.tagName === 'SELECT' ||
        t.isContentEditable)
    ) {
      return;
    }
    if (dom.searchInput) {
      ev.preventDefault();
      dom.searchInput.focus();
      dom.searchInput.select();
    }
  });

  // Keyboard navigation for product image gallery
  document.addEventListener('keydown', function (ev) {
    if (state.route.view !== 'product') return;
    if (!ev.target || !ev.target.closest('#pdp-gallery')) return;
    const imgs = getProductImages(state.productDetail.product);
    if (imgs.length <= 1) return;

    if (ev.key === bi('ArrowRight', 'ArrowLeft')) {
      ev.preventDefault();
      state.productDetail.activeImageIndex =
        (state.productDetail.activeImageIndex + 1) % imgs.length;
      updateProductGalleryDom();
    } else if (ev.key === bi('ArrowLeft', 'ArrowRight')) {
      ev.preventDefault();
      state.productDetail.activeImageIndex =
        (state.productDetail.activeImageIndex - 1 + imgs.length) % imgs.length;
      updateProductGalleryDom();
    }
  });

  // Clipboard paste support on Visual Search view or open Photo Search popup
  document.addEventListener('paste', function (ev) {
    const modalOpen = Boolean(dom.photoDialog && dom.photoDialog.open);
    if (state.route.view !== 'visual' && !modalOpen) return;
    const clipboard = ev.clipboardData;
    if (!clipboard || !clipboard.items) return;
    for (let i = 0; i < clipboard.items.length; i += 1) {
      const item = clipboard.items[i];
      if (item && item.kind === 'file' && item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          ev.preventDefault();
          if (modalOpen) {
            submitPhotoFromModal(file);
          } else {
            selectVisualPhoto(file);
          }
          return;
        }
      }
    }
  });

  // Graceful fallback for broken product or hero images
  document.addEventListener(
    'error',
    function (ev) {
      const img = ev.target;
      if (!img || img.tagName !== 'IMG' || img.dataset.errorHandled) return;
      img.dataset.errorHandled = '1';

      if (img.dataset.heroImg) {
        img.style.display = 'none';
        return;
      }

      if (img.classList.contains('brand__mark')) {
        img.style.visibility = 'hidden';
        return;
      }

      const fallbackLabel = img.dataset.fallbackLabel || t("Image unavailable");
      const span = document.createElement('span');
      span.className = 'product-card__img-fallback';
      span.textContent = fallbackLabel;
      if (img.parentNode) {
        img.parentNode.replaceChild(span, img);
      }
    },
    true
  );

  // Browser Back / Forward support
  window.addEventListener('popstate', function () {
    const route = parseRouteFromUrl(window.location.href);
    enterRoute(route, { scrollTop: false, focusMain: false });
  });

  if (dom.copilotBtn) {
    dom.copilotBtn.addEventListener('click', function () {
      const detail =
        state.route.view === 'product' && state.productDetail.product
          ? {
              source: 'header',
              slug: state.productDetail.product.slug,
              productId: state.productDetail.product.id,
              title: localizedProduct(state.productDetail.product).title,
            }
          : state.route.view === 'order' && state.orderDetail.order
            ? {
                source: 'header',
                orderId: state.orderDetail.order.id,
                policyVersion: state.orderDetail.order.policy_version || 'v2.0',
              }
            : { source: 'header' };
      const copEv = new CustomEvent('sightcart:open-copilot', {
        bubbles: true,
        cancelable: true,
        detail: detail,
      });
      const notCancelled = window.dispatchEvent(copEv);
      if (notCancelled && !window.__sightcartCopilotMounted) {
        showToast(t("Product & Policy Copilot is temporarily unavailable."), { tone: 'info' });
      }
    });
  }

  window.addEventListener('sightcart:session-changed', function () {
    if (state.orders.abortController) state.orders.abortController.abort();
    if (state.orderDetail.abortController) state.orderDetail.abortController.abort();
    state.orders.list = [];
    state.orders.loaded = false;
    state.orderDetail.order = null;
    loadCart();
    if (state.route.view === 'orders') {
      loadOrders();
    } else if (state.route.view === 'order') {
      loadOrderDetail(state.route.id, false);
    } else if (state.route.view === 'profile' || state.route.view === 'ops') {
      render();
    }
  });

  function initDesktopHeader() {
    const desktop = window.matchMedia('(min-width: 1024px)');
    const header = document.getElementById('site-header');
    const account = document.getElementById('desktop-account');
    const summary = account.querySelector('summary');
    const links = account.querySelector('.desktop-account__links');
    const localeLink = document.getElementById('language-switch');
    const accountItems = [dom.profileBtn, dom.ordersBtn, document.getElementById('nav-ops-btn'), dom.accountBtn];
    const movedItems = [dom.photoBtn, localeLink, ...accountItems];
    const slots = movedItems.map((item) => {
      const marker = document.createComment('header item position');
      item.before(marker);
      return marker;
    });

    function arrangeHeader() {
      account.open = false;
      account.hidden = !desktop.matches;
      header.classList.toggle('site-header--desktop-a', desktop.matches);
      if (desktop.matches) {
        dom.searchForm.appendChild(dom.photoBtn);
        dom.cartBtn.before(localeLink);
        links.append(...accountItems);
      } else {
        movedItems.forEach((item, index) => slots[index].after(item));
      }
    }

    links.addEventListener('click', (event) => {
      if (!event.target.closest('a, button')) return;
      summary.focus();
      account.open = false;
    }, { capture: true });
    document.addEventListener('click', (event) => {
      if (account.open && !account.contains(event.target)) account.open = false;
    });
    account.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !account.open) return;
      event.preventDefault();
      account.open = false;
      summary.focus();
    });
    desktop.addEventListener('change', arrangeHeader);
    arrangeHeader();
  }

  // Bootstrap initial app state
  function init() {
    initializeLocaleShell(t);
    initDeliveryQuote();
    initSavedProducts({ onChange: ({ type }) => {
      if (state.route.view !== 'saved') return;
      if (type === 'storage') loadSavedProducts();
      else render();
    } });
    const switchLink = document.getElementById('language-switch');
    switchLink.lang = bi('ar', 'en');
    switchLink.hreflang = switchLink.lang;
    switchLink.textContent = bi('العربية', 'English');
    initDesktopHeader();
    initAuthDialog({ showToast: showToast });
    initCopilotDrawer();
    initReturnsDrawer({ showToast: showToast });
    window.addEventListener('sightcart:returns-updated', function (ev) {
      if (state.route.view === 'order' && state.route.id) {
        loadOrderDetail(state.route.id, false);
      }
    });
    bootstrapSession()
      .then(function () {
        if (state.route.view === 'catalog' && state.catalog.error) {
          loadCatalog(state.route.q || '', state.route.collection || '');
          if (!state.route.q && !state.route.collection) {
            loadHomeContext();
          }
        }
        if (state.route.view === 'order' || state.route.view === 'profile' || state.route.view === 'ops') {
          render();
        }
      })
      .catch(function () {
        return null;
      });
    const initialRoute = parseRouteFromUrl(window.location.href);
    const keepUrl = /^\/store\/p\//i.test(window.location.pathname)
      ? window.location.pathname + window.location.search
      : buildRouteUrl(initialRoute);
    window.history.replaceState({ route: initialRoute }, '', keepUrl);
    loadCart();
    enterRoute(initialRoute, { scrollTop: false, focusMain: false });
  }

  init();
