/**
 * Merchant Operations Console (?view=ops)
 * - ops_reviewer RBAC gated (403 on API for customer role)
 * - Pending HITL queue + side-by-side Purchased SKU vs Protected Evidence comparison
 * - Approve / Override Amount / Reject controls + Receive (Sellable / Defective / Damaged)
 * - Container-query responsive Refund Ledger & Damaged Stock quarantine tables
 * - Sandbox Reload Runtime button proving durable SqliteSaver checkpoint survival
 * - Strict DOM rendering via createElement and textContent only (no HTML string injection)
 */

import { bi, locale, localizedProduct, statusLabel } from '/assets/js/i18n.js';
import { returnReasonLabel } from '/assets/js/returns-drawer.js';
import { apiFetch } from '/assets/js/api.js';
import { getSessionState } from '/assets/js/session.js';

const numberFormat = new Intl.NumberFormat(locale);
const arabicSettlementKinds = {
  pre_shipment_refund: 'استرداد قبل الشحن',
  post_delivery_refund: 'استرداد بعد التوصيل',
  courtesy_credit: 'رصيد تعويضي',
  exchange: 'استبدال',
};
const USD = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });

function formatUsd(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? USD.format(n / 100) : '—';
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  } catch (_err) {
    return d.toLocaleString(locale);
  }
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

