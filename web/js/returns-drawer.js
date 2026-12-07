/**
 * Sightcart Guided Return & Smart Exchange Drawer
 * - Native <dialog id="returns-dialog" closedby="any">
 * - Line/quantity selector, reason & opened toggle, inline SigLIP 2 defect photo upload
 * - PairRankers.similar Smart Exchange vs Cash Refund comparison cards
 * - Strict DOM rendering via createElement and textContent only (no HTML string injection)
 */

import { apiFetch } from '/assets/js/api.js';
import { closeModalDialog, openModalDialog } from '/assets/js/dialog.js';

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function formatUsd(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? USD.format(n / 100) : '—';
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function makeBadge(label, tone = 'info') {
  return el('span', `badge badge--${tone}`, label);
}

function newId(prefix) {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return `${prefix}-${window.crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

let drawerState = {
  orderId: '',
  order: null,
  caseId: '',
  selectedItemId: '',
  quantity: 1,
  action: 'return',
  reason: 'changed_mind',
  opened: false,
  exchangeProductId: null,
  exchangeOptions: [],
  exchangeLoading: false,
  evidenceList: [],
  latestTriage: null,
  uploadingPhoto: false,
  note: '',
  submitting: false,
  turnResult: null,
  errorMsg: '',
  showToast: null,
};

let activeAbort = null;

function getElements() {
  return {
    dialog: document.getElementById('returns-dialog'),
    body: document.getElementById('returns-dialog-body'),
  };
}

function getSelectedOrderItem() {
  const order = drawerState.order;
  if (!order || !Array.isArray(order.order_items) || order.order_items.length === 0) return null;
  const found = order.order_items.find(
    (it) => String(it.order_item_id) === String(drawerState.selectedItemId)
  );
  return found || order.order_items[0];
}

function getProductDisplay(productId) {
  const items = Array.isArray(drawerState.order?.items) ? drawerState.order.items : [];
  for (const line of items) {
    const p = line?.product;
    if (p && Number(p.id) === Number(productId)) {
      return p;
    }
  }
  return null;
}

async function fetchExchangeSuggestions() {
  const item = getSelectedOrderItem();
  if (!drawerState.orderId || !item) return;

  drawerState.exchangeLoading = true;
  renderDrawer();

  try {
    const qs = new URLSearchParams({
      order_id: drawerState.orderId,
      product_id: String(item.product_id),
      opened: String(Boolean(drawerState.opened)),
      reason: drawerState.reason || '',
    });
    const data = await apiFetch(`/api/returns/exchanges/suggest?${qs.toString()}`, {
      method: 'GET',
      signal: activeAbort?.signal,
    });
    drawerState.exchangeOptions = Array.isArray(data?.options) ? data.options : [];
  } catch (_err) {
    drawerState.exchangeOptions = [];
  } finally {
    drawerState.exchangeLoading = false;
    renderDrawer();
  }
}

async function uploadEvidencePhoto(file) {
  if (!file || !drawerState.orderId) return;
  const item = getSelectedOrderItem();
  if (!item) return;

  drawerState.uploadingPhoto = true;
  drawerState.errorMsg = '';
  renderDrawer();

  try {
    const form = new FormData();
    form.append('order_id', drawerState.orderId);
    form.append('purchased_product_id', String(item.product_id));
    form.append('image', file);

    const data = await apiFetch(
      `/api/returns/cases/${encodeURIComponent(drawerState.caseId)}/evidence`,
      {
        method: 'POST',
        body: form,
        signal: activeAbort?.signal,
      }
    );
    if (data?.evidence) {
      drawerState.evidenceList = [data.evidence, ...drawerState.evidenceList];
    }
    if (data?.visual_triage) {
      drawerState.latestTriage = data.visual_triage;
    }
    if (typeof drawerState.showToast === 'function') {
      drawerState.showToast('Evidence photo uploaded & triaged.', { tone: 'success' });
    }
    window.dispatchEvent(new CustomEvent('sightcart:returns-updated', { detail: { caseId: drawerState.caseId } }));
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    drawerState.errorMsg = err.message || 'Could not upload evidence photo.';
  } finally {
    drawerState.uploadingPhoto = false;
    renderDrawer();
  }
}

async function submitReturnTurn() {
  const item = getSelectedOrderItem();
  if (!drawerState.orderId || !item || drawerState.submitting) return;
  if (drawerState.action === 'exchange' && !drawerState.exchangeProductId) {
    drawerState.errorMsg = 'Select an in-stock Smart Exchange replacement item first.';
    renderDrawer();
    return;
  }

  drawerState.submitting = true;
  drawerState.errorMsg = '';
  renderDrawer();

  try {
    const payload = {
      thread_id: drawerState.caseId,
      client_message_id: newId('msg'),
      order_id: drawerState.orderId,
      item_ids: [item.order_item_id],
      quantities: { [item.order_item_id]: Number(drawerState.quantity) || 1 },
      action: drawerState.action,
      reason: drawerState.reason,
      opened: Boolean(drawerState.opened),
      exchange_product_id: drawerState.action === 'exchange' ? drawerState.exchangeProductId : null,
      evidence_ids: drawerState.evidenceList.map((e) => e.evidence_id),
      message: drawerState.note || '',
    };
    const res = await apiFetch('/api/returns/turn', {
      method: 'POST',
      json: payload,
      signal: activeAbort?.signal,
    });
    drawerState.turnResult = res;
    if (typeof drawerState.showToast === 'function') {
      drawerState.showToast(
        res.status === 'awaiting_review'
          ? 'Return escalated for Ops Reviewer approval.'
          : 'Return workflow updated.',
        { tone: res.status === 'awaiting_review' ? 'info' : 'success' }
      );
    }
    window.dispatchEvent(
      new CustomEvent('sightcart:returns-updated', {
        detail: { caseId: drawerState.caseId, orderId: drawerState.orderId, result: res },
      })
    );
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    drawerState.errorMsg = err.message || 'Could not submit return request.';
  } finally {
    drawerState.submitting = false;
    renderDrawer();
  }
}

function renderDrawer() {
  const { dialog, body } = getElements();
  if (!dialog || !body) return;

  body.replaceChildren();

  const header = el('div', 'returns-header');
  const closeBtn = el('button', 'quick-dialog__close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close guided return drawer');
  closeBtn.addEventListener('click', () => closeModalDialog(dialog));
  header.appendChild(closeBtn);

  const title = el('h1', 'returns-header__title', 'Guided Return & Smart Exchange');
  title.id = 'returns-dialog-title';
  header.appendChild(title);

  const ctxBar = el('div', 'copilot-context-bar');
  const ver = drawerState.order?.policy_version || 'v2.0';
  ctxBar.appendChild(makeBadge(`Order #${drawerState.orderId}`, 'cobalt'));
  ctxBar.appendChild(makeBadge(`Policy ${ver} (locked)`, 'info'));
  ctxBar.appendChild(makeBadge(`Case ${drawerState.caseId}`, 'info'));
  header.appendChild(ctxBar);
  body.appendChild(header);

  const content = el('div', 'returns-body');

  if (drawerState.errorMsg) {
    const errBox = el('div', 'alert alert--error');
    errBox.setAttribute('role', 'alert');
    errBox.appendChild(el('span', '', drawerState.errorMsg));
    content.appendChild(errBox);
  }

  // 1. Line item & quantity selector
  const orderItems = Array.isArray(drawerState.order?.order_items)
    ? drawerState.order.order_items
    : [];
  const selectedItem = getSelectedOrderItem();

  const lineSec = el('section', 'returns-section');
  lineSec.appendChild(el('h2', 'returns-section__title', '1. Select item & return terms'));

  if (orderItems.length === 0) {
    lineSec.appendChild(el('p', 'muted', 'No order items found.'));
  } else {
    for (const oi of orderItems) {
      const prod = getProductDisplay(oi.product_id);
      const avail = Math.max(0, Number(oi.quantity) - Number(oi.refunded_qty || 0) - Number(oi.exchanged_qty || 0));
      const row = el('label', 'returns-line-row');
      const left = el('div', 'returns-line-row__info');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'returns-item-select';
      radio.value = oi.order_item_id;
      radio.checked = selectedItem && oi.order_item_id === selectedItem.order_item_id;
      radio.disabled = avail <= 0;
      radio.addEventListener('change', () => {
        drawerState.selectedItemId = oi.order_item_id;
        drawerState.quantity = 1;
        fetchExchangeSuggestions();
      });
      const titleLine = el('strong', '', prod ? prod.title : `SKU #${oi.product_id}`);
      const subLine = el(
        'span',
        'table-cell-sub',
        `${oi.collection} · ${formatUsd(oi.unit_price_cents)} · ${avail} available`
      );
      left.append(titleLine, subLine);
      row.append(radio, left);
      lineSec.appendChild(row);
    }

    const controlsGrid = el('div', 'returns-grid-2');

    if (selectedItem) {
      const availSelected = Math.max(
        1,
        Number(selectedItem.quantity) -
          Number(selectedItem.refunded_qty || 0) -
          Number(selectedItem.exchanged_qty || 0)
      );
      if (availSelected > 1) {
        const qtyField = el('div', 'field');
        const qtyLbl = el('label', 'field__label', 'Quantity');
        qtyLbl.htmlFor = 'returns-qty-select';
        const qtySel = document.createElement('select');
        qtySel.id = 'returns-qty-select';
        qtySel.className = 'field__select';
        for (let q = 1; q <= availSelected; q += 1) {
          const opt = document.createElement('option');
          opt.value = String(q);
          opt.textContent = `${q} unit${q > 1 ? 's' : ''}`;
          opt.selected = Number(drawerState.quantity || 1) === q;
          qtySel.appendChild(opt);
        }
        qtySel.addEventListener('change', () => {
          drawerState.quantity = Math.max(1, Number(qtySel.value) || 1);
          fetchExchangeSuggestions();
        });
        qtyField.append(qtyLbl, qtySel);
        controlsGrid.appendChild(qtyField);
      }
    }

    const actionField = el('div', 'field');
    const actLbl = el('label', 'field__label', 'Action');
    actLbl.htmlFor = 'returns-action-select';
    const actSel = document.createElement('select');
    actSel.id = 'returns-action-select';
    actSel.className = 'field__select';
    for (const [val, label] of [
      ['return', 'Cash refund'],
      ['exchange', 'Smart Exchange (0% fee)'],
      ['refund_compensation', 'Courtesy store credit'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      opt.selected = drawerState.action === val;
      actSel.appendChild(opt);
    }
    actSel.addEventListener('change', () => {
      drawerState.action = actSel.value;
      renderDrawer();
    });
    actionField.append(actLbl, actSel);

    const reasonField = el('div', 'field');
    const rsnLbl = el('label', 'field__label', 'Reason');
    rsnLbl.htmlFor = 'returns-reason-select';
    const rsnSel = document.createElement('select');
    rsnSel.id = 'returns-reason-select';
    rsnSel.className = 'field__select';
    for (const [val, label] of [
      ['changed_mind', 'Changed mind / style fit'],
      ['defective', 'Defective (photo required)'],
      ['damaged_in_transit', 'Damaged in transit (photo required)'],
      ['wrong_size', 'Size / compatibility mismatch'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      opt.selected = drawerState.reason === val;
      rsnSel.appendChild(opt);
    }
    rsnSel.addEventListener('change', () => {
      drawerState.reason = rsnSel.value;
      fetchExchangeSuggestions();
    });
    reasonField.append(rsnLbl, rsnSel);

    controlsGrid.append(actionField, reasonField);
    lineSec.appendChild(controlsGrid);

    const openedRow = el('label', 'checkbox-row');
    const openedBox = document.createElement('input');
    openedBox.type = 'checkbox';
    openedBox.checked = drawerState.opened;
    openedBox.addEventListener('change', () => {
      drawerState.opened = openedBox.checked;
      fetchExchangeSuggestions();
    });
    openedRow.append(openedBox, el('span', '', 'Item packaging has been opened'));
    lineSec.appendChild(openedRow);
  }
  content.appendChild(lineSec);

  // 2. Smart Exchange vs Cash Refund comparison cards
  const exchSec = el('section', 'returns-section');
  exchSec.appendChild(el('h2', 'returns-section__title', '2. Smart Exchange vs Cash Refund'));
  if (selectedItem) {
    const gross = Number(selectedItem.unit_price_cents) * Number(drawerState.quantity || 1);
    const isDefect = drawerState.reason === 'defective' || drawerState.reason === 'damaged_in_transit';
    const isV2ElecOpened =
      ver === 'v2.0' && selectedItem.policy_tier === 'electronics' && drawerState.opened && !isDefect;
    const cashFee = isV2ElecOpened ? Math.floor((gross * 1000) / 10000) : 0;
    const cashNet = Math.max(0, gross - cashFee);
    const cashSummary = el(
      'p',
      'muted',
      isV2ElecOpened
        ? `Cash refund estimate: ${formatUsd(cashNet)} (after 10% ${formatUsd(cashFee)} v2.0 open-box fee). Choosing Smart Exchange waives this fee to $0.00.`
        : `Cash refund estimate: ${formatUsd(cashNet)} (${ver} · $0.00 restocking fee).`
    );
    exchSec.appendChild(cashSummary);
  }

  if (drawerState.exchangeLoading) {
    exchSec.appendChild(el('p', 'muted', 'Ranking in-stock Smart Exchange options via PairRankers.similar…'));
  } else if (drawerState.exchangeOptions.length === 0) {
    exchSec.appendChild(el('p', 'muted', 'No in-stock Smart Exchange substitutes matched within [0.5x, 1.35x] price range.'));
  } else {
    const exList = el('div', 'returns-exchange-list');
    for (const opt of drawerState.exchangeOptions) {
      const isSel = drawerState.action === 'exchange' && Number(drawerState.exchangeProductId) === Number(opt.product_id);
      const card = el('div', `returns-exchange-card${isSel ? ' is-selected' : ''}`);
      const img = document.createElement('img');
      img.className = 'returns-exchange-card__img';
      img.src = opt.image || `/catalog-images/${opt.product_id}.webp`;
      img.alt = opt.title;
      const info = el('div', 'returns-exchange-card__info');
      info.appendChild(el('span', 'returns-exchange-card__title', opt.title));
      const deltaLabel =
        opt.net_delta_cents === 0
          ? 'Even swap ($0.00)'
          : opt.net_delta_cents > 0
            ? `+${formatUsd(opt.net_delta_cents)} difference`
            : `${formatUsd(opt.net_delta_cents)} difference`;
      info.appendChild(
        el('span', 'returns-exchange-card__meta', `${opt.stock} in stock · ${deltaLabel} · ${opt.compatibility_note}`)
      );
      if (opt.fee_waived_cents > 0) {
        info.appendChild(makeBadge(`Saves ${formatUsd(opt.fee_waived_cents)} open-box fee`, 'success'));
      }
      const pickBtn = el('button', isSel ? 'btn btn--cobalt btn--sm' : 'btn btn--outline btn--sm', isSel ? 'Selected' : 'Choose exchange');
      pickBtn.type = 'button';
      pickBtn.addEventListener('click', () => {
        drawerState.action = 'exchange';
        drawerState.exchangeProductId = opt.product_id;
        renderDrawer();
      });
      card.append(img, info, pickBtn);
      exList.appendChild(card);
    }
    exchSec.appendChild(exList);
  }
  content.appendChild(exchSec);

  // 3. Inline SigLIP 2 defect photo upload & triage readout
  const evSec = el('section', 'returns-section');
  evSec.appendChild(el('h2', 'returns-section__title', '3. Condition / defect photo (SigLIP 2 Triage)'));
  const evRow = el('div', 'table-actions');
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/jpeg,image/png,image/webp';
  fileInput.id = 'returns-evidence-input';
  fileInput.hidden = true;
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) {
      const f = fileInput.files[0];
      fileInput.value = '';
      uploadEvidencePhoto(f);
    }
  });
  const uploadBtn = el(
    'button',
    'btn btn--outline btn--sm',
    drawerState.uploadingPhoto ? 'Uploading & verifying…' : 'Upload condition photo (<= 8 MiB)'
  );
  uploadBtn.type = 'button';
  uploadBtn.disabled = drawerState.uploadingPhoto;
  uploadBtn.addEventListener('click', () => fileInput.click());
  evRow.append(fileInput, uploadBtn);
  evSec.appendChild(evRow);

  if (drawerState.latestTriage) {
    const tr = drawerState.latestTriage;
    const isWarn =
      tr.status === 'exact_catalog_photo_warning' ||
      tr.status === 'visual_sku_mismatch' ||
      tr.status === 'inconclusive_low_confidence';
    const triageBox = el('div', `returns-triage-card${isWarn ? ' returns-triage-card--warn' : ''}`);
    triageBox.appendChild(el('strong', '', `SigLIP 2 Triage: ${tr.status}`));
    const cosText =
      tr.purchased_sku_cosine != null
        ? `Purchased SKU cosine: ${Number(tr.purchased_sku_cosine).toFixed(3)} · Top-1: #${tr.top1_product_id} (${Number(tr.top1_cosine).toFixed(3)})`
        : 'Vision encoder unavailable in offline mode — escalated for human Ops verification.';
    triageBox.appendChild(el('span', 'mono', cosText));
    if (tr.notes) triageBox.appendChild(el('span', '', tr.notes));
    evSec.appendChild(triageBox);
  }
  content.appendChild(evSec);

  // 4. Customer note & submit
  const noteSec = el('section', 'returns-section');
  const noteLbl = el('label', 'field__label', 'Return note (PII redacted by SecurityGate)');
  noteLbl.htmlFor = 'returns-note-input';
  const noteInput = document.createElement('textarea');
  noteInput.id = 'returns-note-input';
  noteInput.className = 'field__input field__textarea';
  noteInput.rows = 2;
  noteInput.placeholder = 'Optional note about condition or replacement preference…';
  noteInput.value = drawerState.note;
  noteInput.addEventListener('input', () => {
    drawerState.note = noteInput.value;
  });

  const submitBtn = el(
    'button',
    'btn btn--cobalt btn--block',
    drawerState.submitting ? 'Submitting return…' : 'Submit return / exchange request'
  );
  submitBtn.type = 'button';
  submitBtn.disabled = drawerState.submitting || orderItems.length === 0;
  submitBtn.addEventListener('click', () => submitReturnTurn());
  noteSec.append(noteLbl, noteInput, submitBtn);
  content.appendChild(noteSec);

  // 5. Result / HITL Tracker
  if (drawerState.turnResult) {
    const res = drawerState.turnResult;
    const statusCard = el('section', 'returns-status-card');
    const top = el('div', 'profile-card__top');
    top.append(
      el('strong', 'mono', `Case ${res.case_id}`),
      makeBadge(res.status, res.status === 'completed' ? 'success' : 'warn')
    );
    statusCard.appendChild(top);
    statusCard.appendChild(el('p', '', res.final_reply || 'Request processed.'));
    if (res.security && res.security.redaction_count > 0) {
      statusCard.appendChild(
        makeBadge(`SecurityGate redacted ${res.security.redaction_count} PII item(s)`, 'info')
      );
    }
    if (res.verdict && Array.isArray(res.verdict.triggered_rules)) {
      statusCard.appendChild(
        el('span', 'table-cell-sub mono', `Rules: ${res.verdict.triggered_rules.join(', ')}`)
      );
    }
    content.appendChild(statusCard);
  }

  body.appendChild(content);
}

export function initReturnsDrawer({ showToast } = {}) {
  window.__sightcartReturnsMounted = true;
  drawerState.showToast = showToast || null;

  window.addEventListener('sightcart:open-returns', (ev) => {
    const detail = (ev && ev.detail) || {};
    if (!detail.orderId || !detail.order) return;
    ev.preventDefault();

    if (activeAbort) activeAbort.abort();
    activeAbort = new AbortController();

    const firstItem = Array.isArray(detail.order.order_items) && detail.order.order_items[0];
    drawerState = {
      orderId: String(detail.orderId),
      order: detail.order,
      caseId: newId('case'),
      selectedItemId: firstItem ? firstItem.order_item_id : '',
      quantity: 1,
      action: 'return',
      reason: 'changed_mind',
      opened: false,
      exchangeProductId: null,
      exchangeOptions: [],
      exchangeLoading: false,
      evidenceList: [],
      latestTriage: null,
      uploadingPhoto: false,
      note: '',
      submitting: false,
      turnResult: null,
      errorMsg: '',
      showToast: showToast || null,
    };

    const { dialog } = getElements();
    renderDrawer();
    openModalDialog(dialog, {
      onClose: () => {
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
      },
    });
    fetchExchangeSuggestions();
  });
}
