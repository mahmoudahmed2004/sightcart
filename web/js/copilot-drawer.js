/**
 * Sightcart Product & Policy Copilot Drawer
 * - Native <dialog id="copilot-dialog" closedby="any">
 * - Order-locked policy version pill & SKU context binding
 * - Privacy Redaction Inspector banner (entity type counts only, zero raw PII)
 * - Clickable citation chips expanding verified source snippets
 * - Strict DOM rendering via createElement and textContent only
 */

import { apiFetch } from '/assets/js/api.js';
import { closeModalDialog, openModalDialog } from '/assets/js/dialog.js';

let activeContext = {
  orderId: '',
  policyVersion: '',
  productSlug: '',
  productTitle: '',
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
  const parts = Object.entries(types).map(([kind, count]) => `${kind} ×${count}`);
  return parts.length > 0
    ? `Privacy Redaction Inspector: ${parts.join(', ')} redacted before AI`
    : `Privacy Redaction Inspector: ${security.redaction_count} item(s) redacted before AI`;
}

function getSuggestedPrompts() {
  if (activeContext.orderId) {
    return [
      'Do opened electronics incur a restocking fee on this order?',
      'What is the return window and auto-refund cap for this order?',
    ];
  }
  if (activeContext.productSlug) {
    return [
      'How do I care for this product and what is its compatibility?',
      'What is the return policy and fee rule for this item?',
    ];
  }
  return [
    'Compare v1.0 and v2.0 electronics return policy',
    'What is the return rule for beauty and pantry items?',
  ];
}

function renderContextLabel() {
  if (activeContext.orderId) {
    const ver = activeContext.policyVersion || 'v2.0';
    return `Order #${activeContext.orderId} · Policy ${ver} (locked)`;
  }
  if (activeContext.productSlug) {
    return `SKU: ${activeContext.productTitle || activeContext.productSlug} · Policy v2.0`;
  }
  return 'Store Policy & Catalog · Policy v2.0';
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
  closeBtn.setAttribute('aria-label', 'Close Copilot drawer');
  closeBtn.addEventListener('click', () => closeModalDialog(dialog));
  header.appendChild(closeBtn);

  const topRow = el('div', 'copilot-header__top');
  const title = el('h1', 'copilot-header__title', 'Product & Policy Copilot');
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
    const clearCtxBtn = el('button', 'copilot-context-clear', 'Switch to general policy');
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
      el('p', 'copilot-empty__title', 'Ask grounded questions with PII protection'),
      el(
        'p',
        'copilot-empty__desc',
        'Answers are grounded strictly in Sightcart policy contracts and catalog SKU docs. Sensitive card numbers, emails, phones, addresses, and tokens are redacted locally before retrieval.'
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
        turnWrap.appendChild(el('div', 'copilot-bubble copilot-bubble--user', turn.displayQuery));
      }

      if (turn.security && turn.security.redaction_count > 0) {
        const redBanner = el('div', 'copilot-redaction-banner');
        redBanner.setAttribute('role', 'status');
        redBanner.textContent = formatRedactionSummary(turn.security);
        turnWrap.appendChild(redBanner);
      }

      if (turn.loading) {
        turnWrap.appendChild(
          el('div', 'copilot-bubble copilot-bubble--assistant', 'Checking policy contracts & SKU docs…')
        );
      } else if (turn.blocked) {
        const blockCard = el('div', 'copilot-bubble copilot-bubble--blocked');
        blockCard.setAttribute('role', 'alert');
        blockCard.append(
          el('strong', '', 'Blocked by SecurityGate: '),
          document.createTextNode(turn.answer)
        );
        turnWrap.appendChild(blockCard);
      } else {
        const cls = turn.abstained
          ? 'copilot-bubble copilot-bubble--assistant copilot-bubble--abstain'
          : 'copilot-bubble copilot-bubble--assistant';
        const assistantBubble = el('div', cls);
        assistantBubble.appendChild(el('div', '', turn.answer));

        const metaRow = el('div', 'copilot-meta-row');
        if (turn.policyVersionLocked) {
          metaRow.appendChild(el('span', 'badge badge--cobalt', `Locked ${turn.policyVersionLocked}`));
        }
        if (turn.abstained) {
          metaRow.appendChild(el('span', 'badge badge--warn', 'Abstained (unverified)'));
        }
        if (turn.provider) {
          metaRow.appendChild(el('span', 'mono', `source: ${turn.provider}`));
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
            detail.append(
              el(
                'div',
                'copilot-citation-detail__meta',
                `${activeCit.doc_id} · ${activeCit.version} · ${activeCit.heading_path || activeCit.source}`
              ),
              el('div', '', activeCit.snippet)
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
  const label = el('label', 'sr-only', 'Ask Sightcart Copilot');
  label.htmlFor = 'copilot-query-input';

  const input = document.createElement('textarea');
  input.id = 'copilot-query-input';
  input.name = 'query';
  input.className = 'copilot-form__input';
  input.rows = 2;
  input.placeholder = 'Ask about v1.0 vs v2.0 return rules, fees, care, or compatibility…';
  input.value = draftText;
  input.required = true;
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      form.requestSubmit();
    }
  });

  const sendBtn = el('button', 'btn btn--cobalt', pending ? 'Asking…' : 'Ask');
  sendBtn.type = 'submit';
  sendBtn.disabled = pending;

  row.append(label, input, sendBtn);

  const hint = el(
    'p',
    'copilot-form__hint',
    'SecurityGate automatically redacts cards, emails, phones, addresses, and secrets before retrieval.'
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
        answer: (err && err.message) || 'Could not contact Copilot.',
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