export function mountOpsView(root, ctx = {}) {
  const controller = new AbortController();
  const { signal } = controller;

  let loading = true;
  let errorMsg = '';
  let queue = [];
  let ledger = [];
  let damagedStock = [];
  let busyKey = '';

  function renderAccessDenied() {
    root.replaceChildren();
    const wrap = el('div', 'container view-stack');
    const card = el('section', 'ops-shell-card');
    card.append(
      el('p', 'order-banner__overline', bi('Merchant Operations', 'عمليات التاجر')),
      el('h1', 'editorial-title', bi('Operations reviewer access required.', 'يلزم تسجيل الدخول بحساب مراجع العمليات')),
      el(
        'p',
        'muted',
        bi('Sign in as an operations reviewer (such as ops@sightcart.demo in demo mode) to inspect HITL return reviews, SigLIP 2 evidence comparisons, and damaged-stock quarantine.', 'سجّل الدخول بحساب مراجع العمليات، مثل ops@sightcart.demo في الوضع التجريبي، للاطّلاع على المرتجعات التي تتطلب مراجعة بشرية ومقارنات صور الإثبات عبر SigLIP 2 والمخزون المعزول.')
      )
    );
    const acts = el('div', 'empty-state__actions');
    const signBtn = el('button', 'btn btn--cobalt', bi('Sign in / Switch persona', 'تسجيل الدخول أو تبديل الحساب'));
    signBtn.type = 'button';
    signBtn.addEventListener('click', () => {
      if (typeof ctx.openAuthDialog === 'function') {
        ctx.openAuthDialog('signin');
      }
    });
    const backLink = el('a', 'btn btn--outline', bi('Back to catalog', 'العودة إلى الكتالوج'));
    backLink.href = '/';
    acts.append(signBtn, backLink);
    card.appendChild(acts);
    wrap.appendChild(card);
    root.appendChild(wrap);
  }

  async function refreshOps() {
    const session = getSessionState();
    if (!session.authenticated || session.role !== 'ops_reviewer') {
      loading = false;
      renderAccessDenied();
      return;
    }
    loading = true;
    errorMsg = '';
    renderConsole();
    try {
      const [qData, lData, dData] = await Promise.all([
        apiFetch('/api/ops/queue', { method: 'GET', signal }),
        apiFetch('/api/ops/ledger', { method: 'GET', signal }),
        apiFetch('/api/ops/damaged-stock', { method: 'GET', signal }),
      ]);
      if (signal.aborted) return;
      queue = Array.isArray(qData?.queue) ? qData.queue : [];
      ledger = Array.isArray(lData?.refund_ledger) ? lData.refund_ledger : [];
      damagedStock = Array.isArray(dData?.damaged_stock) ? dData.damaged_stock : [];
      loading = false;
      renderConsole();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      loading = false;
      errorMsg = err.message || bi('Could not load operations console.', 'تعذّر تحميل لوحة العمليات.');
      renderConsole();
    }
  }

  async function runDecision(caseItem, decision, overrideDollarsRaw, notes) {
    const proposalId = caseItem.active_proposal_id;
    if (!proposalId) return;

    let overrideCents = null;
    if (overrideDollarsRaw && String(overrideDollarsRaw).trim() !== '') {
      const parsed = Number(overrideDollarsRaw);
      if (!Number.isFinite(parsed) || parsed < 0) {
        if (typeof ctx.showToast === 'function') {
          ctx.showToast(bi('Enter a valid non-negative dollar override amount.', 'أدخل مبلغًا بديلًا صالحًا بالدولار، يساوي صفرًا أو يزيد عليه.'), { tone: 'error' });
        }
        return;
      }
      overrideCents = Math.round(parsed * 100);
    }

    busyKey = caseItem.case_id;
    renderConsole();
    try {
      const res = await apiFetch(`/api/ops/cases/${encodeURIComponent(caseItem.case_id)}/decision`, {
        method: 'POST',
        json: {
          proposal_id: proposalId,
          decision,
          override_amount_cents: overrideCents,
          notes: notes || '',
        },
        signal,
      });
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(
          bi(`Case ${caseItem.case_id}: ${res?.receipt?.status || decision}.`, `الحالة ${caseItem.case_id}: ${res?.receipt?.status ? statusLabel(res.receipt.status) : decision === 'approve' ? 'تمت الموافقة' : 'تم الرفض'}.`),
          { tone: 'success' }
        );
      }
      busyKey = '';
      await refreshOps();
    } catch (err) {
      busyKey = '';
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(err.message || bi('Could not submit decision.', 'تعذّر إرسال القرار.'), { tone: 'error' });
      }
      renderConsole();
    }
  }

  async function runReceive(caseItem, disposition) {
    busyKey = `rcv-${caseItem.case_id}`;
    renderConsole();
    try {
      await apiFetch(`/api/ops/cases/${encodeURIComponent(caseItem.case_id)}/receive`, {
        method: 'POST',
        json: { disposition },
        signal,
      });
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(
          disposition === 'sellable'
            ? bi(`Case ${caseItem.case_id}: returned item restocked as sellable.`, `الحالة ${caseItem.case_id}: أُعيد المنتج الصالح للبيع إلى المخزون.`)
            : bi(`Case ${caseItem.case_id}: quarantined to damaged_stock (${disposition}).`, `الحالة ${caseItem.case_id}: عُزل المنتج التالف (${statusLabel(disposition)}).`),
          { tone: 'success' }
        );
      }
      busyKey = '';
      await refreshOps();
    } catch (err) {
      busyKey = '';
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(err.message || bi('Could not confirm receipt.', 'تعذّر تأكيد الاستلام.'), { tone: 'error' });
      }
      renderConsole();
    }
  }

  async function reloadRuntime() {
    busyKey = 'reload-runtime';
    renderConsole();
    try {
      await apiFetch('/api/ops/runtime/reload', { method: 'POST', signal });
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(bi('Returns LangGraph runtime reloaded from SqliteSaver checkpoints.', 'أُعيد تحميل نظام الإرجاع من نقاط الحفظ.'), { tone: 'success' });
      }
      busyKey = '';
      await refreshOps();
    } catch (err) {
      busyKey = '';
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(err.message || bi('Could not reload runtime.', 'تعذّرت إعادة تحميل نظام الإرجاع.'), { tone: 'error' });
      }
      renderConsole();
    }
  }

  function renderConsole() {
    const session = getSessionState();
    if (!session.authenticated || session.role !== 'ops_reviewer') {
      renderAccessDenied();
      return;
    }

    root.replaceChildren();
    const wrap = el('div', 'container view-stack');

    const header = el('section', 'ops-header');
    const hLeft = el('div', '');
    hLeft.append(
      el('p', 'order-banner__overline', bi(`Merchant Operations · ${session.user?.email || 'ops_reviewer'}`, `عمليات التاجر · ${session.user?.email || statusLabel('ops_reviewer')}`)),
      el('h1', 'editorial-title', bi('HITL Returns & Quarantine Console.', 'لوحة مراجعة المرتجعات والمخزون المعزول'))
    );
    const hActs = el('div', 'ops-header__actions');
    const refreshBtn = el('button', 'btn btn--outline btn--sm', bi('Refresh queue', 'تحديث القائمة'));
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => refreshOps());
    const reloadBtn = el(
      'button',
      'btn btn--navy btn--sm',
      busyKey === 'reload-runtime' ? bi('Reloading…', 'جارٍ إعادة التحميل…') : bi('Reload Runtime', 'إعادة تحميل نظام الإرجاع')
    );
    reloadBtn.type = 'button';
    reloadBtn.disabled = busyKey === 'reload-runtime';
    reloadBtn.addEventListener('click', () => reloadRuntime());
    hActs.append(refreshBtn, reloadBtn);
    header.append(hLeft, hActs);
    wrap.appendChild(header);

    const pendingHitl = queue.filter((q) => q.status === 'needs_human_review');
    const awaitingRcv = queue.filter(
      (q) => q.status === 'approved' && (!q.receipt_disposition || q.receipt_disposition === 'pending')
    );
    const stats = el('div', 'ops-stats-grid');
    for (const [label, val] of [
      [bi('Pending HITL review', 'تنتظر المراجعة البشرية'), numberFormat.format(pendingHitl.length)],
      [bi('Awaiting warehouse receipt', 'تنتظر استلام المستودع'), numberFormat.format(awaitingRcv.length)],
      [bi('Settled ledger entries', 'تسويات مسجّلة'), numberFormat.format(ledger.length)],
      [bi('Quarantined SKUs', 'منتجات معزولة'), numberFormat.format(damagedStock.length)],
    ]) {
      const sc = el('div', 'profile-stat-card');
      sc.append(
        el('span', 'profile-stat-card__label', label),
        el('strong', 'profile-stat-card__value mono', val)
      );
      stats.appendChild(sc);
    }
    wrap.appendChild(stats);

    if (errorMsg) {
      const alert = el('div', 'alert alert--error');
      alert.setAttribute('role', 'alert');
      alert.appendChild(el('span', '', errorMsg));
      wrap.appendChild(alert);
    }

    if (loading) {
      const box = el('div', 'initial-loading');
      box.setAttribute('role', 'status');
      box.append(el('div', 'loading-bar'), el('p', 'muted', bi('Loading operations queue…', 'جارٍ تحميل قائمة العمليات…')));
      wrap.appendChild(box);
      root.appendChild(wrap);
      return;
    }

    // Queue section
    const qHead = el('div', 'section-header');
    qHead.appendChild(el('h2', 'section-title', bi('Active HITL Review & Warehouse Receipt Queue', 'قائمة المراجعة البشرية واستلام المستودع')));
    wrap.appendChild(qHead);

    if (queue.length === 0) {
      const empty = el('div', 'empty-state');
      empty.append(
        el('h3', 'empty-state__title', bi('Operations queue is clear', 'قائمة العمليات فارغة')),
        el('p', 'empty-state__desc', bi('New high-value returns, goodwill exceptions, or spoofed/mismatched evidence cases appear here automatically.', 'تظهر هنا تلقائيًا المرتجعات مرتفعة القيمة وطلبات الاستثناء والحالات التي تتضمن صور إثبات غير مطابقة أو منسوخة.'))
      );
      wrap.appendChild(empty);
    } else {
      const qList = el('div', 'ops-queue-list');
      for (const item of queue) {
        const card = el('article', 'ops-case-card');
        const top = el('div', 'ops-case-card__top');
        const titleBlock = el('div', '');
        titleBlock.append(
          el('strong', 'mono', bi(`Case ${item.case_id} · Order ${item.order_id}`, `الحالة ${item.case_id} · الطلب ${item.order_id}`)),
          el(
            'div',
            'table-cell-sub',
            bi(
              `${item.customer_name || item.user_id} (${item.customer_email || ''}) · 90d returns: ${item.prior_returns_90d || 0}`,
              `${item.customer_name || item.user_id} (${item.customer_email || ''}) · المرتجعات خلال ٩٠ يومًا: ${numberFormat.format(item.prior_returns_90d || 0)}`
            )
          )
        );
        const badges = el('div', 'ops-case-card__badges');
        badges.appendChild(makeBadge(bi(`Policy ${item.policy_version}`, `السياسة ${item.policy_version}`), 'info'));
        badges.appendChild(makeBadge(statusLabel(item.action), 'cobalt'));
        badges.appendChild(
          makeBadge(statusLabel(item.status), item.status === 'needs_human_review' ? 'warn' : 'success')
        );
        top.append(titleBlock, badges);
        card.appendChild(top);

        const prop = item.active_proposal || {};
        const eligibleCents = Number(prop.eligible_amount_cents || 0);
        const feeCents = Number(prop.fee_cents || 0);
        const waivedCents = Number(prop.fee_waived_cents || 0);
        card.appendChild(
          el(
            'p',
            'profile-card__line',
            bi(
              `Reason: ${item.reason || 'n/a'} · Opened: ${item.opened ? 'Yes' : 'No'} · Eligible settlement: ${formatUsd(eligibleCents)}`,
              `السبب: ${item.reason ? returnReasonLabel(item.reason) : 'غير محدّد'} · فُتحت العبوة: ${item.opened ? 'نعم' : 'لا'} · مبلغ التسوية المؤهّل: ${formatUsd(eligibleCents)}`
            ) +
              (feeCents > 0 ? bi(` (10% fee ${formatUsd(feeCents)})`, ` (رسوم ١٠٪: ${formatUsd(feeCents)})`) : '') +
              (waivedCents > 0 ? bi(` (Smart Exchange waived ${formatUsd(waivedCents)})`, ` (إعفاء بالاستبدال الذكي: ${formatUsd(waivedCents)})`) : '')
          )
        );

        // Side-by-side Purchased SKU vs Protected Uploaded Evidence
        const compare = el('div', 'ops-compare-grid');
        const skuBox = el('div', 'ops-compare-box');
        const purchasedSku = item.purchased_sku && localizedProduct(item.purchased_sku);
        const exchangeSku = item.exchange_sku && localizedProduct(item.exchange_sku);
        if (item.purchased_sku) {
          const skuImg = document.createElement('img');
          skuImg.className = 'ops-compare-box__img';
          skuImg.src = item.purchased_sku.image || `/catalog-images/${item.purchased_sku.product_id}.webp`;
          skuImg.alt = purchasedSku.title;
          skuBox.appendChild(skuImg);
        }
        const skuMeta = el('div', 'ops-compare-box__meta');
        skuMeta.append(
          el('strong', '', bi('Purchased Catalog SKU', 'المنتج الذي تم شراؤه')),
          el('span', '', item.purchased_sku ? purchasedSku.title : bi('Catalog SKU', 'منتج من الكتالوج')),
          item.exchange_sku
            ? el('span', 'muted', bi(`Exchange target: ${exchangeSku.title} (${item.exchange_sku.stock} in stock)`, `المنتج البديل: ${exchangeSku.title} (المتوفر ${numberFormat.format(exchangeSku.stock)})`))
            : el('span', 'muted', bi(`Order item action: ${item.action}`, `الإجراء: ${statusLabel(item.action)}`))
        );
        skuBox.appendChild(skuMeta);
        compare.appendChild(skuBox);

        const evBox = el('div', 'ops-compare-box');
        const latestEv = Array.isArray(item.evidence) && item.evidence[0] ? item.evidence[0] : null;
        if (latestEv) {
          const evImg = document.createElement('img');
          evImg.className = 'ops-compare-box__img';
          evImg.src = `/api/returns/cases/${encodeURIComponent(item.case_id)}/evidence/${encodeURIComponent(latestEv.evidence_id)}`;
          evImg.alt = bi(`Uploaded evidence for case ${item.case_id}`, `صورة الإثبات للحالة ${item.case_id}`);
          evBox.appendChild(evImg);
          const evMeta = el('div', 'ops-compare-box__meta');
          evMeta.append(
            el('strong', '', bi(`Evidence (${latestEv.triage_status})`, `صورة الإثبات (${returnReasonLabel(latestEv.triage_status)})`)),
            el(
              'span',
              'mono',
              latestEv.purchased_sku_cosine != null
                ? bi(
                    `SKU cos: ${Number(latestEv.purchased_sku_cosine).toFixed(3)} · Top1 #${latestEv.top1_product_id} (${Number(latestEv.top1_cosine).toFixed(3)})`,
                    `درجة التشابه مع المنتج المشترى: ${Number(latestEv.purchased_sku_cosine).toFixed(3)} · أقرب منتج: ${latestEv.top1_product_id} (${Number(latestEv.top1_cosine).toFixed(3)})`
                  )
                : bi('Vision cosines unavailable (offline mode)', 'درجات التشابه غير متاحة في وضع عدم الاتصال')
            ),
            latestEv.exact_catalog_photo_id != null
              ? makeBadge(bi(`Spoof alert: matches catalog #${latestEv.exact_catalog_photo_id}`, `تنبيه: الصورة مطابقة لصورة المنتج رقم ${latestEv.exact_catalog_photo_id} في الكتالوج`), 'danger')
              : makeBadge(bi('Unique customer upload', 'صورة فريدة رفعها العميل'), 'success')
          );
          evBox.appendChild(evMeta);
        } else {
          const evMeta = el('div', 'ops-compare-box__meta');
          evMeta.append(
            el('strong', '', bi('Uploaded Evidence', 'صورة الإثبات')),
            el('span', 'muted', bi('No photo evidence attached to this case.', 'لم تُرفق صورة إثبات بهذه الحالة.'))
          );
          evBox.appendChild(evMeta);
        }
        compare.appendChild(evBox);
        card.appendChild(compare);

        if (item.status === 'needs_human_review') {
          const decBar = el('div', 'ops-decision-bar');
          const notesF = el('div', 'field');
          const nLbl = el('label', 'field__label', bi('Reviewer notes', 'ملاحظات المراجع'));
          nLbl.htmlFor = `ops-notes-${item.case_id}`;
          const nInp = document.createElement('input');
          nInp.id = `ops-notes-${item.case_id}`;
          nInp.type = 'text';
          nInp.dir = 'auto';
          nInp.className = 'field__input';
          nInp.placeholder = bi('Inspection notes…', 'ملاحظات الفحص…');
          notesF.append(nLbl, nInp);

          const ovF = el('div', 'field');
          const ovLbl = el('label', 'field__label', bi('Override ($ optional)', 'مبلغ بديل بالدولار (اختياري)'));
          ovLbl.htmlFor = `ops-ov-${item.case_id}`;
          const ovInp = document.createElement('input');
          ovInp.id = `ops-ov-${item.case_id}`;
          ovInp.type = 'number';
          ovInp.step = '0.01';
          ovInp.min = '0';
          ovInp.className = 'field__input';
          ovInp.placeholder = bi('e.g. 120.00', 'مثال: ١٢٠٫٠٠');
          ovF.append(ovLbl, ovInp);

          const btns = el('div', 'ops-decision-bar__btns');
          const isBusy = busyKey === item.case_id;
          const appBtn = el('button', 'btn btn--cobalt btn--sm', bi('Approve', 'موافقة'));
          appBtn.type = 'button';
          appBtn.disabled = isBusy;
          appBtn.addEventListener('click', () => runDecision(item, 'approve', ovInp.value, nInp.value));

          const rejBtn = el('button', 'btn btn--danger-outline btn--sm', bi('Reject', 'رفض'));
          rejBtn.type = 'button';
          rejBtn.disabled = isBusy;
          rejBtn.addEventListener('click', () => runDecision(item, 'reject', '', nInp.value));

          btns.append(appBtn, rejBtn);
          decBar.append(notesF, ovF, btns);
          card.appendChild(decBar);
        } else if (
          item.status === 'approved' &&
          (item.action === 'return' || item.action === 'exchange')
        ) {
          const rcvBar = el('div', 'ops-decision-bar');
          if (item.receipt_disposition && item.receipt_disposition !== 'pending') {
            rcvBar.appendChild(makeBadge(bi(`Received: ${item.receipt_disposition}`, `تم الاستلام: ${statusLabel(item.receipt_disposition)}`), 'success'));
          } else {
            const isBusy = busyKey === `rcv-${item.case_id}`;
            const btns = el('div', 'ops-decision-bar__btns');
            for (const [disp, lbl, cls] of [
              ['sellable', bi('Mark Received: Sellable (Restock)', 'تسجيل الاستلام: صالح للبيع وإعادته إلى المخزون'), 'btn btn--cobalt btn--sm'],
              ['defective', bi('Mark Received: Defective (Quarantine)', 'تسجيل الاستلام: معيب ويُعزل'), 'btn btn--outline btn--sm'],
              ['damaged_in_transit', bi('Mark Received: Damaged in Transit', 'تسجيل الاستلام: تضرّر أثناء الشحن'), 'btn btn--danger-outline btn--sm'],
            ]) {
              const b = el('button', cls, lbl);
              b.type = 'button';
              b.disabled = isBusy;
              b.addEventListener('click', () => runReceive(item, disp));
              btns.appendChild(b);
            }
            rcvBar.appendChild(btns);
          }
          card.appendChild(rcvBar);
        }

        qList.appendChild(card);
      }
      wrap.appendChild(qList);
    }

    // Ledger & Quarantine Tables
    const tablesGrid = el('div', 'ops-tables-grid');

    const ledCol = el('section', '');
    const ledTitle = el('h2', 'section-title', bi('Refund & Exchange Ledger', 'سجل الاسترداد والاستبدال'));
    ledTitle.id = 'ops-ledger-caption';
    ledCol.appendChild(ledTitle);
    const ledWrap = el('div', 'table-wrapper');
    ledWrap.tabIndex = 0;
    ledWrap.setAttribute('role', 'region');
    ledWrap.setAttribute('aria-labelledby', 'ops-ledger-caption');
    const ledTable = el('table', 'platform-table');
    const lThead = document.createElement('thead');
    const lHr = document.createElement('tr');
    for (const h of [bi('Order / Proposal', 'الطلب / المقترح'), bi('Kind', 'النوع'), bi('Amount', 'المبلغ'), bi('Fee', 'الرسوم'), bi('Created', 'تاريخ الإنشاء')]) {
      lHr.appendChild(el('th', '', h));
    }
    lThead.appendChild(lHr);
    ledTable.appendChild(lThead);
    const lTbody = document.createElement('tbody');
    if (ledger.length === 0) {
      const tr = document.createElement('tr');
      const td = el('td', 'muted', bi('No settlement ledger entries recorded yet.', 'لا توجد تسويات مسجّلة حتى الآن.'));
      td.colSpan = 5;
      tr.appendChild(td);
      lTbody.appendChild(tr);
    } else {
      for (const row of ledger) {
        const tr = document.createElement('tr');
        const th = el('th', 'mono', row.order_id);
        th.scope = 'row';
        th.appendChild(el('div', 'table-cell-sub mono', String(row.proposal_id || '').slice(0, 14)));
        const tdKind = el('td', '', bi(row.settlement_kind, arabicSettlementKinds[row.settlement_kind] || statusLabel(row.settlement_kind)));
        tdKind.dataset.label = bi('Kind', 'النوع');
        const tdAmt = el('td', 'mono', formatUsd(row.amount_cents));
        tdAmt.dataset.label = bi('Amount', 'المبلغ');
        const tdFee = el('td', 'mono', formatUsd(row.fee_cents));
        tdFee.dataset.label = bi('Fee', 'الرسوم');
        const tdDt = el('td', '', formatDate(row.created_at));
        tdDt.dataset.label = bi('Created', 'تاريخ الإنشاء');
        tr.append(th, tdKind, tdAmt, tdFee, tdDt);
        lTbody.appendChild(tr);
      }
    }
    ledTable.appendChild(lTbody);
    ledWrap.appendChild(ledTable);
    ledCol.appendChild(ledWrap);

    const dmgCol = el('section', '');
    const dmgTitle = el('h2', 'section-title', bi('Damaged Stock Quarantine', 'المخزون التالف المعزول'));
    dmgTitle.id = 'ops-damaged-caption';
    dmgCol.appendChild(dmgTitle);
    const dmgWrap = el('div', 'table-wrapper');
    dmgWrap.tabIndex = 0;
    dmgWrap.setAttribute('role', 'region');
    dmgWrap.setAttribute('aria-labelledby', 'ops-damaged-caption');
    const dmgTable = el('table', 'platform-table');
    const dThead = document.createElement('thead');
    const dHr = document.createElement('tr');
    for (const h of [bi('SKU', 'رمز المنتج'), bi('Quarantined Qty', 'الكمية المعزولة'), bi('Updated', 'آخر تحديث')]) {
      dHr.appendChild(el('th', '', h));
    }
    dThead.appendChild(dHr);
    dmgTable.appendChild(dThead);
    const dTbody = document.createElement('tbody');
    if (damagedStock.length === 0) {
      const tr = document.createElement('tr');
      const td = el('td', 'muted', bi('No quarantined units.', 'لا توجد وحدات معزولة.'));
      td.colSpan = 3;
      tr.appendChild(td);
      dTbody.appendChild(tr);
    } else {
      for (const row of damagedStock) {
        const tr = document.createElement('tr');
        const th = el('th', '', localizedProduct(row).title || bi(`SKU #${row.product_id}`, `المنتج رقم ${row.product_id}`));
        th.scope = 'row';
        const tdQty = el('td', 'mono', numberFormat.format(row.qty));
        tdQty.dataset.label = bi('Quarantined Qty', 'الكمية المعزولة');
        const tdUp = el('td', '', formatDate(row.updated_at));
        tdUp.dataset.label = bi('Updated', 'آخر تحديث');
        tr.append(th, tdQty, tdUp);
        dTbody.appendChild(tr);
      }
    }
    dmgTable.appendChild(dTbody);
    dmgWrap.appendChild(dmgTable);
    dmgCol.appendChild(dmgWrap);

    tablesGrid.append(ledCol, dmgCol);
    wrap.appendChild(tablesGrid);
    root.appendChild(wrap);
  }

  refreshOps();

  return () => {
    controller.abort();
  };
}
