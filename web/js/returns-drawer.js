/**
 * Sightcart Guided Return & Smart Exchange Drawer
 * - Native <dialog id="returns-dialog" closedby="any">
 * - Line/quantity selector, reason & opened toggle, inline SigLIP 2 defect photo upload
 * - PairRankers.similar Smart Exchange vs Cash Refund comparison cards
 * - Strict DOM rendering via createElement and textContent only (no HTML string injection)
 */

import { bi, collectionLabel, language, locale, localizedProduct, statusLabel } from '/assets/js/i18n.js';
import { apiFetch } from '/assets/js/api.js';
import { closeModalDialog, openModalDialog } from '/assets/js/dialog.js';

const USD = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });

const numberFormat = new Intl.NumberFormat(locale);

const arabicReturnReasons = new Map([
  ['changed_mind', 'تغيير الرأي أو عدم ملاءمة التصميم'],
  ['defective', 'المنتج معيب'],
  ['damaged_in_transit', 'تضرّر أثناء الشحن'],
  ['wrong_size', 'المقاس غير مناسب أو المنتج غير متوافق'],
  ['missing_required_fields', 'حدّد رقم الطلب والإجراء والمنتجات التي تريد إرجاعها.'],
  ['order_or_item_not_found', 'تعذّر العثور على الطلب أو المنتج ضمن حسابك.'],
  ['order_already_cancelled', 'أُلغي هذا الطلب بالفعل.'],
  ['order_already_expired', 'انتهت صلاحية هذا الطلب.'],
  ['order_already_refunded', 'رُدّت قيمة هذا الطلب بالفعل.'],
  ['invalid_delivery_timestamp', 'تاريخ استلام الطلب مفقود أو غير صالح.'],
  ['already_refunded', 'لا توجد كمية متبقية من هذا المنتج قابلة للاسترداد أو الاستبدال.'],
  ['invalid_quantity', 'الكمية المطلوبة تتجاوز الكمية المتبقية المؤهلة.'],
  ['pending_order_cancel_only', 'الطلب قيد الانتظار ويمكن إلغاؤه فقط في هذه المرحلة.'],
  ['order_not_delivered_yet', 'تم دفع قيمة الطلب ولم يُشحن بعد. اطلب استردادًا قبل الشحن أو انتظر الاستلام.'],
  ['order_in_transit', 'الطلب قيد الشحن. يمكنك طلب الإرجاع بعد الاستلام.'],
  ['delivered_order_cannot_cancel', 'استلمت هذا الطلب بالفعل. يمكنك طلب الإرجاع أو الاستبدال.'],
  ['non_returnable_gift_card', 'بطاقات الهدايا غير قابلة للإرجاع.'],
  ['opened_personal_care', 'لا يمكن إرجاع منتجات العناية الشخصية بعد فتح العبوة.'],
  ['non_defective_consumable', 'لا يمكن إرجاع المواد الغذائية إلا عند وجود عيب أو ضرر أثناء الشحن.'],
  ['item_not_returnable', 'لا تسمح السياسة بإرجاع هذا المنتج.'],
  ['electronics_window_expired', 'انتهت مهلة إرجاع الجهاز الإلكتروني.'],
  ['consumable_window_expired', 'انتهت مهلة إرجاع المنتج الاستهلاكي.'],
  ['return_window_expired', 'انتهت مهلة الإرجاع.'],
  ['missing_photo_evidence', 'ارفع صورة للعيب أو الضرر ليُستكمل طلبك.'],
  ['compensation_already_issued', 'سبق إصدار تعويض لهذا الطلب.'],
  ['inactive_payment_method', 'وسيلة الدفع غير نشطة'],
  ['goodwill_window_exception', 'طلب استثناء بعد انتهاء المهلة المعتادة'],
  ['high_value_refund', 'مبلغ الاسترداد يتجاوز حد الموافقة التلقائية'],
  ['high_return_frequency', 'تكرار الإرجاع خلال آخر ٩٠ يومًا'],
  ['courtesy_credit_limit', 'مبلغ التعويض يتجاوز الحد المسموح'],
  ['exact_catalog_photo_warning', 'الصورة مطابقة لصورة الكتالوج'],
  ['visual_sku_mismatch', 'المنتج الظاهر في الصورة غير مطابق'],
  ['inconclusive_low_confidence', 'تعذّر تأكيد المطابقة من الصورة'],
  ['visual_verification_unavailable', 'الفحص الآلي للصورة غير متاح'],
  ['verified_sku_match', 'صورة فريدة ومطابقة للمنتج'],
  ['unavailable', 'الفحص غير متاح'],
  ['within_policy', 'الطلب مستوفٍ للسياسة'],
  ['pending_order_cancel', 'تم قبول إلغاء الطلب المعلّق'],
]);

