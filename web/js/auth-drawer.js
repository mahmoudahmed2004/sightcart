/**
 * Native <dialog closedby="any"> Sign-in, Sign-up, and Sandbox Demo Persona Switcher.
 * Built with Modern Web Guidance autofill attributes and safe DOM nodes (textContent only).
 */

import { bi, language, statusLabel } from '/assets/js/i18n.js';
import { closeModalDialog, openModalDialog } from '/assets/js/dialog.js';
import {
  getSessionState,
  signIn,
  signOut,
  signUp,
  subscribeSession,
  switchDemoPersona,
} from '/assets/js/session.js';

let currentMode = 'signin';
let pendingAction = false;
let errorMessage = '';
let statusMessage = '';
let unsubscribe = null;
let onNotifyToast = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function getDialogElements() {
  return {
    dialog: document.getElementById('auth-dialog'),
    body: document.getElementById('auth-dialog-body'),
  };
}

function announceMergeSummary(summary, toastFn) {
  if (!summary || typeof toastFn !== 'function') return;
  const parts = [];
  if (summary.merged_orders > 0) {
    parts.push(
      bi(`Claimed ${summary.merged_orders} guest ${summary.merged_orders === 1 ? 'order' : 'orders'}`, `طلبات الضيف المضافة إلى حسابك: ${summary.merged_orders}`)
    );
  }
  if (summary.merged_items > 0) {
    parts.push(
      bi(`Merged ${summary.merged_items} bag ${summary.merged_items === 1 ? 'line' : 'lines'}`, `عناصر الحقيبة التي تم دمجها: ${summary.merged_items}`)
    );
  }
  if (Array.isArray(summary.adjustments) && summary.adjustments.length > 0) {
    parts.push(
      bi(`${summary.adjustments.length} item ${summary.adjustments.length === 1 ? 'quantity was' : 'quantities were'} adjusted to live stock`, `العناصر التي عُدّلت كمياتها وفق المخزون المتاح: ${summary.adjustments.length}`)
    );
  }
  if (parts.length > 0) {
    toastFn(`${parts.join('. ')}.`, { tone: 'success' });
  }
}

function buildPasswordField({ id, name, labelText, autocomplete, minLength, enterKeyHint }) {
  const wrap = el('div', 'field');
  const label = el('label', 'field__label', labelText);
  label.htmlFor = id;
  wrap.appendChild(label);

  const inputRow = el('div', 'password-field');
  const input = document.createElement('input');
  input.id = id;
  input.name = name;
  input.dir = 'ltr';
  input.type = 'password';
  input.className = 'field__input password-field__input';
  input.autocomplete = autocomplete;
  input.required = true;
  if (minLength) input.minLength = minLength;
  if (enterKeyHint) input.enterKeyHint = enterKeyHint;

  const toggle = el('button', 'password-toggle', bi('Show', 'إظهار'));
  toggle.type = 'button';
  toggle.setAttribute('aria-pressed', 'false');
  toggle.setAttribute('aria-label', bi('Show password', 'إظهار كلمة المرور'));
  toggle.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    toggle.setAttribute('aria-pressed', showing ? 'false' : 'true');
    toggle.setAttribute('aria-label', showing ? bi('Show password', 'إظهار كلمة المرور') : bi('Hide password', 'إخفاء كلمة المرور'));
    toggle.textContent = showing ? bi('Show', 'إظهار') : bi('Hide', 'إخفاء');
    input.focus();
  });

  inputRow.append(input, toggle);
  wrap.appendChild(inputRow);
  return { wrap, input };
}

