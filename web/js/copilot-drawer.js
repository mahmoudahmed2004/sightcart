/**
 * Sightcart Product & Policy Copilot Drawer
 * - Native <dialog id="copilot-dialog" closedby="any">
 * - Order-locked policy version pill & SKU context binding
 * - Privacy Redaction Inspector banner (entity type counts only, zero raw PII)
 * - Clickable citation chips expanding verified source snippets
 * - Strict DOM rendering via createElement and textContent only
 */

import { bi, language, locale } from '/assets/js/i18n.js';
import { apiFetch } from '/assets/js/api.js';
import { closeModalDialog, openModalDialog } from '/assets/js/dialog.js';

let activeContext = {
  orderId: '',
  policyVersion: '',
  productSlug: '',
  productTitle: '',
};
const arabicProviderLabels = {
  abstention_gate: 'التحقق من المصادر',
  deterministic_localized: 'قواعد المتجر الموثّقة',
  security_gate: 'بوابة الأمان',
};

let turns = [];
let pending = false;
let activeAbort = null;
let selectedCitationKey = '';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function getElements() {
  return {
    dialog: document.getElementById('copilot-dialog'),
    body: document.getElementById('copilot-dialog-body'),
  };
}

function formatRedactionSummary(security) {
  if (!security || !security.redaction_count) return '';
  const types = security.entity_types || {};
  const number = new Intl.NumberFormat(locale);
  const labels = {
    SECRET: 'بيانات سرية', IBAN: 'رقم حساب مصرفي', CREDIT_CARD: 'بطاقة دفع',
    EMAIL: 'بريد إلكتروني', PHONE: 'رقم هاتف', ADDRESS: 'عنوان',
  };
  const parts = Object.entries(types).map(([kind, count]) => `${bi(kind, labels[kind] || 'بيانات حسّاسة')} ×${number.format(count)}`);
  return parts.length > 0
    ? bi(`Privacy Redaction Inspector: ${parts.join(', ')} redacted before AI`, `البيانات المحجوبة قبل المعالجة: ${parts.join('، ')}`)
    : bi(`Privacy Redaction Inspector: ${security.redaction_count} item(s) redacted before AI`, `عدد البيانات المحجوبة قبل المعالجة: ${number.format(security.redaction_count)}`);
}

function getSuggestedPrompts() {
  if (activeContext.orderId) {
    return bi([
      'Do opened electronics incur a restocking fee on this order?',
      'What is the return window and auto-refund cap for this order?',
    ], [
      'هل تُفرض رسوم إعادة تخزين على الأجهزة الإلكترونية المفتوحة في هذا الطلب؟',
      'ما مهلة الإرجاع لهذا الطلب؟',
      'ما الحد الأقصى للاسترداد التلقائي لهذا الطلب؟',
    ]);
  }
  if (activeContext.productSlug) {
    return bi([
      'How do I care for this product and what is its compatibility?',
      'What is the return policy and fee rule for this item?',
    ], [
      'كيف أعتني بهذا المنتج؟',
      'ما الأجهزة التي يتوافق معها هذا المنتج؟',
      'ما سياسة إرجاع هذا المنتج؟',
    ]);
  }
  return bi([
    'Compare v1.0 and v2.0 electronics return policy',
    'What is the return rule for beauty and pantry items?',
  ], [
    'قارن سياسة إرجاع الإلكترونيات في الإصدارين v1.0 وv2.0',
    'ما سياسة إرجاع مستحضرات العناية؟',
    'ما سياسة إرجاع المواد الغذائية؟',
  ]);
}

function renderContextLabel() {
  if (activeContext.orderId) {
    const ver = activeContext.policyVersion || 'v2.0';
    return bi(`Order #${activeContext.orderId} · Policy ${ver} (locked)`, `الطلب رقم ${activeContext.orderId} · السياسة المعتمدة ${ver}`);
  }
  if (activeContext.productSlug) {
    return bi(`SKU: ${activeContext.productTitle || activeContext.productSlug} · Policy v2.0`, `المنتج: ${activeContext.productTitle || activeContext.productSlug} · السياسة v2.0`);
  }
  return bi('Store Policy & Catalog · Policy v2.0', 'سياسة المتجر والكتالوج · الإصدار v2.0');
}