export function returnReasonLabel(value) {
  return bi(value, arabicReturnReasons.get(value) || statusLabel(value));
}

function formatReturnReply(result) {
  if (language === 'en') return result.final_reply || 'Request processed.';

  const receipt = result.receipt;
  if (receipt?.status === 'rejected_recorded') {
    const reason = result.verdict?.outcome === 'auto_reject' && arabicReturnReasons.get(result.verdict.reason_code);
    return reason ? `رُفض طلب الإرجاع. ${reason}` : 'رُفض طلب الإرجاع.';
  }
  if (receipt?.status === 'executed' || receipt?.status === 'duplicate_noop') {
    if (receipt.exchange_order_id) return `تمت الموافقة على الاستبدال. أُنشئ الطلب البديل ${receipt.exchange_order_id}.`;
    return `تمت تسوية الطلب ${receipt.order_id} بمبلغ ${formatUsd(receipt.amount_cents)}.`;
  }
  if (receipt) return 'طلب مراجع العمليات معلومات إضافية عن هذا المرتجع.';
  if (result.status === 'awaiting_review') return 'طلبك بانتظار قرار مراجع العمليات.';
  if (result.status === 'clarification_limit') return 'بلغت الحد الأقصى لمحاولات الاستيضاح. راجع بيانات الطلب أو تواصل مع الدعم وأرسل رقم الطلب.';
  return arabicReturnReasons.get(result.verdict?.reason_code) ||
    (result.status === 'needs_customer_info' ? 'يلزم تقديم معلومات إضافية لإكمال الطلب.' : 'تمت معالجة الطلب.');
}

function exchangeCompatibilityLabel(note = '') {
  if (language === 'en') return note;
  const [compatibility] = note.split(' · ');
  if (compatibility.startsWith('Compatible with ')) return `متوافق مع ${compatibility.slice(16)}`;
  const shared = compatibility.match(/^Shared (.+) compatibility$/);
  if (shared) return `يتوافق أيضًا مع ${shared[1]}`;
  return 'بديل من نفس فئة المنتج';
}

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
      return localizedProduct(p);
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
      drawerState.showToast(bi('Evidence photo uploaded & triaged.', 'تم رفع صورة الإثبات وفحصها.'), { tone: 'success' });
    }
    window.dispatchEvent(new CustomEvent('sightcart:returns-updated', { detail: { caseId: drawerState.caseId } }));
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    drawerState.errorMsg = err.message || bi('Could not upload evidence photo.', 'تعذّر رفع صورة الإثبات.');
  } finally {
    drawerState.uploadingPhoto = false;
    renderDrawer();
  }
}