function buildDemoSection(session) {
  if (!session.demo_mode || !Array.isArray(session.demo_personas) || session.demo_personas.length === 0) {
    return null;
  }

  const section = el('section', 'auth-demo-section');
  section.setAttribute('aria-labelledby', 'auth-demo-heading');

  const heading = el('h2', 'auth-demo-section__title', bi('Sandbox demo personas', 'حسابات تجريبية'));
  heading.id = 'auth-demo-heading';
  const sub = el(
    'p',
    'auth-demo-section__sub',
    bi('Instant one-click switch with seeded orders, addresses, and roles. Switching replaces your active session without merging guest items.', 'بدّل بنقرة واحدة بين حسابات تجريبية تتضمن طلبات وعناوين وصلاحيات جاهزة. يؤدي التبديل إلى استبدال جلستك الحالية من دون دمج عناصر الضيف.')
  );
  section.append(heading, sub);

  const grid = el('div', 'persona-grid');
  for (const persona of session.demo_personas) {
    const isCurrent = Boolean(
      session.authenticated && session.user && session.user.email === persona.email
    );
    const btn = el(
      'button',
      `persona-card${isCurrent ? ' is-current' : ''}`
    );
    btn.type = 'button';
    btn.disabled = pendingAction || isCurrent;

    const top = el('div', 'persona-card__top');
    const nameEl = el('span', 'persona-card__name', persona.name);
    const roleBadge = el(
      'span',
      `badge ${persona.role === 'ops_reviewer' ? 'badge--navy' : 'badge--cobalt'}`,
      persona.role === 'ops_reviewer' ? statusLabel('ops_reviewer') : statusLabel('customer')
    );
    top.append(nameEl, roleBadge);

    const emailEl = el('span', 'persona-card__email mono', persona.email);
    const hint = el(
      'span',
      'persona-card__hint',
      isCurrent
        ? bi('Active persona', 'الحساب النشط')
        : persona.email.startsWith('ava@')
          ? bi('v1.0 & v2.0 delivered orders · $15 credit', 'طلبات مستلَمة وفق السياستين v1.0 وv2.0 · رصيد ١٥ دولارًا')
          : persona.email.startsWith('liam@')
            ? bi('3 prior returns (90d HITL trigger)', '٣ مرتجعات خلال ٩٠ يومًا تستلزم مراجعة بشرية')
            : bi('Merchant /ops queue & quarantine controls', 'قائمة مراجعات التاجر وإدارة المخزون المعزول')
    );

    btn.append(top, emailEl, hint);
    btn.addEventListener('click', async () => {
      if (pendingAction) return;
      pendingAction = true;
      errorMessage = '';
      renderAuthDialog();
      try {
        const next = await switchDemoPersona(persona.email);
        pendingAction = false;
        closeAuthDialog();
        if (typeof onNotifyToast === 'function') {
          onNotifyToast(bi(`Switched to ${next.user?.name || persona.email}.`, `تم التبديل إلى حساب ${next.user?.name || persona.email}.`), { tone: 'success' });
        }
      } catch (err) {
        pendingAction = false;
        errorMessage = (err && err.message) || bi('Could not switch demo persona.', 'تعذّر التبديل إلى الحساب التجريبي.');
        renderAuthDialog();
      }
    });

    grid.appendChild(btn);
  }

  section.appendChild(grid);
  return section;
}

function renderSignInForm(container) {
  const form = el('form', 'auth-form');
  form.id = 'auth-signin-form';

  const emailField = el('div', 'field');
  const emailLabel = el('label', 'field__label', bi('Email', 'البريد الإلكتروني'));
  emailLabel.htmlFor = 'auth-signin-email';
  const emailInput = document.createElement('input');
  emailInput.id = 'auth-signin-email';
  emailInput.name = 'email';
  emailInput.type = 'email';
  emailInput.dir = 'ltr';
  emailInput.className = 'field__input';
  emailInput.autocomplete = 'username';
  emailInput.spellcheck = false;
  emailInput.enterKeyHint = 'next';
  emailInput.required = true;
  emailInput.autofocus = true;
  emailField.append(emailLabel, emailInput);

  const pw = buildPasswordField({
    id: 'auth-signin-password',
    name: 'password',
    labelText: bi('Password', 'كلمة المرور'),
    autocomplete: 'current-password',
    enterKeyHint: 'done',
  });

  const submitBtn = el('button', 'btn btn--cobalt btn--block', pendingAction ? bi('Signing in…', 'جارٍ تسجيل الدخول…') : bi('Sign in', 'تسجيل الدخول'));
  submitBtn.type = 'submit';
  submitBtn.disabled = pendingAction;

  form.append(emailField, pw.wrap, submitBtn);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (pendingAction) return;
    pendingAction = true;
    errorMessage = '';
    statusMessage = '';
    const email = emailInput.value.trim();
    const password = pw.input.value;
    renderAuthDialog();

    try {
      const next = await signIn(email, password);
      pendingAction = false;
      closeAuthDialog();
      if (typeof onNotifyToast === 'function') {
        onNotifyToast(bi(`Signed in as ${next.user?.name || email}.`, `تم تسجيل الدخول باسم ${next.user?.name || email}.`), { tone: 'success' });
      }
      announceMergeSummary(next.lastMergeSummary, onNotifyToast);
    } catch (err) {
      pendingAction = false;
      errorMessage = (err && err.message) || bi('Sign in failed. Check your email and password.', 'تعذّر تسجيل الدخول. تحقّق من بريدك الإلكتروني وكلمة المرور.');
      renderAuthDialog();
    }
  });

  container.appendChild(form);
}