function renderDrawer() {
  const { dialog, body } = getElements();
  if (!dialog || !body) return;

  const existingInput = body.querySelector('#copilot-query-input');
  const draftText = existingInput ? existingInput.value : '';

  body.replaceChildren();

  const header = el('div', 'copilot-header');
  const closeBtn = el('button', 'quick-dialog__close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', bi('Close Copilot drawer', 'إغلاق نافذة المساعد'));
  closeBtn.addEventListener('click', () => closeModalDialog(dialog));
  header.appendChild(closeBtn);

  const topRow = el('div', 'copilot-header__top');
  const title = el('h1', 'copilot-header__title', bi('Product & Policy Copilot', 'مساعد المنتجات والسياسات'));
  title.id = 'copilot-dialog-title';
  topRow.appendChild(title);
  header.appendChild(topRow);

  const contextBar = el('div', 'copilot-context-bar');
  const pill = el('span', 'copilot-context-pill');
  pill.id = 'copilot-context-pill';
  const dot = el('span', 'copilot-context-pill__dot');
  dot.setAttribute('aria-hidden', 'true');
  pill.append(dot, document.createTextNode(renderContextLabel()));
  contextBar.appendChild(pill);

  if (activeContext.orderId || activeContext.productSlug) {
    const clearCtxBtn = el('button', 'copilot-context-clear', bi('Switch to general policy', 'عرض السياسة العامة'));
    clearCtxBtn.type = 'button';
    clearCtxBtn.addEventListener('click', () => {
      activeContext = { orderId: '', policyVersion: '', productSlug: '', productTitle: '' };
      renderDrawer();
    });
    contextBar.appendChild(clearCtxBtn);
  }
  header.appendChild(contextBar);
  body.appendChild(header);

  const messages = el('div', 'copilot-messages');
  messages.id = 'copilot-messages';

  if (turns.length === 0) {
    const empty = el('div', 'copilot-empty');
    empty.append(
      el('p', 'copilot-empty__title', bi('Ask grounded questions with PII protection', 'اسأل عن المنتجات والسياسات مع حماية بياناتك')),
      el(
        'p',
        'copilot-empty__desc',
        bi('Answers are grounded strictly in Sightcart policy contracts and catalog SKU docs. Sensitive card numbers, emails, phones, addresses, and tokens are redacted locally before retrieval.', 'تستند الإجابات إلى سياسات سايت كارت ووثائق المنتجات في الكتالوج. تُحجب أرقام البطاقات وعناوين البريد الإلكتروني وأرقام الهواتف والعناوين والرموز السرية قبل البحث عن الإجابة.')
      )
    );
    const prompts = el('div', 'copilot-prompts');
    for (const qText of getSuggestedPrompts()) {
      const chip = el('button', 'copilot-prompt-chip', qText);
      chip.type = 'button';
      chip.addEventListener('click', () => submitQuestion(qText));
      prompts.appendChild(chip);
    }
    empty.appendChild(prompts);
    messages.appendChild(empty);
  } else {
    turns.forEach((turn, turnIdx) => {
      const turnWrap = el('div', 'copilot-turn');

      if (turn.displayQuery) {
        const userBubble = el('div', 'copilot-bubble copilot-bubble--user', turn.displayQuery);
        userBubble.dir = 'auto';
        turnWrap.appendChild(userBubble);
      }

      if (turn.security && turn.security.redaction_count > 0) {
        const redBanner = el('div', 'copilot-redaction-banner');
        redBanner.setAttribute('role', 'status');
        redBanner.textContent = formatRedactionSummary(turn.security);
        turnWrap.appendChild(redBanner);
      }

      if (turn.loading) {
        turnWrap.appendChild(
          el('div', 'copilot-bubble copilot-bubble--assistant', bi('Checking policy contracts & SKU docs…', 'جارٍ مراجعة السياسات ووثائق المنتجات…'))
        );
      } else if (turn.blocked) {
        const blockCard = el('div', 'copilot-bubble copilot-bubble--blocked');
        blockCard.setAttribute('role', 'alert');
        blockCard.append(
          el('strong', '', bi('Blocked by SecurityGate: ', 'منعت بوابة الأمان الطلب: ')),
          document.createTextNode(turn.answer)
        );
        turnWrap.appendChild(blockCard);
      } else {
        const cls = turn.abstained
          ? 'copilot-bubble copilot-bubble--assistant copilot-bubble--abstain'
          : 'copilot-bubble copilot-bubble--assistant';
        const assistantBubble = el('div', cls);
        const answer = el('div', '', turn.answer);
        answer.dir = 'auto';
        assistantBubble.appendChild(answer);

        const metaRow = el('div', 'copilot-meta-row');
        if (turn.policyVersionLocked) {
          metaRow.appendChild(el('span', 'badge badge--cobalt', bi(`Locked ${turn.policyVersionLocked}`, `السياسة المعتمدة ${turn.policyVersionLocked}`)));
        }
        if (turn.abstained) {
          metaRow.appendChild(el('span', 'badge badge--warn', bi('Abstained (unverified)', 'لم يتم التحقق من الإجابة')));
        }
        if (turn.provider) {
          metaRow.appendChild(el('span', 'mono', bi(`source: ${turn.provider}`, `المصدر: ${arabicProviderLabels[turn.provider] || turn.provider}`)));
        }
        assistantBubble.appendChild(metaRow);

        if (Array.isArray(turn.citations) && turn.citations.length > 0) {
          const citRow = el('div', 'copilot-citations');
          turn.citations.forEach((cit) => {
            const citKey = `${turnIdx}:${cit.doc_id}`;
            const expanded = selectedCitationKey === citKey;
            const chip = el(
              'button',
              'copilot-citation-chip',
              `[${cit.doc_id}] · ${cit.version} · ${cit.source}`
            );
            chip.type = 'button';
            chip.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            chip.addEventListener('click', () => {
              selectedCitationKey = expanded ? '' : citKey;
              renderDrawer();
            });
            citRow.appendChild(chip);
          });
          assistantBubble.appendChild(citRow);

          const activeCit = turn.citations.find((c) => `${turnIdx}:${c.doc_id}` === selectedCitationKey);
          if (activeCit) {
            const detail = el('div', 'copilot-citation-detail');
            const snippet = el('div', '', activeCit.snippet);
            snippet.dir = 'auto';
            if (language === 'ar' && !/\p{Script=Arabic}/u.test(activeCit.snippet)) {
              snippet.lang = 'en';
              snippet.dir = 'ltr';
            }
            detail.append(
              el(
                'div',
                'copilot-citation-detail__meta',
                `${activeCit.doc_id} · ${activeCit.version} · ${activeCit.heading_path || activeCit.source}`
              ),
              snippet
            );
            assistantBubble.appendChild(detail);
          }
        }

        turnWrap.appendChild(assistantBubble);
      }

      messages.appendChild(turnWrap);
    });
  }

  body.appendChild(messages);

  const form = el('form', 'copilot-form');
  form.id = 'copilot-ask-form';

  const row = el('div', 'copilot-form__row');
  const label = el('label', 'sr-only', bi('Ask Sightcart Copilot', 'اسأل مساعد سايت كارت'));
  label.htmlFor = 'copilot-query-input';

  const input = document.createElement('textarea');
  input.id = 'copilot-query-input';
  input.name = 'query';
  input.dir = 'auto';
  input.className = 'copilot-form__input';
  input.rows = 2;
  input.placeholder = bi('Ask about returns, fees, product care, or compatibility…', 'اسأل عن مهلة الإرجاع أو الرسوم أو تفاصيل المنتج…');
  input.value = draftText;
  input.required = true;
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      form.requestSubmit();
    }
  });

  const sendBtn = el('button', 'btn btn--cobalt', pending ? bi('Asking…', 'جارٍ إرسال السؤال…') : bi('Ask', 'اسأل'));
  sendBtn.type = 'submit';
  sendBtn.disabled = pending;

  row.append(label, input, sendBtn);

  const hint = el(
    'p',
    'copilot-form__hint',
    bi('SecurityGate automatically redacts cards, emails, phones, addresses, and secrets before retrieval.', 'تحجب بوابة الأمان تلقائيًا بيانات البطاقات والبريد الإلكتروني والهواتف والعناوين والرموز السرية قبل البحث.')
  );

  form.append(row, hint);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const q = input.value.trim();
    if (!q || pending) return;
    input.value = '';
    submitQuestion(q);
  });

  body.appendChild(form);
  messages.scrollTop = messages.scrollHeight;
}