async function submitReturnTurn() {
  const item = getSelectedOrderItem();
  if (!drawerState.orderId || !item || drawerState.submitting) return;
  if (drawerState.action === 'exchange' && !drawerState.exchangeProductId) {
    drawerState.errorMsg = bi('Select an in-stock Smart Exchange replacement item first.', 'اختر أولًا منتجًا بديلًا متوفرًا في المخزون.');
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
          ? bi('Return escalated for Ops Reviewer approval.', 'أُحيل طلب الإرجاع إلى مراجع العمليات للموافقة.')
          : bi('Return workflow updated.', 'تم تحديث طلب الإرجاع.'),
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
    drawerState.errorMsg = err.message || bi('Could not submit return request.', 'تعذّر إرسال طلب الإرجاع.');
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
  closeBtn.setAttribute('aria-label', bi('Close guided return drawer', 'إغلاق نافذة الإرجاع'));
  closeBtn.addEventListener('click', () => closeModalDialog(dialog));
  header.appendChild(closeBtn);

  const title = el('h1', 'returns-header__title', bi('Guided Return & Smart Exchange', 'الإرجاع خطوة بخطوة والاستبدال الذكي'));
  title.id = 'returns-dialog-title';
  header.appendChild(title);

  const ctxBar = el('div', 'copilot-context-bar');
  const ver = drawerState.order?.policy_version || 'v2.0';
  ctxBar.appendChild(makeBadge(bi(`Order #${drawerState.orderId}`, `الطلب رقم ${drawerState.orderId}`), 'cobalt'));
  ctxBar.appendChild(makeBadge(bi(`Policy ${ver} (locked)`, `السياسة المعتمدة ${ver}`), 'info'));
  ctxBar.appendChild(makeBadge(bi(`Case ${drawerState.caseId}`, `الحالة ${drawerState.caseId}`), 'info'));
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
  lineSec.appendChild(el('h2', 'returns-section__title', bi('1. Select item & return terms', '١. اختر المنتج وشروط الإرجاع')));

  if (orderItems.length === 0) {
    lineSec.appendChild(el('p', 'muted', bi('No order items found.', 'لم يتم العثور على منتجات في هذا الطلب.')));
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
      const titleLine = el('strong', '', prod ? prod.title : bi(`SKU #${oi.product_id}`, `المنتج رقم ${oi.product_id}`));
      const subLine = el(
        'span',
        'table-cell-sub',
        bi(`${oi.collection} · ${formatUsd(oi.unit_price_cents)} · ${avail} available`, `${collectionLabel(oi.collection, oi.collection)} · ${formatUsd(oi.unit_price_cents)} · الكمية المتاحة ${numberFormat.format(avail)}`)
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
        const qtyLbl = el('label', 'field__label', bi('Quantity', 'الكمية'));
        qtyLbl.htmlFor = 'returns-qty-select';
        const qtySel = document.createElement('select');
        qtySel.id = 'returns-qty-select';
        qtySel.className = 'field__select';
        for (let q = 1; q <= availSelected; q += 1) {
          const opt = document.createElement('option');
          opt.value = String(q);
          opt.textContent = bi(`${q} unit${q > 1 ? 's' : ''}`, numberFormat.format(q));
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
    const actLbl = el('label', 'field__label', bi('Action', 'الإجراء'));
    actLbl.htmlFor = 'returns-action-select';
    const actSel = document.createElement('select');
    actSel.id = 'returns-action-select';
    actSel.className = 'field__select';
    for (const [val, label] of [
      ['return', bi('Cash refund', 'استرداد نقدي')],
      ['exchange', bi('Smart Exchange (0% fee)', 'استبدال ذكي (دون رسوم)')],
      ['refund_compensation', bi('Courtesy store credit', 'رصيد تعويضي في المتجر')],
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
    const rsnLbl = el('label', 'field__label', bi('Reason', 'السبب'));
    rsnLbl.htmlFor = 'returns-reason-select';
    const rsnSel = document.createElement('select');
    rsnSel.id = 'returns-reason-select';
    rsnSel.className = 'field__select';
    for (const [val, label] of [
      ['changed_mind', bi('Changed mind / style fit', 'تغيير الرأي أو عدم ملاءمة التصميم')],
      ['defective', bi('Defective (photo required)', 'المنتج معيب (يلزم إرفاق صورة)')],
      ['damaged_in_transit', bi('Damaged in transit (photo required)', 'تضرّر أثناء الشحن (يلزم إرفاق صورة)')],
      ['wrong_size', bi('Size / compatibility mismatch', 'المقاس غير مناسب أو المنتج غير متوافق')],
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
    openedRow.append(openedBox, el('span', '', bi('Item packaging has been opened', 'تم فتح عبوة المنتج')));
    lineSec.appendChild(openedRow);
  }
  content.appendChild(lineSec);

  // 2. Smart Exchange vs Cash Refund comparison cards
  const exchSec = el('section', 'returns-section');
  exchSec.appendChild(el('h2', 'returns-section__title', bi('2. Smart Exchange vs Cash Refund', '٢. مقارنة الاستبدال الذكي والاسترداد النقدي')));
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
        ? bi(
          `Cash refund estimate: ${formatUsd(cashNet)} (after 10% ${formatUsd(cashFee)} v2.0 open-box fee). Choosing Smart Exchange waives this fee to $0.00.`,
          `الاسترداد النقدي المقدّر ${formatUsd(cashNet)} بعد خصم رسوم فتح العبوة بنسبة ١٠٪ (${formatUsd(cashFee)}) وفق سياسة v2.0. اختيار الاستبدال الذكي يعفيك من هذه الرسوم.`
        )
        : bi(`Cash refund estimate: ${formatUsd(cashNet)} (${ver} · $0.00 restocking fee).`, `الاسترداد النقدي المقدّر ${formatUsd(cashNet)} · السياسة ${ver} · دون رسوم إعادة تخزين.`)
    );
    exchSec.appendChild(cashSummary);
  }

  if (drawerState.exchangeLoading) {
    exchSec.appendChild(el('p', 'muted', bi('Ranking in-stock Smart Exchange options via PairRankers.similar…', 'جارٍ ترتيب البدائل المتوفرة للاستبدال الذكي…')));
  } else if (drawerState.exchangeOptions.length === 0) {
    exchSec.appendChild(el('p', 'muted', bi('No in-stock Smart Exchange substitutes matched within [0.5x, 1.35x] price range.', 'لا توجد بدائل متوفرة يتراوح سعرها بين ٥٠٪ و١٣٥٪ من سعر المنتج.')));
  } else {
    const exList = el('div', 'returns-exchange-list');
    for (const option of drawerState.exchangeOptions) {
      const opt = localizedProduct(option);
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
          ? bi('Even swap ($0.00)', 'استبدال دون فرق في السعر')
          : opt.net_delta_cents > 0
            ? bi(`+${formatUsd(opt.net_delta_cents)} difference`, `فرق السعر +${formatUsd(opt.net_delta_cents)}`)
            : bi(`${formatUsd(opt.net_delta_cents)} difference`, `فرق السعر ${formatUsd(opt.net_delta_cents)}`);
      info.appendChild(
        el('span', 'returns-exchange-card__meta', bi(`${opt.stock} in stock · ${deltaLabel} · ${opt.compatibility_note}`, `المتوفر ${numberFormat.format(opt.stock)} · ${deltaLabel} · ${exchangeCompatibilityLabel(opt.compatibility_note)}`))
      );
      if (opt.fee_waived_cents > 0) {
        info.appendChild(makeBadge(bi(`Saves ${formatUsd(opt.fee_waived_cents)} open-box fee`, `إعفاء من رسوم فتح العبوة بقيمة ${formatUsd(opt.fee_waived_cents)}`), 'success'));
      }
      const pickBtn = el('button', isSel ? 'btn btn--cobalt btn--sm' : 'btn btn--outline btn--sm', isSel ? bi('Selected', 'محدّد') : bi('Choose exchange', 'اختر هذا البديل'));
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
  evSec.appendChild(el('h2', 'returns-section__title', bi('3. Condition / defect photo (SigLIP 2 Triage)', '٣. صورة حالة المنتج أو العيب (فحص SigLIP 2)')));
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
    drawerState.uploadingPhoto ? bi('Uploading & verifying…', 'جارٍ الرفع والفحص…') : bi('Upload condition photo (<= 8 MiB)', 'ارفع صورة لحالة المنتج (حتى ٨ ميبيبايت)')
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
    triageBox.appendChild(el('strong', '', bi(`SigLIP 2 Triage: ${tr.status}`, `نتيجة فحص SigLIP 2: ${returnReasonLabel(tr.status)}`)));
    const cosText =
      tr.purchased_sku_cosine != null
        ? bi(
          `Purchased SKU cosine: ${Number(tr.purchased_sku_cosine).toFixed(3)} · Top-1: #${tr.top1_product_id} (${Number(tr.top1_cosine).toFixed(3)})`,
          `درجة التشابه مع المنتج المشترى: ${Number(tr.purchased_sku_cosine).toFixed(3)} · أقرب منتج: ${tr.top1_product_id} (${Number(tr.top1_cosine).toFixed(3)})`
        )
        : bi('Vision encoder unavailable in offline mode — escalated for human Ops verification.', 'الفحص الآلي للصور غير متاح في وضع عدم الاتصال. ستراجع العمليات الصورة يدويًا.');
    triageBox.appendChild(el('span', 'mono', cosText));
    if (tr.notes && language === 'en') triageBox.appendChild(el('span', '', tr.notes));
    if (language === 'ar' && tr.exact_catalog_photo_id != null) {
      triageBox.appendChild(el('span', '', `تطابق الصورة صورة المنتج رقم ${tr.exact_catalog_photo_id} في الكتالوج. ستُراجع الحالة يدويًا.`));
    }
    evSec.appendChild(triageBox);
  }
  content.appendChild(evSec);

  // 4. Customer note & submit
  const noteSec = el('section', 'returns-section');
  const noteLbl = el('label', 'field__label', bi('Return note (PII redacted by SecurityGate)', 'ملاحظة الإرجاع (تحجب بوابة الأمان البيانات الشخصية)'));
  noteLbl.htmlFor = 'returns-note-input';
  const noteInput = document.createElement('textarea');
  noteInput.id = 'returns-note-input';
  noteInput.className = 'field__input field__textarea';
  noteInput.rows = 2;
  noteInput.dir = 'auto';
  noteInput.placeholder = bi('Optional note about condition or replacement preference…', 'ملاحظة اختيارية عن حالة المنتج أو البديل المفضّل…');
  noteInput.value = drawerState.note;
  noteInput.addEventListener('input', () => {
    drawerState.note = noteInput.value;
  });

  const submitBtn = el(
    'button',
    'btn btn--cobalt btn--block',
    drawerState.submitting ? bi('Submitting return…', 'جارٍ إرسال طلب الإرجاع…') : bi('Submit return / exchange request', 'إرسال طلب الإرجاع أو الاستبدال')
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
      el('strong', 'mono', bi(`Case ${res.case_id}`, `الحالة ${res.case_id}`)),
      makeBadge(statusLabel(res.status), res.status === 'completed' ? 'success' : 'warn')
    );
    statusCard.appendChild(top);
    statusCard.appendChild(el('p', '', formatReturnReply(res)));
    if (res.security && res.security.redaction_count > 0) {
      statusCard.appendChild(
        makeBadge(bi(`SecurityGate redacted ${res.security.redaction_count} PII item(s)`, `عدد البيانات الشخصية التي حجبتها بوابة الأمان: ${numberFormat.format(res.security.redaction_count)}`), 'info')
      );
    }
    if (res.verdict && Array.isArray(res.verdict.triggered_rules)) {
      statusCard.appendChild(
        el('span', 'table-cell-sub mono', bi(`Rules: ${res.verdict.triggered_rules.join(', ')}`, `القواعد المطبّقة: ${res.verdict.triggered_rules.map(returnReasonLabel).join('، ')}`))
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