function renderSignUpForm(container) {
  const form = el('form', 'auth-form');
  form.id = 'auth-signup-form';

  const nameField = el('div', 'field');
  const nameLabel = el('label', 'field__label', bi('Full name', 'الاسم الكامل'));
  nameLabel.htmlFor = 'auth-signup-name';
  const nameInput = document.createElement('input');
  nameInput.id = 'auth-signup-name';
  nameInput.name = 'name';
  nameInput.type = 'text';
  nameInput.dir = 'auto';
  nameInput.className = 'field__input';
  nameInput.autocomplete = 'name';
  nameInput.enterKeyHint = 'next';
  nameInput.required = true;
  nameInput.autofocus = true;
  nameField.append(nameLabel, nameInput);

  const emailField = el('div', 'field');
  const emailLabel = el('label', 'field__label', bi('Email', 'البريد الإلكتروني'));
  emailLabel.htmlFor = 'auth-signup-email';
  const emailInput = document.createElement('input');
  emailInput.id = 'auth-signup-email';
  emailInput.name = 'email';
  emailInput.type = 'email';
  emailInput.dir = 'ltr';
  emailInput.className = 'field__input';
  emailInput.autocomplete = 'email';
  emailInput.spellcheck = false;
  emailInput.enterKeyHint = 'next';
  emailInput.required = true;
  emailField.append(emailLabel, emailInput);

  const pw = buildPasswordField({
    id: 'auth-signup-password',
    name: 'new-password',
    labelText: bi('Password (minimum 8 characters)', 'كلمة المرور (٨ أحرف على الأقل)'),
    autocomplete: 'new-password',
    minLength: 8,
    enterKeyHint: 'done',
  });

  const submitBtn = el(
    'button',
    'btn btn--cobalt btn--block',
    pendingAction ? bi('Creating account…', 'جارٍ إنشاء الحساب…') : bi('Create account', 'إنشاء حساب')
  );
  submitBtn.type = 'submit';
  submitBtn.disabled = pendingAction;

  form.append(nameField, emailField, pw.wrap, submitBtn);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (pendingAction) return;
    pendingAction = true;
    errorMessage = '';
    statusMessage = '';
    const name = nameInput.value.trim();
    const email = emailInput.value.trim();
    const password = pw.input.value;
    renderAuthDialog();

    try {
      const next = await signUp(email, name, password);
      pendingAction = false;
      closeAuthDialog();
      if (typeof onNotifyToast === 'function') {
        onNotifyToast(bi(`Account created for ${next.user?.name || email}.`, `تم إنشاء حساب باسم ${next.user?.name || email}.`), { tone: 'success' });
      }
      announceMergeSummary(next.lastMergeSummary, onNotifyToast);
    } catch (err) {
      pendingAction = false;
      errorMessage = (err && err.message) || bi('Could not create account.', 'تعذّر إنشاء الحساب.');
      renderAuthDialog();
    }
  });

  container.appendChild(form);
}