async function submitQuestion(rawQuery) {
  if (pending) return;
  pending = true;
  if (activeAbort) activeAbort.abort();
  activeAbort = new AbortController();

  const turnIndex = turns.length;
  turns.push({
    loading: true,
    answer: '',
    citations: [],
    abstained: false,
    blocked: false,
    policyVersionLocked: activeContext.policyVersion || null,
    provider: '',
    security: null,
  });
  renderDrawer();

  try {
    const payload = { query: rawQuery };
    if (language === 'ar') payload.language = language;
    if (activeContext.orderId) payload.order_id = activeContext.orderId;
    if (activeContext.productSlug) payload.product_slug = activeContext.productSlug;

    const data = await apiFetch('/api/ai/ask', {
      method: 'POST',
      json: payload,
      signal: activeAbort.signal,
    });

    turns[turnIndex] = {
      displayQuery: typeof data.display_query === 'string' ? data.display_query : '',
      loading: false,
      answer: data.answer || '',
      citations: Array.isArray(data.citations) ? data.citations : [],
      abstained: Boolean(data.abstained),
      blocked: false,
      policyVersionLocked: data.policy_version_locked || null,
      provider: data.provider || '',
      security: data.security || null,
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      turns.splice(turnIndex, 1);
    } else {
      const detail = err?.payload?.detail;
      const isSecurityBlock =
        (err?.status === 400 || err?.status === 422) &&
        detail &&
        typeof detail === 'object' &&
        (detail.code === 'prompt_injection_detected' || detail.code === 'security_gate_error');
      turns[turnIndex] = {
        loading: false,
        answer: (err && err.message) || bi('Could not contact Copilot.', 'تعذّر الاتصال بالمساعد.'),
        citations: [],
        abstained: !isSecurityBlock,
        blocked: Boolean(isSecurityBlock),
        policyVersionLocked: activeContext.policyVersion || null,
        provider: isSecurityBlock ? 'security_gate' : '',
        security: isSecurityBlock ? detail.security || null : null,
      };
    }
  } finally {
    pending = false;
    activeAbort = null;
    const { dialog } = getElements();
    if (dialog && dialog.open) {
      renderDrawer();
      const input = document.getElementById('copilot-query-input');
      input?.focus();
    }
  }
}

