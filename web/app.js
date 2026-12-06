import { apiFetch, profileApi } from '/assets/js/api.js';
import { initAuthDialog, openAuthDialog } from '/assets/js/auth-drawer.js';
import { initCopilotDrawer } from '/assets/js/copilot-drawer.js';
import { enhanceProductView } from '/assets/js/product-enhancements.js';
import { mountProfileView } from '/assets/js/profile-view.js';
import { bootstrapSession, getSessionRouteSignal, getSessionState } from '/assets/js/session.js';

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
  const USD_FORMATTER = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  });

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
    storageSet(STORAGE_KEYS.LAST_VIEWED_TITLE, String(product.title || token));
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
      return new Intl.DateTimeFormat('en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date);
    } catch (_err) {
      return date.toLocaleString();
    }
  }

  function pluralize(count, singular, plural) {
    const n = Number(count) || 0;
    return n + ' ' + (n === 1 ? singular : plural);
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
      return { available: false, count: 0, tone: 'danger', shortClass: 'out', label: 'Out of stock' };
    }
    if (n <= 3) {
      return { available: true, count: n, tone: 'warn', shortClass: 'low', label: 'Only ' + n + ' left' };
    }
    return { available: true, count: n, tone: 'success', shortClass: 'in', label: 'In stock (' + n + ')' };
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
      title: (item && item.title) || (nested && nested.title) || 'Catalog item',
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
        label: raw ? humanizeToken(raw) : 'Awaiting payment',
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
        label: humanizeToken(raw),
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
        label: 'Shipped',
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
        label: 'Delivered',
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
        label: 'Expired',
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
        label: 'Cancelled',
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
        label: 'Refunded',
        tone: 'info',
        canPay: false,
        canCancel: false,
        canRefund: false,
      };
    }

    return {
      key: 'other',
      raw: raw || 'unknown',
      label: raw ? humanizeToken(raw) : 'Unknown status',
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
    if (!collectionId) return 'All objects';
    for (let i = 0; i < state.collections.length; i += 1) {
      if (String(state.collections[i].id) === String(collectionId)) {
        return state.collections[i].label || humanizeToken(collectionId);
      }
    }
    return humanizeToken(collectionId);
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

    announce(message, tone === 'error');

    if (!dom.toastStack) return;

    const toast = document.createElement('div');
    toast.className = 'toast' + (tone === 'error' ? ' toast--error' : tone === 'success' ? ' toast--success' : '');
    toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    toast.appendChild(textSpan);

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
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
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

    if (duration > 0) {
      timer = window.setTimeout(removeToast, duration);
    }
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
    if (view === 'orders') {
      return { view: 'orders' };
    }
    return { view: 'catalog', q: q, collection: collection };
  }

  function buildRouteUrl(route) {
    const currentPath = window.location.pathname || '/';
    const base = currentPath === '/store/' ? '/store/' : '/';
    const params = new URLSearchParams();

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
    } else if (route.view === 'orders') {
      params.set('view', 'orders');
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
        title = 'Search “' + r.q + '” — Sightcart';
      } else if (r.collection) {
        title = getCollectionLabel(r.collection) + ' — Sightcart';
      } else {
        title = 'Sightcart — Visual Storefront';
      }
    } else if (r.view === 'visual') {
      title = 'Photo search — Sightcart';
    } else if (r.view === 'product') {
      title =
        state.productDetail.product && state.productDetail.product.slug === r.slug
          ? state.productDetail.product.title + ' — Sightcart'
          : 'Product — Sightcart';
    } else if (r.view === 'cart') {
      const count = getCartTotalCount();
      title = (count > 0 ? 'Bag (' + count + ')' : 'Bag') + ' — Sightcart';
    } else if (r.view === 'orders') {
      title = 'Orders — Sightcart';
    } else if (r.view === 'order') {
      title = 'Order ' + r.id + ' — Sightcart';
    } else if (r.view === 'profile') {
      title = 'Profile Hub — Sightcart';
    } else if (r.view === 'ops') {
      title = 'Operations Console — Sightcart';
    }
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
          'Found ' + pluralize(state.catalog.total, 'object', 'objects') + ' for ' + q + '.'
        );
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.catalog.abortController !== controller) return;
      state.catalog.loading = false;
      state.catalog.error = err.message || 'Could not load catalog.';
      render();
      announce(state.catalog.error, true);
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
      state.homeContext.error = err.message || 'Could not load home picks.';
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
        throw new Error('Product details were empty.');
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
      state.productDetail.error = err.message || 'Could not load product details.';
      render();
      announce(state.productDetail.error, true);
    }
  }

  /* Visual Search Actions */

  function setVisualFile(file) {
    if (!file) return;

    if (file.size === 0) {
      state.visual.error = 'The selected file is empty. Please choose a valid image.';
      render();
      announce(state.visual.error, true);
      return;
    }

    const extOk = /\.(jpe?g|png|webp|gif|avif)$/i.test(String(file.name || ''));
    if (file.type && !file.type.startsWith('image/') && !extOk) {
      state.visual.error = 'Please upload an image file (JPEG, PNG, WebP, or GIF).';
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
    announce('Reference photo removed.');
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
    announce('Photo search cancelled.');
  }

  async function executeVisualSearch() {
    if (!state.visual.file) {
      state.visual.error = 'Upload a reference photo first, then refine with words or a collection.';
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
    announce(q ? 'Searching visual matches refined by ' + q + '.' : 'Searching visual matches for your photo.');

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
        announce('Found ' + pluralize(products.length, 'visual match', 'visual matches') + '.');
      } else {
        announce('No visual matches found for this photo and filter.');
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return;
      }
      if (seq !== state.visual.requestSeq) return;

      state.visual.loading = false;
      state.visual.aborted = false;
      state.visual.abortController = null;
      state.visual.error = err.message || 'Visual search failed. Please try again.';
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
      state.cart.error = err.message || 'Could not load shopping bag.';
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
          actionLabel: opts.showBagLink ? 'Open bag →' : '',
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
      showToast(err.message || 'Could not update your bag.', { tone: 'error' });
    }
  }

  function addProductToBag(product, delta) {
    if (!product) return;
    const stock = Number(product.stock) || 0;
    if (stock <= 0) {
      showToast(product.title + ' is currently out of stock.', { tone: 'error' });
      return;
    }
    const existing = getCartQuantityForProduct(product.id);
    if (existing >= stock) {
      showToast(
        'Maximum available stock (' + stock + ') for ' + product.title + ' is already in your bag.',
        { tone: 'info', actionLabel: 'Open bag →', actionHref: '/?view=cart' }
      );
      return;
    }
    const nextQty = Math.min(stock, existing + Math.max(1, Number(delta) || 1));
    const addedCount = nextQty - existing;
    setCartQuantity(product.id, nextQty, {
      toastMessage:
        'Added ' +
        (addedCount > 1 ? addedCount + ' × ' : '') +
        product.title +
        ' to bag (' +
        nextQty +
        ' in bag).',
      showBagLink: state.route.view !== 'cart',
    });
  }

  async function submitSandboxCheckout() {
    if (state.checkout.submitting) return;
    if (!state.cart.items.length) {
      showToast('Your bag is empty.', { tone: 'error' });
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

      showToast('Sandbox order placed — no payment card charged.', { tone: 'success' });

      if (unwrapped && unwrapped.id != null) {
        navigate({ view: 'order', id: String(unwrapped.id) });
      } else {
        navigate({ view: 'orders' });
      }
    } catch (err) {
      state.checkout.submitting = false;
      state.checkout.error = err.message || 'Sandbox checkout could not be completed.';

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
      state.orders.error = err.message || 'Could not load orders.';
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
      state.orderDetail.error = err.message || 'Could not load order details.';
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
      pay: 'Sandbox payment recorded for this order.',
      cancel: 'Sandbox order cancelled.',
      refund: 'Sandbox refund processed for this order.',
      ship: 'Sandbox shipment recorded.',
      deliver: 'Sandbox delivery recorded.',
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
      showToast(labels[action] || 'Order updated.', { tone: 'success' });
    } catch (err) {
      state.orderDetail.actionPending = '';
      state.orderDetail.actionError = err.message || 'Could not update order status.';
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
      '>All</a>';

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
        escapeHtml(col.label || humanizeToken(col.id)) +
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
        'Shopping bag, ' + pluralize(count, 'item', 'items') + ', subtotal ' + formatUsd(state.cart.subtotal_cents)
      );
    }
  }

  function syncHeaderControls() {
    syncHeaderNav();
    syncHeaderCartBadge();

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
    return parts.join(' · ') || 'Reference photograph ready';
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
    return '<div class="product-grid" aria-busy="true" aria-label="Loading products">' + cards + '</div>';
  }

  function renderProductCard(product, options) {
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
        '<span class="badge badge--danger"><span class="badge__dot" aria-hidden="true"></span>Out of stock</span>'
      );
    } else if (stock.shortClass === 'low') {
      badges.push(
        '<span class="badge badge--warn"><span class="badge__dot" aria-hidden="true"></span>' +
          escapeHtml(stock.label) +
          '</span>'
      );
    }

    const metaParts = [];
    if (product.kind) metaParts.push(product.kind);
    if (product.collection) metaParts.push(getCollectionLabel(product.collection));

    let addLabel = '+ Add';
    if (!stock.available) {
      addLabel = 'Unavailable';
    } else if (isPending) {
      addLabel = 'Updating…';
    } else if (atLimit) {
      addLabel = 'In bag (' + inBag + ')';
    } else if (inBag > 0) {
      addLabel = '+ Add (' + inBag + ')';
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
      '" aria-label="Quick view ' +
      escapeHtml(product.title || 'product') +
      '" title="Quick view">' +
      '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M1.75 10S4.75 4.5 10 4.5 18.25 10 18.25 10 15.25 15.5 10 15.5 1.75 10 1.75 10Z"/>' +
      '<circle cx="10" cy="10" r="2.5"/>' +
      '</svg>' +
      '<span>Quick view</span>' +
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
          escapeHtml(product.title || 'Catalog product') +
          '" width="480" height="480" loading="lazy" decoding="async" data-fallback-label="' +
          escapeHtml(product.title || 'Product') +
          '">'
        : '<span class="product-card__img-fallback">No image</span>') +
      '</div>' +
      '<div class="product-card__body">' +
      (product.brand
        ? '<p class="product-card__brand">' + escapeHtml(product.brand) + '</p>'
        : '') +
      '<h3 class="product-card__title">' +
      escapeHtml(product.title || 'Untitled object') +
      '</h3>' +
      (product.description
        ? '<p class="product-card__desc">' + escapeHtml(product.description) + '</p>'
        : '') +
      (metaParts.length
        ? '<p class="product-card__meta">' + escapeHtml(metaParts.join(' · ')) + '</p>'
        : '') +
      (opts.reason
        ? '<p class="product-card__reason">' + escapeHtml(opts.reason) + '</p>'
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
      ' aria-label="Add ' +
      escapeHtml(product.title || 'item') +
      ' to bag">' +
      escapeHtml(addLabel) +
      '</button>' +
      '</div>' +
      '</article>'
    );
  }

  function renderEditorialHero() {
    const heroProd = state.catalog.heroProduct;
    const heroHref =
      heroProd && heroProd.slug
        ? buildRouteUrl({ view: 'product', slug: heroProd.slug })
        : '';
    const shouldEnter = !state.ui.heroEntered;
    if (shouldEnter) {
      state.ui.heroEntered = true;
      window.setTimeout(function () {
        const heroEl = dom.appRoot && dom.appRoot.querySelector('.hero.is-entering');
        if (heroEl) heroEl.classList.remove('is-entering');
      }, 1050);
    }

    const quickPrompts = ['velvet chair', 'brass lamp', 'cognac leather', 'macbook', 'coffee press'];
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
      '" aria-label="Editorial feature">' +
      '<div class="hero__media">' +
      '<img class="hero__img" src="' +
      HERO_IMAGE_PATH +
      '" alt="Editorial room interior featuring live catalog furniture" width="1120" height="760" fetchpriority="high" decoding="async" data-hero-img="1">' +
      '<span class="hero__media-tag">Live scene &middot; Tap pin to inspect</span>' +
      (heroProd && heroHref
        ? '<a class="hero__pin" href="' +
          escapeHtml(heroHref) +
          '" aria-label="Inspect ' +
          escapeHtml((heroProd.brand ? heroProd.brand + ' ' : '') + heroProd.title) +
          '">+</a>' +
          '<a class="hero__caption" href="' +
          escapeHtml(heroHref) +
          '">' +
          (heroProd.brand
            ? '<span class="hero__caption-brand">' +
              escapeHtml(heroProd.brand) +
              '</span><span class="hero__caption-sep" aria-hidden="true">/</span>'
            : '') +
          '<span class="hero__caption-title">' +
          'Aiden leather chair</span>' +
          '<span class="hero__caption-price">' +
          escapeHtml(formatUsd(heroProd.price_cents)) +
          '</span>' +
          '<span aria-hidden="true">&#8599;</span>' +
          '</a>'
        : '') +
      '</div>' +
      '<div class="hero__panel">' +
      '<h1 class="hero__title">Find it from a photo.</h1>' +
      '<p class="hero__desc">Upload any room or product shot to retrieve visually matching pieces, refine by material or silhouette, and explore 250 curated objects.</p>' +
      '<div class="hero__actions">' +
      '<button type="button" class="btn btn--cobalt" data-action="home-upload-photo">' +
      '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M2.5 6.5A1.75 1.75 0 0 1 4.25 4.75h1.9l1.15-1.5h5.4l1.15 1.5h1.9A1.75 1.75 0 0 1 17.5 6.5v8.25a1.75 1.75 0 0 1-1.75 1.75H4.25a1.75 1.75 0 0 1-1.75-1.75V6.5Z"/>' +
      '<circle cx="10" cy="10.5" r="3"/>' +
      '</svg>' +
      '<span>Upload a photo</span>' +
      '</button>' +
      '<a href="?view=visual" class="btn btn--outline">Photo studio</a>' +
      '<a href="#catalog-section" class="btn btn--ghost-ink" data-scroll-target="catalog-section">' +
      'Browse all <span aria-hidden="true">&#8595;</span></a>' +
      '</div>' +
      '<div class="hero__prompts" aria-label="Popular searches">' +
      '<span class="hero__prompts-label">Try:</span>' +
      promptChipsHtml +
      '</div>' +
      '<div class="hero__trust" aria-label="Storefront capabilities">' +
      '<span class="hero__trust-item"><strong>250</strong> live objects</span>' +
      '<span aria-hidden="true">&middot;</span>' +
      '<span class="hero__trust-item"><strong>13</strong> departments</span>' +
      '<span aria-hidden="true">&middot;</span>' +
      '<span class="hero__trust-item">SigLIP-2 + LambdaRank</span>' +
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
      { id: 'home', title: 'Home & Living', sub: 'Accent chairs, sofas & statement tables', ids: [1000, 12, 11] },
      { id: 'workspace', title: 'Workspace & Lighting', sub: 'Brass lamps, studio seating & desk gear', ids: [1032, 1033, 14] },
      { id: 'style', title: 'Style & Carry', sub: 'Leather bags, watches & travel cases', ids: [1059, 93, 1061] },
      { id: 'kitchen', title: 'Kitchen & Dining', sub: 'Coffee presses, serveware & culinary tools', ids: [1046, 1047, 48] },
      { id: 'computers', title: 'Tech & Computing', sub: 'Laptops, tablets & smart studio hardware', ids: [78, 159, 99] },
      { id: 'beauty', title: 'Beauty & Fragrance', sub: 'Signature scents, skincare & essentials', ids: [7, 8, 6] },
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
              '" alt="' +
              escapeHtml(dept.title) +
              '" width="360" height="360" loading="lazy" decoding="async">'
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
          '<span class="dept-card__cta">Explore department <span aria-hidden="true">&rarr;</span></span>' +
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
      '<p class="section-eyebrow">Curated Spaces</p>' +
      '<h2 class="section-title" id="depts-heading">Shop by department</h2>' +
      '</div>' +
      '</div>' +
      '<div class="section-header__right">' +
      '<a href="#catalog-section" class="text-link" data-scroll-target="catalog-section">All 13 departments <span aria-hidden="true">&#8595;</span></a>' +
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
      '<p class="section-eyebrow">Architectural Edit</p>' +
      '<h2 class="section-title" id="spotlight-heading">Studio spotlight</h2>' +
      '</div>' +
      '</div>' +
      '<div class="section-header__right">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: 'home' })) +
      '" class="text-link">View Home &amp; Living <span aria-hidden="true">&rarr;</span></a>' +
      '</div>' +
      '</div>' +
      '<div class="bento-spotlight">' +
      '<div class="bento-spotlight__anchor">' +
      renderProductCard(anchor, { featuredBento: true, badgeLabel: 'Editor’s pick' }) +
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

  function renderHomeVisualDemoBand() {
    const demoIds = [
      { id: 1001, badge: 'Exact scene match' },
      { id: 1000, badge: 'Visual similarity' },
      { id: 1002, badge: 'Visual similarity' },
    ];
    const matches = [];
    for (let i = 0; i < demoIds.length; i += 1) {
      const p = state.productIndex.get(String(demoIds[i].id));
      if (p) {
        matches.push({ product: p, badge: demoIds[i].badge });
      }
    }

    const matchesHtml = matches
      .map(function (entry) {
        const p = entry.product;
        const href = p.slug ? buildRouteUrl({ view: 'product', slug: p.slug }) : '#';
        const imgUrl = safeUrl(p.image, false);
        return (
          '<a class="visual-showcase__match" href="' +
          escapeHtml(href) +
          '">' +
          '<div class="visual-showcase__match-media">' +
          (imgUrl
            ? '<img src="' +
              escapeHtml(imgUrl) +
              '" alt="' +
              escapeHtml(p.title) +
              '" width="220" height="220" loading="lazy" decoding="async">'
            : '') +
          '</div>' +
          '<div class="visual-showcase__match-info">' +
          '<span class="visual-showcase__match-badge">' +
          escapeHtml(entry.badge) +
          '</span>' +
          '<h3 class="visual-showcase__match-title">' +
          escapeHtml(p.title) +
          '</h3>' +
          '<span class="visual-showcase__match-price">' +
          escapeHtml(formatUsd(p.price_cents)) +
          ' <span aria-hidden="true">&#8599;</span></span>' +
          '</div>' +
          '</a>'
        );
      })
      .join('');

    return (
      '<section class="visual-showcase" aria-labelledby="visual-demo-heading">' +
      '<div class="visual-showcase__intro">' +
      '<p class="visual-showcase__eyebrow">SigLIP-2 Visual Retrieval + RRF</p>' +
      '<h2 class="visual-showcase__title" id="visual-demo-heading">See how a room photograph resolves into live catalog objects.</h2>' +
      '<p class="visual-showcase__desc">Sightcart encodes your uploaded photograph into visual vectors, identifies exact or similar silhouettes, and lets you steer results with words like “navy velvet” or “armless”.</p>' +
      '<div class="visual-showcase__steps" aria-label="Visual retrieval pipeline">' +
      '<span class="visual-showcase__step"><strong>01</strong> Upload room shot</span>' +
      '<span class="visual-showcase__step"><strong>02</strong> Vector match</span>' +
      '<span class="visual-showcase__step"><strong>03</strong> Text rerank</span>' +
      '</div>' +
      '<div class="visual-showcase__actions">' +
      '<button type="button" class="btn btn--cobalt" data-action="home-demo-sample">Try live with sample photo &rarr;</button>' +
      '<button type="button" class="btn btn--ghost-light" data-action="home-upload-photo">Upload your own photo</button>' +
      '</div>' +
      '</div>' +
      '<div class="visual-showcase__stage">' +
      '<div class="visual-showcase__query">' +
      '<div class="visual-showcase__query-frame">' +
      '<img src="/assets/sample-query.webp" alt="Sample room photograph crop showing a cognac leather armchair" width="520" height="280" loading="lazy" decoding="async">' +
      '<span class="visual-showcase__reticle" aria-hidden="true"></span>' +
      '<span class="visual-showcase__query-tag">Input query &middot; sample-query.webp</span>' +
      '</div>' +
      '</div>' +
      (matchesHtml ? '<div class="visual-showcase__results">' + matchesHtml + '</div>' : '') +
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
        '<section aria-label="Recommended for you">' +
        '<div class="section-header">' +
        '<div class="section-header__left"><h2 class="section-title">Picked for you</h2></div>' +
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

    const heading = 'Continue exploring';
    const topic = persisted.q || persisted.viewedTitle || hc.label || '';
    const contextBarHtml = hasPersisted ?
      '<div class="context-bar"><div class="context-bar__info">' +
      '<span class="context-topic" title="' + escapeHtml(topic) + '">' +
      escapeHtml((persisted.q ? 'Last search: ' : 'Last viewed: ') + topic) +
      '</span></div><button type="button" class="btn btn--outline btn--sm" data-action="clear-context">Clear</button></div>'
      : '';

    let bodyHtml = '';
    if (hc.loading) {
      bodyHtml = renderSkeletonGrid(4);
    } else if (hc.error) {
      bodyHtml =
        '<div class="alert alert--warn" role="alert">' +
        '<div class="alert__body"><strong>Could not refresh personalized picks.</strong><span>' +
        escapeHtml(hc.error) +
        '</span></div>' +
        '<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-home-context">Retry</button></div>' +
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

    let html = '<div class="filter-strip" role="navigation" aria-label="Filter by collection">';
    html +=
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: currentQ, collection: '' })) +
      '" class="filter-pill' +
      (!activeCollection ? ' is-active' : '') +
      '">All' +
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
        escapeHtml(col.label || humanizeToken(col.id)) +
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
      '<div class="catalog-toolbar" role="region" aria-label="Display and sort controls">' +
      '<p class="catalog-toolbar__summary">' +
      'Showing <strong>' +
      escapeHtml(shownCount) +
      '</strong> of <strong>' +
      escapeHtml(totalCount) +
      '</strong> objects' +
      '</p>' +
      '<div class="catalog-toolbar__controls">' +
      '<label class="toolbar-sort">' +
      '<span class="toolbar-sort__label">Sort</span>' +
      '<select class="toolbar-sort__select" id="catalog-sort-select" aria-label="Sort catalog objects">' +
      '<option value="featured"' + (sortBy === 'featured' ? ' selected' : '') + '>Featured</option>' +
      '<option value="price-asc"' + (sortBy === 'price-asc' ? ' selected' : '') + '>Price: Low to High</option>' +
      '<option value="price-desc"' + (sortBy === 'price-desc' ? ' selected' : '') + '>Price: High to Low</option>' +
      '<option value="stock-desc"' + (sortBy === 'stock-desc' ? ' selected' : '') + '>Most in Stock</option>' +
      '</select>' +
      '</label>' +
      '<div class="view-switcher" role="group" aria-label="Product card size">' +
      '<button type="button" class="view-switcher__btn' +
      (mode === 'large' ? ' is-active' : '') +
      '" data-action="set-grid-mode" data-mode="large" aria-pressed="' +
      (mode === 'large' ? 'true' : 'false') +
      '" title="Large gallery photos (3 per row)">' +
      '<svg viewBox="0 0 18 18" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2.5" width="4.2" height="13" rx="1"/><rect x="6.9" y="2.5" width="4.2" height="13" rx="1"/><rect x="12.3" y="2.5" width="4.2" height="13" rx="1"/></svg>' +
      '<span>Large</span>' +
      '</button>' +
      '<button type="button" class="view-switcher__btn' +
      (mode === 'grid' ? ' is-active' : '') +
      '" data-action="set-grid-mode" data-mode="grid" aria-pressed="' +
      (mode === 'grid' ? 'true' : 'false') +
      '" title="Standard grid (4 per row)">' +
      '<svg viewBox="0 0 18 18" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2" width="6.5" height="6.2" rx="1"/><rect x="10" y="2" width="6.5" height="6.2" rx="1"/><rect x="1.5" y="9.8" width="6.5" height="6.2" rx="1"/><rect x="10" y="9.8" width="6.5" height="6.2" rx="1"/></svg>' +
      '<span>Grid</span>' +
      '</button>' +
      '<button type="button" class="view-switcher__btn' +
      (mode === 'list' ? ' is-active' : '') +
      '" data-action="set-grid-mode" data-mode="list" aria-pressed="' +
      (mode === 'list' ? 'true' : 'false') +
      '" title="Detailed editorial cards (2 per row)">' +
      '<svg viewBox="0 0 18 18" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2.5" width="5.5" height="5.5" rx="1"/><rect x="8.5" y="3.2" width="8" height="1.8" rx="0.8"/><rect x="8.5" y="6" width="5.5" height="1.5" rx="0.7"/><rect x="1.5" y="10" width="5.5" height="5.5" rx="1"/><rect x="8.5" y="10.7" width="8" height="1.8" rx="0.8"/><rect x="8.5" y="13.5" width="5.5" height="1.5" rx="0.7"/></svg>' +
      '<span>Detailed</span>' +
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
        parts.push(renderHomeVisualDemoBand());
      }
    } else if (isSearch) {
      parts.push(
        '<section class="results-header">' +
          '<div>' +
          '<nav class="breadcrumb" aria-label="Breadcrumb">' +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
          '">Catalog</a>' +
          '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
          '<span class="breadcrumb__current">Search results</span>' +
          '</nav>' +
          '<h1 class="editorial-title">Results for &ldquo;' +
          escapeHtml(q) +
          '&rdquo;<span class="accent-dot">.</span></h1>' +
          '<div class="results-header__meta">' +
          (collection
            ? '<span>&middot; Filtered to <strong>' +
              escapeHtml(getCollectionLabel(collection)) +
              '</strong></span>'
            : '') +
          '</div>' +
          '</div>' +
          '<div class="section-header__right">' +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: collection })) +
          '" class="btn btn--outline btn--sm">Clear search</a>' +
          '<a href="?view=visual" class="btn btn--cobalt btn--sm">Try photo search</a>' +
          '</div>' +
          '</section>'
      );
    } else if (collection) {
      parts.push(
        '<section class="results-header">' +
          '<div>' +
          '<nav class="breadcrumb" aria-label="Breadcrumb">' +
          '<a href="' +
          escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
          '">Home</a>' +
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
          '" class="btn btn--outline btn--sm">&larr; All departments</a>' +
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
        : 'Matching objects'
      : collection
        ? 'Department catalog'
        : 'All catalog objects';

    let catalogBody = '';
    if (cat.loading) {
      catalogBody = renderSkeletonGrid(6);
    } else if (cat.error) {
      catalogBody =
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body"><strong>Could not load the catalog.</strong><span>' +
        escapeHtml(cat.error) +
        '</span></div>' +
        '<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-catalog">Try again</button></div>' +
        '</div>';
    } else if (!cat.products.length) {
      catalogBody =
        '<div class="empty-state">' +
        '<h3 class="empty-state__title">No catalog objects found</h3>' +
        '<p class="empty-state__desc">' +
        (q
          ? 'No products matched “' +
            escapeHtml(q) +
            '”' +
            (collection ? ' in ' + escapeHtml(getCollectionLabel(collection)) : '') +
            '. Try a broader word, remove a collection filter, or search with a photo.'
          : 'There are currently no objects in this collection.') +
        '</p>' +
        '<div class="empty-state__actions">' +
        (q || collection
          ? '<a href="' +
            escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
            '" class="btn btn--navy">Reset filters</a>'
          : '') +
        '<a href="?view=visual" class="btn btn--cobalt">Search by photo</a>' +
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
            '<p class="catalog-more__status">Viewing ' +
            escapeHtml(visible.length) +
            ' of ' +
            escapeHtml(sorted.length) +
            ' catalog objects</p>' +
            '<div class="catalog-more__actions">' +
            '<button type="button" class="btn btn--navy" data-action="catalog-load-more">Show ' +
            escapeHtml(Math.min(24, remaining)) +
            ' more objects</button>' +
            (remaining > 24
              ? '<button type="button" class="btn btn--outline" data-action="catalog-show-all">Show all ' +
                escapeHtml(sorted.length) +
                '</button>'
              : '') +
            '</div>' +
            '</div>'
          : '');
    }

    parts.push(
      '<section id="catalog-section" class="home-section" aria-labelledby="catalog-heading">' +
        '<div class="section-header">' +
        '<div class="section-header__left">' +
        '<div>' +
        (isHome ? '<p class="section-eyebrow">Complete Index</p>' : '') +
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

    return '<div class="container view-stack">' + parts.join('') + '</div>';
  }

  function renderVisualSearchView() {
    const v = state.visual;
    const hasFile = Boolean(v.file && v.previewUrl);

    let collectionOptions = '<option value="">All collections</option>';
    for (let i = 0; i < state.collections.length; i += 1) {
      const col = state.collections[i];
      const selected = String(v.collection) === String(col.id) ? ' selected' : '';
      collectionOptions +=
        '<option value="' +
        escapeHtml(col.id) +
        '"' +
        selected +
        '>' +
        escapeHtml(col.label || humanizeToken(col.id)) +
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
        '<h2 class="dropzone__title">Upload a room or product photo</h2>' +
        '<p class="dropzone__hint">Choose a JPEG, PNG, or WebP photograph, drag and drop it here, or paste from your clipboard. You can refine the visual matches with words afterwards.</p>' +
        '<div class="dropzone__actions">' +
        '<button type="button" class="btn btn--cobalt" data-action="visual-pick">Choose photo</button>' +
        '<button type="button" class="btn btn--subtle" data-action="visual-sample">Try sample room photo</button>' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        '" class="btn btn--outline">Back to catalog</a>' +
        '</div>' +
        '</div>'
      : '<div class="visual-ref-card' +
        (v.loading ? ' is-scanning' : '') +
        '" id="visual-dropzone">' +
        '<div class="visual-ref-card__media">' +
        '<img class="visual-ref-card__img" src="' +
        escapeHtml(safeUrl(v.previewUrl, true)) +
        '" alt="Uploaded reference photograph: ' +
        escapeHtml(v.file.name) +
        '">' +
        '</div>' +
        '<div class="visual-ref-card__body">' +
        '<p class="visual-ref-card__overline">Your reference</p>' +
        '<h2 class="visual-ref-card__name">' +
        escapeHtml(v.file.name || 'Uploaded image') +
        '</h2>' +
        '<p class="visual-ref-card__meta" id="visual-ref-meta">' +
        escapeHtml(formatVisualFileMeta(v.file, v.dimensions)) +
        '</p>' +
        '<div class="visual-ref-card__actions">' +
        '<button type="button" class="btn btn--white btn--sm" data-action="visual-pick">Replace photo</button>' +
        '<button type="button" class="btn btn--ghost-light btn--sm" data-action="visual-clear">Remove photo</button>' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        '" class="text-link text-link--light">&larr; Back to catalog</a>' +
        '</div>' +
        '</div>' +
        '</div>';

    const refineFormHtml =
      '<form class="visual-refine" id="visual-refine-form" novalidate>' +
      '<div class="visual-refine__grid">' +
      '<div class="field">' +
      '<label class="field__label" for="visual-q-input">Refine with words (optional)</label>' +
      '<input id="visual-q-input" class="field__input" type="search" name="q" value="' +
      escapeHtml(v.q) +
      '" placeholder="e.g. navy velvet, cognac leather, armless, wood legs" autocomplete="off">' +
      '</div>' +
      '<div class="field">' +
      '<label class="field__label" for="visual-collection-select">Collection</label>' +
      '<select id="visual-collection-select" class="field__select" name="collection">' +
      collectionOptions +
      '</select>' +
      '</div>' +
      '<div class="visual-refine__actions">' +
      '<button type="submit" class="btn btn--cobalt"' +
      (v.loading ? ' disabled' : '') +
      '>' +
      (hasFile ? 'Refine results' : 'Search with photo') +
      '</button>' +
      (hasFile && (v.q || v.collection || v.lastSubmittedQ || v.lastSubmittedCollection)
        ? '<button type="button" class="btn btn--outline" data-action="visual-clear-filters"' +
          (v.loading ? ' disabled' : '') +
          '>Clear</button>'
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
          ? 'Refining photo matches for &ldquo;' + escapeHtml(v.lastSubmittedQ) + '&rdquo;&hellip;'
          : 'Analyzing your photo against the catalog&hellip;') +
        '</p>' +
        '<p class="visual-loading__sub">Sending your image to visual retrieval. You can cancel anytime.</p>' +
        '<div class="loading-bar" aria-hidden="true"></div>' +
        '</div>' +
        '<button type="button" class="btn btn--outline" data-action="visual-abort">Cancel search</button>' +
        '</div>';
    } else if (v.aborted) {
      feedbackHtml =
        '<div class="alert alert--info" role="status">' +
        '<div class="alert__body">' +
        '<strong>Photo search cancelled.</strong>' +
        '<span>Your reference photo is still loaded. Adjust your refinement or retry below.</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        '<button type="button" class="btn btn--cobalt btn--sm" data-action="visual-retry">Retry search</button>' +
        '</div>' +
        '</div>';
    } else if (v.error) {
      feedbackHtml =
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body">' +
        '<strong>Visual search could not complete.</strong>' +
        '<span>' +
        escapeHtml(v.error) +
        '</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        (hasFile
          ? '<button type="button" class="btn btn--outline btn--sm" data-action="visual-retry">Retry</button>'
          : '') +
        '<button type="button" class="btn btn--cobalt btn--sm" data-action="visual-pick">Choose another photo</button>' +
        '</div>' +
        '</div>';
    }

    let resultsHtml = '';
    if (!v.loading && Array.isArray(v.products)) {
      if (v.products.length === 0) {
        const hasFilters = Boolean(v.lastSubmittedQ || v.lastSubmittedCollection);
        resultsHtml =
          '<section class="empty-state">' +
          '<h2 class="empty-state__title">No visual matches found</h2>' +
          '<p class="empty-state__desc">' +
          (hasFilters
            ? 'No catalog objects matched this photo with your current text or collection filter.'
            : 'We could not find close catalog matches for this photo. Try a clearer angle or a different photograph.') +
          '</p>' +
          '<div class="empty-state__actions">' +
          (hasFilters
            ? '<button type="button" class="btn btn--cobalt" data-action="visual-clear-filters">Search photo without filters</button>'
            : '') +
          '<button type="button" class="btn btn--outline" data-action="visual-pick">Try another photo</button>' +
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
            exactProduct = item;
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
            '<h2 class="section-title" id="visual-exact-heading">In the photo</h2>' +
            '<span class="badge badge--cobalt">Same photo match</span>' +
            '</div>' +
            '<div class="section-header__right">' +
            '<span class="object-count">Catalog reference</span>' +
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
              : '<span class="product-card__img-fallback">No image</span>') +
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
            '" class="text-link">View object <span aria-hidden="true">&#8599;</span></a>' +
            '<button type="button" class="btn btn--cobalt btn--sm" data-action="quick-add" data-product-id="' +
            escapeHtml(exactProduct.id) +
            '"' +
            (!exactStock.available || atLimit ? ' disabled' : '') +
            '>' +
            (!exactStock.available
              ? 'Out of stock'
              : atLimit
                ? 'Max in bag (' + inBag + ')'
                : 'Add to bag') +
            '</button>' +
            '</div>' +
            '</div>' +
            '</article>' +
            '</section>';
        }

        if (similarProducts.length > 0) {
          const gridTitle = exactProduct ? 'Similar silhouettes' : 'Visual matches';
          const refineNote = v.lastSubmittedQ
            ? 'Refined by “' + v.lastSubmittedQ + '”'
            : v.lastSubmittedCollection
              ? 'Filtered to ' + getCollectionLabel(v.lastSubmittedCollection)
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
      '<nav class="breadcrumb" aria-label="Breadcrumb">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '">Catalog</a>' +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<span class="breadcrumb__current">Photo search</span>' +
      '</nav>' +
      '<div class="visual-header">' +
      '<h1 class="editorial-title">Shop the photo<span class="accent-dot">.</span></h1>' +
      '<p class="visual-header__sub">Upload a photograph to find matching objects in the live catalog, then steer results with words or a collection.</p>' +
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
        '<div class="pdp-grid" aria-busy="true" aria-label="Loading product details">' +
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
        '<strong>Could not load product.</strong>' +
        '<span>' +
        escapeHtml(pd.error || 'This product was not found in the catalog.') +
        '</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        '<button type="button" class="btn btn--outline btn--sm" data-action="retry-product">Retry</button>' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        '" class="btn btn--navy btn--sm">Back to catalog</a>' +
        '</div>' +
        '</div>' +
        '</div>'
      );
    }

    const p = pd.product;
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
        '<div class="gallery__thumbs" role="group" aria-label="Product angles">' +
        images
          .map(function (url, idx) {
            const active = idx === activeIdx;
            return (
              '<button type="button" class="gallery__thumb' +
              (active ? ' is-active' : '') +
              '" data-action="gallery-select" data-index="' +
              idx +
              '" aria-label="View image ' +
              (idx + 1) +
              ' of ' +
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
          '<h2 class="section-title" id="similar-heading">Similar silhouettes</h2>' +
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
          '<h2 class="section-title" id="complements-heading">Complements &amp; pairings</h2>' +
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
      '<nav class="breadcrumb" aria-label="Breadcrumb">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '">Catalog</a>' +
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
          (images.length > 1 ? ' — angle ' + (activeIdx + 1) + ' of ' + images.length : '') +
          '" data-fallback-label="' +
          escapeHtml(p.title) +
          '">'
        : '<span class="product-card__img-fallback">No product image</span>') +
      (images.length > 1
        ? '<button type="button" class="gallery__nav gallery__nav--prev" data-action="gallery-prev" aria-label="Previous image">&larr;</button>' +
          '<button type="button" class="gallery__nav gallery__nav--next" data-action="gallery-next" aria-label="Next image">&rarr;</button>' +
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
      (p.kind ? '<span class="badge">' + escapeHtml(p.kind) + '</span>' : '') +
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
      '<div class="stepper" role="group" aria-label="Quantity to add">' +
      '<button type="button" class="stepper__btn" data-action="pdp-qty-dec" aria-label="Decrease quantity"' +
      (!stock.available || remainingToAdd === 0 || qty <= 1 ? ' disabled' : '') +
      '>&minus;</button>' +
      '<span class="stepper__value" id="pdp-qty-value">' +
      (stock.available && remainingToAdd > 0 ? qty : 0) +
      '</span>' +
      '<button type="button" class="stepper__btn" data-action="pdp-qty-inc" aria-label="Increase quantity"' +
      (!stock.available || remainingToAdd === 0 || qty >= remainingToAdd ? ' disabled' : '') +
      '>+</button>' +
      '</div>' +
      '<button type="button" class="btn btn--cobalt" data-action="pdp-add-to-bag"' +
      (!stock.available || remainingToAdd === 0 || isPending ? ' disabled' : '') +
      '>' +
      (!stock.available
        ? 'Out of stock'
        : remainingToAdd === 0
          ? 'Max stock in bag (' + inBag + ')'
          : isPending
            ? 'Updating bag…'
            : 'Add to bag — ' + escapeHtml(formatUsd((Number(p.price_cents) || 0) * qty))) +
      '</button>' +
      '</div>' +
      (inBag > 0
        ? '<div class="pdp-in-bag">' +
          '<span><strong>' +
          escapeHtml(pluralize(inBag, 'unit', 'units')) +
          '</strong> currently in your bag.</span>' +
          '<a href="/?view=cart" class="text-link">Review bag &amp; checkout &rarr;</a>' +
          '</div>'
        : '') +
      '<dl class="spec-list">' +
      (p.brand
        ? '<div class="spec-list__row"><dt>Brand</dt><dd>' + escapeHtml(p.brand) + '</dd></div>'
        : '') +
      (collectionLabel
        ? '<div class="spec-list__row"><dt>Collection</dt><dd>' + escapeHtml(collectionLabel) + '</dd></div>'
        : '') +
      (p.kind
        ? '<div class="spec-list__row"><dt>Category</dt><dd>' + escapeHtml(p.kind) + '</dd></div>'
        : '') +
      '<div class="spec-list__row"><dt>Availability</dt><dd>' +
      escapeHtml(stock.label) +
      '</dd></div>' +
      '<div class="spec-list__row"><dt>Catalog ID</dt><dd class="mono">' +
      escapeHtml(p.id) +
      '</dd></div>' +
      '</dl>' +
      '<div class="sandbox-note">' +
      '<strong>Sandbox commerce</strong> &mdash; Stock reservation and checkout are simulated for testing. No payment card is collected.' +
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
        '<div class="initial-loading" role="status"><div class="loading-bar" aria-hidden="true"></div><p class="muted">Loading your bag&hellip;</p></div>';
    } else if (cart.error && !cart.loaded) {
      contentHtml =
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body"><strong>Could not load shopping bag.</strong><span>' +
        escapeHtml(cart.error) +
        '</span></div>' +
        '<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-cart">Retry</button></div>' +
        '</div>';
    } else if (!cart.items.length) {
      contentHtml =
        '<div class="empty-state">' +
        '<h2 class="empty-state__title">Your bag is empty</h2>' +
        '<p class="empty-state__desc">Browse the catalog or upload a photograph to find objects and test the sandbox checkout flow.</p>' +
        '<div class="empty-state__actions">' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        '" class="btn btn--navy">Explore catalog</a>' +
        '<a href="?view=visual" class="btn btn--cobalt">Photo search</a>' +
        '<a href="?view=orders" class="btn btn--outline">View past orders</a>' +
        '</div>' +
        '</div>';
    } else {
      const itemsHtml = cart.items
        .map(function (entry) {
          const p = entry.product || {};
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
                escapeHtml(p.title || 'Bag item') +
                '" data-fallback-label="' +
                escapeHtml(p.title || 'Item') +
                '">'
              : '<span class="product-card__img-fallback">No image</span>') +
            '</a>' +
            '<div class="cart-item__info">' +
            (p.brand ? '<span class="cart-item__brand">' + escapeHtml(p.brand) + '</span>' : '') +
            '<a href="' +
            escapeHtml(href) +
            '" class="cart-item__title">' +
            escapeHtml(p.title || 'Catalog item') +
            '</a>' +
            '<span class="cart-item__unit">' +
            escapeHtml(formatUsd(p.price_cents)) +
            ' each &middot; ' +
            escapeHtml(stock.label) +
            '</span>' +
            '<div class="cart-item__controls">' +
            '<div class="stepper stepper--compact" role="group" aria-label="Quantity for ' +
            escapeHtml(p.title || 'item') +
            '">' +
            '<button type="button" class="stepper__btn" data-action="cart-set-qty" data-product-id="' +
            escapeHtml(p.id) +
            '" data-qty="' +
            Math.max(0, qty - 1) +
            '" aria-label="Decrease quantity of ' +
            escapeHtml(p.title || 'item') +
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
            '" aria-label="Increase quantity of ' +
            escapeHtml(p.title || 'item') +
            '"' +
            (!canIncrement ? ' disabled' : '') +
            '>+</button>' +
            '</div>' +
            '<button type="button" class="btn btn--outline btn--sm" data-action="cart-set-qty" data-product-id="' +
            escapeHtml(p.id) +
            '" data-qty="0"' +
            (pending ? ' disabled' : '') +
            '>Remove</button>' +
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
        '<p class="checkout-box__overline">Sandbox checkout &middot; No payment card</p>' +
        '<h2 class="checkout-box__title" id="checkout-heading">Order summary</h2>' +
        '</div>' +
        '<div class="checkout-box__body">' +
        '<div class="sandbox-callout">' +
        '<strong>Simulated sandbox flow</strong>' +
        'No card number is requested and no real payment occurs. Placing this order verifies stock and total on the server so you can test Pay, Cancel, and Refund.' +
        '</div>' +
        (co.totalChangedNotice
          ? '<div class="alert alert--warn" role="alert">' +
            '<div class="alert__body"><strong>Bag total updated</strong><span>Prices or availability changed on the server. Review the updated total below and confirm again.</span></div>' +
            '</div>'
          : '') +
        (co.error
          ? '<div class="alert alert--error" role="alert">' +
            '<div class="alert__body"><strong>Checkout could not proceed</strong><span>' +
            escapeHtml(co.error) +
            '</span></div>' +
            '</div>'
          : '') +
        '<dl class="summary-rows">' +
        '<div class="summary-row"><dt>Items</dt><dd class="mono">' +
        escapeHtml(pluralize(totalCount, 'unit', 'units')) +
        '</dd></div>' +
        '<div class="summary-row"><dt>Subtotal</dt><dd class="mono">' +
        escapeHtml(formatUsd(cart.subtotal_cents)) +
        '</dd></div>' +
        '<div class="summary-row"><dt>Payment method</dt><dd>Sandbox (no card)</dd></div>' +
        '<div class="summary-row summary-row--total"><dt>Expected total</dt><dd>' +
        escapeHtml(formatUsd(cart.subtotal_cents)) +
        '</dd></div>' +
        '</dl>' +
        '<button type="button" class="btn btn--cobalt btn--block" data-action="place-order"' +
        (co.submitting || cart.pendingIds.size > 0 ? ' disabled' : '') +
        '>' +
        (co.submitting
          ? 'Placing sandbox order…'
          : 'Place sandbox order — ' + escapeHtml(formatUsd(cart.subtotal_cents))) +
        '</button>' +
        '<p class="request-id-note mono">Request ID: ' +
        escapeHtml(co.requestId) +
        '</p>' +
        '</div>' +
        '</aside>' +
        '</div>';
    }

    return (
      '<div class="container view-stack">' +
      '<section>' +
      '<nav class="breadcrumb" aria-label="Breadcrumb">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '">Catalog</a>' +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<span class="breadcrumb__current">Shopping bag</span>' +
      '</nav>' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      '<h1 class="editorial-title">Your bag<span class="accent-dot">.</span></h1>' +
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
        '<div class="initial-loading" role="status"><div class="loading-bar" aria-hidden="true"></div><p class="muted">Loading sandbox orders&hellip;</p></div>';
    } else if (o.error) {
      bodyHtml =
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body"><strong>Could not load orders.</strong><span>' +
        escapeHtml(o.error) +
        '</span></div>' +
        '<div class="alert__actions"><button type="button" class="btn btn--outline btn--sm" data-action="retry-orders">Retry</button></div>' +
        '</div>';
    } else if (!o.list.length) {
      bodyHtml =
        '<div class="empty-state">' +
        '<h2 class="empty-state__title">No sandbox orders yet</h2>' +
        '<p class="empty-state__desc">Add objects to your bag and place a simulated sandbox order to inspect status transitions, payment, cancellation, and refund.</p>' +
        '<div class="empty-state__actions">' +
        '<a href="' +
        escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
        '" class="btn btn--navy">Explore catalog</a>' +
        '<a href="?view=cart" class="btn btn--outline">Open bag</a>' +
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
              '<div class="order-row__id">Order ' +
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
              '<span class="text-link">Details <span aria-hidden="true">&#8599;</span></span>' +
              '</a>'
            );
          })
          .join('') +
        '</div>';
    }

    return (
      '<div class="container view-stack">' +
      '<section>' +
      '<nav class="breadcrumb" aria-label="Breadcrumb">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '">Catalog</a>' +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<span class="breadcrumb__current">Orders</span>' +
      '</nav>' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      '<h1 class="editorial-title">Sandbox orders<span class="accent-dot">.</span></h1>' +
      '</div>' +
      '<div class="section-header__right">' +
      '<button type="button" class="btn btn--outline btn--sm" data-action="retry-orders">Refresh list</button>' +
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
        '<div class="initial-loading" role="status"><div class="loading-bar" aria-hidden="true"></div><p class="muted">Loading sandbox order&hellip;</p></div>' +
        '</div>'
      );
    }

    if (od.error || !od.order) {
      return (
        '<div class="container view-stack">' +
        '<div class="alert alert--error" role="alert">' +
        '<div class="alert__body">' +
        '<strong>Could not load order.</strong>' +
        '<span>' +
        escapeHtml(od.error || 'Order not found.') +
        '</span>' +
        '</div>' +
        '<div class="alert__actions">' +
        '<button type="button" class="btn btn--outline btn--sm" data-action="retry-order">Retry</button>' +
        '<a href="?view=orders" class="btn btn--navy btn--sm">All orders</a>' +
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
    let step2Label = 'Sandbox payment';
    let step2Note = 'Ready for simulated payment';
    let step3Label = 'Fulfillment & Post-payment';
    let step3Note = 'Pre-shipment refund or delivery progression';

    if (st.key === 'pending') {
      step1Class = 'is-done';
      step2Class = 'is-current';
      step2Note = 'Awaiting sandbox payment or cancellation';
    } else if (st.key === 'paid') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = 'Sandbox payment confirmed';
      step3Class = 'is-current';
      step3Note = 'Ready for shipment or pre-shipment refund';
    } else if (st.key === 'shipped') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = 'Sandbox payment confirmed';
      step3Class = 'is-current';
      step3Label = 'In transit (Shipped)';
      step3Note = 'Awaiting delivery confirmation';
    } else if (st.key === 'delivered') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = 'Sandbox payment confirmed';
      step3Class = 'is-done';
      step3Label = 'Delivered';
      step3Note = order.delivered_at_iso
        ? 'Delivered ' + formatTimestamp(order.delivered_at_iso)
        : 'Eligible for policy-checked return or Smart Exchange';
    } else if (st.key === 'cancelled' || st.key === 'expired') {
      step1Class = 'is-done';
      step2Class = 'is-cancelled';
      step2Label = st.key === 'expired' ? 'Expired' : 'Cancelled';
      step2Note = st.key === 'expired' ? '15-minute reservation expired' : 'Order cancelled before payment';
      step3Label = 'Closed';
      step3Note = 'Stock restored to catalog';
    } else if (st.key === 'refunded') {
      step1Class = 'is-done';
      step2Class = 'is-done';
      step2Note = 'Sandbox payment recorded';
      step3Class = 'is-done';
      step3Label = 'Refunded';
      step3Note = 'Sandbox refund completed';
    }

    let actionGuidance = '';
    if (st.key === 'pending') {
      actionGuidance = 'Simulate payment completion or cancel this sandbox order below.';
    } else if (st.key === 'paid') {
      actionGuidance = 'Sandbox payment is complete. Issue a pre-shipment refund or simulate shipment.';
    } else if (st.key === 'shipped') {
      actionGuidance = 'Order is shipped. Direct pre-shipment refund is locked; simulate delivery to test returns.';
    } else if (st.key === 'delivered') {
      actionGuidance = 'Order delivered. Ask Copilot about your locked policy version or start a guided return.';
    } else if (st.key === 'cancelled' || st.key === 'expired') {
      actionGuidance = 'This sandbox order is closed. No further payment transitions apply.';
    } else if (st.key === 'refunded') {
      actionGuidance = 'This sandbox order has been refunded.';
    } else {
      actionGuidance = 'Available sandbox lifecycle actions are shown below.';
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
                : '<span class="product-card__img-fallback">Item</span>') +
              '</div>' +
              '<div class="cart-item__info">' +
              (it.brand ? '<span class="cart-item__brand">' + escapeHtml(it.brand) + '</span>' : '') +
              titleEl +
              '<span class="cart-item__unit">Qty ' +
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
      : '<p class="muted">No line items were returned for this order.</p>';

    return (
      '<div class="container view-stack">' +
      '<section class="view-stack">' +
      '<div>' +
      '<nav class="breadcrumb" aria-label="Breadcrumb">' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '">Catalog</a>' +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<a href="?view=orders">Orders</a>' +
      '<span class="breadcrumb__sep" aria-hidden="true">/</span>' +
      '<span class="breadcrumb__current mono">' +
      escapeHtml(order.id) +
      '</span>' +
      '</nav>' +
      '<div class="order-banner">' +
      '<div>' +
      '<p class="order-banner__overline">Sandbox order &middot; No real payment</p>' +
      '<h1 class="order-banner__id">Order ' +
      escapeHtml(order.id) +
      '</h1>' +
      '<p class="order-banner__sub">' +
      (createdAt ? 'Placed ' + escapeHtml(createdAt) + ' &middot; ' : '') +
      escapeHtml(pluralize(items.length, 'line item', 'line items')) +
      '</p>' +
      '</div>' +
      '<div class="order-banner__right">' +
      (order.policy_version
        ? '<span class="badge badge--cobalt">Policy ' +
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
      '<ol class="order-timeline" aria-label="Order progress">' +
      '<li class="timeline-step ' +
      step1Class +
      '"><div class="timeline-step__label">1. Order created</div><div class="timeline-step__note">Sandbox stock reserved and total locked</div></li>' +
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
          '<div class="alert__body"><strong>Order update failed.</strong><span>' +
          escapeHtml(od.actionError) +
          '</span></div>' +
          '</div>'
        : '') +
      '<div class="order-actions-card">' +
      '<div>' +
      '<strong>Sandbox order controls</strong>' +
      '<p class="order-actions-card__guidance">' +
      escapeHtml(actionGuidance) +
      '</p>' +
      '</div>' +
      '<div class="order-actions-card__btns">' +
      (st.canPay
        ? '<button type="button" class="btn btn--cobalt" data-action="order-pay"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'pay' ? 'Processing payment…' : 'Complete sandbox payment') +
          '</button>'
        : '') +
      (st.canCancel
        ? '<button type="button" class="btn btn--danger-outline" data-action="order-cancel"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'cancel' ? 'Cancelling…' : 'Cancel order') +
          '</button>'
        : '') +
      (st.canRefund
        ? '<button type="button" class="btn btn--outline" data-action="order-refund"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'refund' ? 'Refunding…' : 'Issue sandbox refund') +
          '</button>'
        : '') +
      (session.demo_mode && st.canShip
        ? '<button type="button" class="btn btn--outline" data-action="order-ship"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'ship' ? 'Shipping…' : 'Simulate shipment') +
          '</button>'
        : '') +
      (session.demo_mode && st.canDeliver
        ? '<button type="button" class="btn btn--cobalt" data-action="order-deliver"' +
          (busy ? ' disabled' : '') +
          '>' +
          (od.actionPending === 'deliver' ? 'Delivering…' : 'Simulate delivery') +
          '</button>'
        : '') +
      (st.canReturn
        ? '<button type="button" class="btn btn--navy" data-action="order-start-return">Start return / exchange</button>'
        : '') +
      '<button type="button" class="btn btn--subtle" data-action="order-ask-copilot">Ask Copilot about this order</button>' +
      '<button type="button" class="btn btn--subtle" data-action="retry-order"' +
      (busy ? ' disabled' : '') +
      '>Refresh status</button>' +
      '</div>' +
      '</div>' +
      '<section aria-labelledby="receipt-heading">' +
      '<div class="section-header">' +
      '<div class="section-header__left">' +
      '<h2 class="section-title" id="receipt-heading">Order receipt</h2>' +
      '</div>' +
      '<div class="section-header__right">' +
      '<span class="object-count">Total ' +
      escapeHtml(formatUsd(order.total_cents)) +
      '</span>' +
      '</div>' +
      '</div>' +
      receiptItemsHtml +
      '</section>' +
      '<div class="order-footer-nav">' +
      '<a href="?view=orders" class="btn btn--outline">&larr; All orders</a>' +
      '<a href="' +
      escapeHtml(buildRouteUrl({ view: 'catalog', q: '', collection: '' })) +
      '" class="btn btn--navy">Continue shopping</a>' +
      '</div>' +
      '</section>' +
      '</div>'
    );
  }

  function updateProductGalleryDom() {
    const p = state.productDetail.product;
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
      imgEl.dataset.fallbackLabel = p.title || 'Product';
      imgEl.src = activeImgUrl;
      imgEl.alt =
        (p.title || 'Product') +
        (images.length > 1 ? ' — angle ' + (activeIdx + 1) + ' of ' + images.length : '');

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
    const p = state.productDetail.product;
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
      addBtn.textContent = 'Add to bag — ' + formatUsd((Number(p.price_cents) || 0) * qty);
    }
  }

  function renderOpsPlaceholderView() {
    const session = getSessionState();
    const isOps = Boolean(session.authenticated && session.role === 'ops_reviewer');
    if (!isOps) {
      return (
        '<div class="container view-stack">' +
        '<section class="ops-shell-card">' +
        '<p class="order-banner__overline">Merchant Operations</p>' +
        '<h1 class="editorial-title">Operations reviewer access required<span class="accent-dot">.</span></h1>' +
        '<p class="muted">Sign in as an operations reviewer (such as <code class="mono">ops@sightcart.demo</code> in demo mode) to access the HITL returns queue, evidence comparison, and quarantine ledger.</p>' +
        '<div class="empty-state__actions">' +
        '<button type="button" class="btn btn--cobalt" data-action="open-auth-modal">Sign in / Switch persona</button>' +
        '<a href="/" class="btn btn--outline">Back to catalog</a>' +
        '</div>' +
        '</section>' +
        '</div>'
      );
    }
    return (
      '<div class="container view-stack">' +
      '<section class="ops-shell-card">' +
      '<p class="order-banner__overline">Merchant Operations · ' +
      escapeHtml(session.user?.email || 'ops_reviewer') +
      '</p>' +
      '<h1 class="editorial-title">Operations Console<span class="accent-dot">.</span></h1>' +
      '<p class="muted">Authenticated as <strong class="mono">ops_reviewer</strong>. The live HITL return queue, SigLIP 2 evidence comparator, and quarantine settlement tables mount here in Plan 3.</p>' +
      '<div class="empty-state__actions">' +
      '<a href="/?view=profile" class="btn btn--outline">Open Profile Hub</a>' +
      '<a href="/" class="btn btn--navy">Return to Storefront</a>' +
      '</div>' +
      '</section>' +
      '</div>'
    );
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
      dom.appRoot.innerHTML = renderOpsPlaceholderView();
      return;
    }

    if (v === 'catalog') {
      html = renderCatalogView();
    } else if (v === 'visual') {
      html = renderVisualSearchView();
    } else if (v === 'product') {
      html = renderProductDetailView();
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
    const product = findProductById(state.ui.quickViewId);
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
      '<button type="button" class="quick-dialog__close" data-action="quick-view-close" aria-label="Close quick view">&times;</button>' +
      '<div class="quick-dialog__grid">' +
      '<div class="quick-dialog__media">' +
      (imgUrl
        ? '<img class="quick-dialog__img" src="' +
          escapeHtml(imgUrl) +
          '" alt="' +
          escapeHtml(product.title || 'Catalog product') +
          '" width="560" height="560" decoding="async">'
        : '<span class="product-card__img-fallback">No image</span>') +
      '</div>' +
      '<div class="quick-dialog__panel">' +
      '<div class="pdp-overline">' +
      (product.brand ? '<span class="pdp-brand">' + escapeHtml(product.brand) + '</span>' : '') +
      (colLabel ? '<span class="badge">' + escapeHtml(colLabel) + '</span>' : '') +
      (product.kind ? '<span class="badge">' + escapeHtml(product.kind) + '</span>' : '') +
      '</div>' +
      '<h2 class="quick-dialog__title" id="quick-view-title">' +
      escapeHtml(product.title || 'Catalog object') +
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
      '<div class="stepper" role="group" aria-label="Quantity to add">' +
      '<button type="button" class="stepper__btn" data-action="qv-qty-dec" aria-label="Decrease quantity"' +
      (!stock.available || remaining === 0 || qty <= 1 ? ' disabled' : '') +
      '>&minus;</button>' +
      '<span class="stepper__value">' +
      (stock.available && remaining > 0 ? qty : 0) +
      '</span>' +
      '<button type="button" class="stepper__btn" data-action="qv-qty-inc" aria-label="Increase quantity"' +
      (!stock.available || remaining === 0 || qty >= remaining ? ' disabled' : '') +
      '>+</button>' +
      '</div>' +
      '<button type="button" class="btn btn--cobalt" data-action="qv-add-to-bag"' +
      (!stock.available || remaining === 0 || isPending ? ' disabled' : '') +
      '>' +
      (!stock.available
        ? 'Out of stock'
        : remaining === 0
          ? 'Max stock in bag (' + inBag + ')'
          : isPending
            ? 'Updating…'
            : 'Add to bag — ' + escapeHtml(formatUsd((Number(product.price_cents) || 0) * qty))) +
      '</button>' +
      '</div>' +
      (inBag > 0
        ? '<div class="pdp-in-bag">' +
          '<span><strong>' +
          escapeHtml(pluralize(inBag, 'unit', 'units')) +
          '</strong> in your bag.</span>' +
          '<a href="/?view=cart" class="text-link">Open bag &rarr;</a>' +
          '</div>'
        : '') +
      '<div class="quick-dialog__footer">' +
      '<a href="' +
      escapeHtml(pdpHref) +
      '" class="btn btn--outline btn--sm">Full product details &amp; similar items &rarr;</a>' +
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

    let colOptions = '<option value="">All collections</option>';
    for (let i = 0; i < state.collections.length; i += 1) {
      const col = state.collections[i];
      const selected = String(initCol) === String(col.id) ? ' selected' : '';
      colOptions +=
        '<option value="' +
        escapeHtml(col.id) +
        '"' +
        selected +
        '>' +
        escapeHtml(col.label || humanizeToken(col.id)) +
        (col.count != null ? ' (' + escapeHtml(col.count) + ')' : '') +
        '</option>';
    }

    dom.photoDialogBody.innerHTML =
      '<button type="button" class="quick-dialog__close" data-action="photo-modal-close" aria-label="Close photo search">&times;</button>' +
      '<div class="photo-dialog__header">' +
      '<h2 class="photo-dialog__title" id="photo-dialog-title">Search by photo<span class="accent-dot">.</span></h2>' +
      '<p class="photo-dialog__sub">Upload, drag &amp; drop, or paste any room or product photo to jump straight to live visual matches.</p>' +
      '</div>' +
      '<input id="photo-modal-file-input" type="file" accept="image/*" hidden>' +
      '<div class="dropzone photo-dialog__dropzone" id="photo-modal-dropzone">' +
      '<div class="dropzone__icon" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M3 8a2 2 0 0 1 2-2h2.2l1.4-2h6.8l1.4 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/>' +
      '<circle cx="12" cy="13" r="3.5"/>' +
      '</svg>' +
      '</div>' +
      '<h3 class="dropzone__title">Drop a photo here or browse</h3>' +
      '<p class="dropzone__hint">JPEG, PNG, or WebP &middot; Paste from clipboard with Ctrl+V</p>' +
      '<div class="dropzone__actions">' +
      '<button type="button" class="btn btn--cobalt" data-action="photo-modal-pick">Choose photo</button>' +
      '<button type="button" class="btn btn--subtle" data-action="photo-modal-sample">Try sample room photo</button>' +
      '</div>' +
      '</div>' +
      '<div class="photo-dialog__refine">' +
      '<div class="field">' +
      '<label class="field__label" for="photo-modal-q">Refine with words (optional)</label>' +
      '<input id="photo-modal-q" class="field__input" type="search" value="' +
      escapeHtml(initQ) +
      '" placeholder="e.g. navy velvet, cognac leather, brass lamp…" autocomplete="off">' +
      '</div>' +
      '<div class="field">' +
      '<label class="field__label" for="photo-modal-collection">Collection</label>' +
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
    state.visual.q = filters.q;
    state.visual.collection = filters.collection;
    closePhotoSearchModal();
    navigate({ view: 'visual', q: filters.q, collection: filters.collection });
    setVisualFile(file);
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
        navigate({ view: 'visual', q: '', collection: '' });
        setVisualFile(picked);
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
            setVisualFile(fileInput.files[0]);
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
            setVisualFile(files[0]);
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
        throw new Error('Could not load sample photograph.');
      }
      const blob = await res.blob();
      const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/webp';
      const sampleFile = new File([blob], 'sample-query.webp', {
        type: mime,
      });
      setVisualFile(sampleFile);
    } catch (err) {
      showToast((err && err.message) || 'Could not load sample photo.', { tone: 'error' });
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
        showToast('Browsing context cleared.', { tone: 'info' });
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
              ? 'Removed ' + (product ? product.title : 'item') + ' from bag.'
              : 'Updated bag quantity to ' + nextQty + '.',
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
              'Copilot bound to order ' + ord.id + ' (' + (ord.policy_version || 'v2.0') + '). Activates in Plan 2.',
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
              'Return workflow queued for order ' + ord.id + '. Activates in Plan 3.',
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
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
    }

    // Intercept same-origin SPA navigation links
    const anchor = ev.target.closest('a[href]');
    if (!anchor) return;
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

    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      state.productDetail.activeImageIndex =
        (state.productDetail.activeImageIndex + 1) % imgs.length;
      updateProductGalleryDom();
    } else if (ev.key === 'ArrowLeft') {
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
            setVisualFile(file);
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

      const fallbackLabel = img.dataset.fallbackLabel || 'Image unavailable';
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
              title: state.productDetail.product.title,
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
        showToast('Product & Policy Copilot drawer activates in Plan 2.', { tone: 'info' });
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

  // Bootstrap initial app state
  function init() {
    initAuthDialog({ showToast: showToast });
    initCopilotDrawer();
    bootstrapSession()
      .then(function () {
        if (state.route.view === 'order' || state.route.view === 'profile' || state.route.view === 'ops') {
          render();
        }
      })
      .catch(function () {
        return null;
      });
    const initialRoute = parseRouteFromUrl(window.location.href);
    const keepUrl = /^\/store\/p\//i.test(window.location.pathname)
      ? window.location.pathname
      : buildRouteUrl(initialRoute);
    window.history.replaceState({ route: initialRoute }, '', keepUrl);
    loadCart();
    enterRoute(initialRoute, { scrollTop: false, focusMain: false });
  }

  init();