function renderSignedInSummary(container, session) {
  const card = el('div', 'auth-account-card');
  const titleRow = el('div', 'auth-account-card__top');
  const nameEl = el('strong', 'auth-account-card__name', session.user?.name || bi('Signed in shopper', 'متسوّق مسجّل الدخول'));
  const roleBadge = el(
    'span',
    `badge ${session.role === 'ops_reviewer' ? 'badge--navy' : 'badge--cobalt'}`,
    session.role === 'ops_reviewer' ? statusLabel('ops_reviewer') : statusLabel('customer')
  );
  titleRow.append(nameEl, roleBadge);

  const emailEl = el('p', 'auth-account-card__email mono', session.user?.email || '');
  const actions = el('div', 'auth-account-card__actions');

  const profileLink = el('a', 'btn btn--cobalt btn--sm', bi('Open Profile Hub', 'فتح الملف الشخصي'));
  profileLink.href = '/?view=profile';
  profileLink.addEventListener('click', () => {
    closeAuthDialog();
  });

  actions.appendChild(profileLink);

  if (session.role === 'ops_reviewer') {
    const opsLink = el('a', 'btn btn--navy btn--sm', bi('Open /ops Console', 'فتح لوحة العمليات'));
    opsLink.href = '/?view=ops';
    opsLink.addEventListener('click', () => {
      closeAuthDialog();
    });
    actions.appendChild(opsLink);
  }

  const signOutBtn = el('button', 'btn btn--outline btn--sm', pendingAction ? bi('Signing out…', 'جارٍ تسجيل الخروج…') : bi('Sign out', 'تسجيل الخروج'));
  signOutBtn.type = 'button';
  signOutBtn.disabled = pendingAction;
  signOutBtn.addEventListener('click', async () => {
    if (pendingAction) return;
    pendingAction = true;
    errorMessage = '';
    renderAuthDialog();
    try {
      await signOut();
      pendingAction = false;
      currentMode = 'signin';
      statusMessage = bi('Signed out cleanly. Guest browsing resumed.', 'تم تسجيل الخروج. يمكنك متابعة التصفّح كضيف.');
      renderAuthDialog();
    } catch (err) {
      pendingAction = false;
      errorMessage = (err && err.message) || bi('Could not sign out.', 'تعذّر تسجيل الخروج.');
      renderAuthDialog();
    }
  });
  actions.appendChild(signOutBtn);

  card.append(titleRow, emailEl, actions);
  container.appendChild(card);
}