export function openCopilotDrawer(detail = {}) {
  const { dialog } = getElements();
  if (!dialog) return;

  const nextContext = {
    orderId: detail.orderId ? String(detail.orderId) : '',
    policyVersion: detail.policyVersion ? String(detail.policyVersion) : '',
    productSlug: detail.slug ? String(detail.slug) : detail.productSlug ? String(detail.productSlug) : '',
    productTitle: detail.title ? String(detail.title) : '',
  };
  if (
    nextContext.orderId !== activeContext.orderId ||
    nextContext.productSlug !== activeContext.productSlug
  ) {
    turns = [];
  }
  activeContext = nextContext;

  renderDrawer();
  openModalDialog(dialog, {
    onClose: () => {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
    },
  });
  const input = document.getElementById('copilot-query-input');
  input?.focus();
}

export function initCopilotDrawer() {
  if (typeof window === 'undefined') return;
  window.__sightcartCopilotMounted = true;

  if (!window.__sightcartCopilotBound) {
    window.__sightcartCopilotBound = true;
    window.addEventListener('sightcart:open-copilot', (ev) => {
      ev.preventDefault();
      openCopilotDrawer(ev.detail || {});
    });
    window.addEventListener('sightcart:session-changed', () => {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      pending = false;
      turns = [];
      selectedCitationKey = '';
      activeContext = { orderId: '', policyVersion: '', productSlug: '', productTitle: '' };
      const { dialog } = getElements();
      if (dialog && dialog.open) {
        renderDrawer();
      }
    });
  }
}