export function renderAuthDialog({ focusTarget = null } = {}) {
  const { dialog, body } = getDialogElements();
  if (!dialog || !body) return;

  const session = getSessionState();
  body.replaceChildren();

  const closeBtn = el('button', 'quick-dialog__close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', bi('Close account dialog', 'إغلاق نافذة الحساب'));
  closeBtn.addEventListener('click', () => closeAuthDialog());
  body.appendChild(closeBtn);

  const header = el('div', 'auth-dialog__header');
  const h1 = el('h1', 'auth-dialog__title');
  h1.id = 'auth-dialog-title';
  if (session.authenticated && currentMode === 'account') {
    h1.textContent = bi('Account & personas.', 'الحساب والحسابات التجريبية');
  } else if (currentMode === 'signup') {
    h1.textContent = bi('Create account.', 'إنشاء حساب');
  } else {
    h1.textContent = bi('Sign in to Sightcart.', 'تسجيل الدخول إلى سايت كارت');
  }

  const sub = el(
    'p',
    'auth-dialog__sub',
    session.authenticated
      ? bi('Manage your active Sightcart identity or switch sandbox demo personas.', 'أدِر حسابك في سايت كارت أو بدّل إلى حساب تجريبي.')
      : bi('Signing in merges your current guest bag and sandbox orders into your account.', 'عند تسجيل الدخول، تُنقل حقيبة الضيف وطلباتك التجريبية إلى حسابك.')
  );
  header.append(h1, sub);
  body.appendChild(header);

  if (errorMessage) {
    const alert = el('div', 'alert alert--error');
    alert.setAttribute('role', 'alert');
    const alertBody = el('div', 'alert__body');
    alertBody.append(el('strong', '', bi('Authentication notice', 'تنبيه تسجيل الدخول')), el('span', '', errorMessage));
    alert.appendChild(alertBody);
    body.appendChild(alert);
  }

  if (statusMessage) {
    const info = el('div', 'alert alert--info');
    info.setAttribute('role', 'status');
    const infoBody = el('div', 'alert__body');
    infoBody.append(el('strong', '', bi('Session updated', 'تم تحديث الجلسة')), el('span', '', statusMessage));
    info.appendChild(infoBody);
    body.appendChild(info);
  }

  let activeTabBtn = null;
  if (session.authenticated && currentMode === 'account') {
    renderSignedInSummary(body, session);
  } else {
    const tabs = el('div', 'platform-tablist auth-mode-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', bi('Authentication mode', 'خيارات تسجيل الدخول'));

    const signInTab = el('button', 'platform-tab', bi('Sign in', 'تسجيل الدخول'));
    signInTab.type = 'button';
    signInTab.id = 'auth-tab-signin';
    signInTab.setAttribute('role', 'tab');
    signInTab.setAttribute('aria-controls', 'auth-tabpanel');
    signInTab.setAttribute('aria-selected', currentMode === 'signin' ? 'true' : 'false');
    signInTab.tabIndex = currentMode === 'signin' ? 0 : -1;

    const signUpTab = el('button', 'platform-tab', bi('Create account', 'إنشاء حساب'));
    signUpTab.type = 'button';
    signUpTab.id = 'auth-tab-signup';
    signUpTab.setAttribute('role', 'tab');
    signUpTab.setAttribute('aria-controls', 'auth-tabpanel');
    signUpTab.setAttribute('aria-selected', currentMode === 'signup' ? 'true' : 'false');
    signUpTab.tabIndex = currentMode === 'signup' ? 0 : -1;

    const activateMode = (nextMode, focusTab) => {
      currentMode = nextMode;
      errorMessage = '';
      renderAuthDialog({ focusTarget: focusTab ? nextMode : null });
    };

    signInTab.addEventListener('click', () => activateMode('signin', true));
    signUpTab.addEventListener('click', () => activateMode('signup', true));

    const tabOrder = [signInTab, signUpTab];
    const modeByTab = new Map([
      [signInTab, 'signin'],
      [signUpTab, 'signup'],
    ]);
    tabs.addEventListener('keydown', (ev) => {
      const idx = tabOrder.indexOf(ev.target);
      if (idx === -1) return;
      let nextIdx = -1;
      if (ev.key === (language === 'ar' ? 'ArrowLeft' : 'ArrowRight')) nextIdx = (idx + 1) % tabOrder.length;
      else if (ev.key === (language === 'ar' ? 'ArrowRight' : 'ArrowLeft')) nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = tabOrder.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        activateMode(modeByTab.get(tabOrder[nextIdx]) || 'signin', true);
      }
    });

    activeTabBtn = currentMode === 'signup' ? signUpTab : signInTab;
    tabs.append(signInTab, signUpTab);
    body.appendChild(tabs);

    const panel = el('div', 'auth-tabpanel');
    panel.id = 'auth-tabpanel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', activeTabBtn.id);

    if (currentMode === 'signup') {
      renderSignUpForm(panel);
    } else {
      renderSignInForm(panel);
    }
    body.appendChild(panel);
  }

  const demoSection = buildDemoSection(session);
  if (demoSection) {
    body.appendChild(demoSection);
  }

  if (focusTarget === 'signin' || focusTarget === 'signup') {
    activeTabBtn?.focus();
  }
}

export function initAuthDialog({ showToast } = {}) {
  if (showToast) {
    onNotifyToast = showToast;
  }
  const accountBtn = document.getElementById('nav-account-btn');
  if (accountBtn && !accountBtn.dataset.authBound) {
    accountBtn.dataset.authBound = '1';
    accountBtn.addEventListener('click', () => {
      const snap = getSessionState();
      openAuthDialog(snap.authenticated ? 'account' : 'signin');
    });
  }
  if (!unsubscribe) {
    unsubscribe = subscribeSession(() => {
      const { dialog } = getDialogElements();
      if (dialog && dialog.open) {
        renderAuthDialog();
      }
    });
  }
}

export function openAuthDialog(initialMode = 'signin') {
  const { dialog } = getDialogElements();
  if (!dialog) return;
  const snap = getSessionState();
  if (initialMode === 'account' && !snap.authenticated) {
    currentMode = 'signin';
  } else {
    currentMode = initialMode || (snap.authenticated ? 'account' : 'signin');
  }
  errorMessage = '';
  statusMessage = '';
  renderAuthDialog();
  openModalDialog(dialog, {
    onClose: () => {
      errorMessage = '';
      statusMessage = '';
    },
  });
}

export function closeAuthDialog() {
  const { dialog } = getDialogElements();
  closeModalDialog(dialog);
}
