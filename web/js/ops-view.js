/**
 * Merchant Operations Console (?view=ops)
 * - ops_reviewer RBAC gated (403 on API for customer role)
 * - Pending HITL queue + side-by-side Purchased SKU vs Protected Evidence comparison
 * - Approve / Override Amount / Reject controls + Receive (Sellable / Defective / Damaged)
 * - Container-query responsive Refund Ledger & Damaged Stock quarantine tables
 * - Sandbox Reload Runtime button proving durable SqliteSaver checkpoint survival
 * - Strict DOM rendering via createElement and textContent only (no HTML string injection)
 */

import { apiFetch } from '/assets/js/api.js';
import { getSessionState } from '/assets/js/session.js';

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function formatUsd(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? USD.format(n / 100) : '—';
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  } catch (_err) {
    return d.toLocaleString();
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
      el('p', 'order-banner__overline', 'Merchant Operations'),
      el('h1', 'editorial-title', 'Operations reviewer access required.'),
      el(
        'p',
        'muted',
        'Sign in as an operations reviewer (such as ops@sightcart.demo in demo mode) to inspect HITL return reviews, SigLIP 2 evidence comparisons, and damaged-stock quarantine.'
      )
    );
    const acts = el('div', 'empty-state__actions');
    const signBtn = el('button', 'btn btn--cobalt', 'Sign in / Switch persona');
    signBtn.type = 'button';
    signBtn.addEventListener('click', () => {
      if (typeof ctx.openAuthDialog === 'function') {
        ctx.openAuthDialog('signin');
      }
    });
    const backLink = el('a', 'btn btn--outline', 'Back to catalog');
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
      errorMsg = err.message || 'Could not load operations console.';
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
          ctx.showToast('Enter a valid non-negative dollar override amount.', { tone: 'error' });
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
          `Case ${caseItem.case_id}: ${res?.receipt?.status || decision}.`,
          { tone: 'success' }
        );
      }
      busyKey = '';
      await refreshOps();
    } catch (err) {
      busyKey = '';
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(err.message || 'Could not submit decision.', { tone: 'error' });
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
            ? `Case ${caseItem.case_id}: returned item restocked as sellable.`
            : `Case ${caseItem.case_id}: quarantined to damaged_stock (${disposition}).`,
          { tone: 'success' }
        );
      }
      busyKey = '';
      await refreshOps();
    } catch (err) {
      busyKey = '';
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(err.message || 'Could not confirm receipt.', { tone: 'error' });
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
        ctx.showToast('Returns LangGraph runtime reloaded from SqliteSaver checkpoints.', { tone: 'success' });
      }
      busyKey = '';
      await refreshOps();
    } catch (err) {
      busyKey = '';
      if (typeof ctx.showToast === 'function') {
        ctx.showToast(err.message || 'Could not reload runtime.', { tone: 'error' });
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
      el('p', 'order-banner__overline', `Merchant Operations · ${session.user?.email || 'ops_reviewer'}`),
      el('h1', 'editorial-title', 'HITL Returns & Quarantine Console.')
    );
    const hActs = el('div', 'ops-header__actions');
    const refreshBtn = el('button', 'btn btn--outline btn--sm', 'Refresh queue');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => refreshOps());
    const reloadBtn = el(
      'button',
      'btn btn--navy btn--sm',
      busyKey === 'reload-runtime' ? 'Reloading…' : 'Reload Runtime'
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
      ['Pending HITL review', String(pendingHitl.length)],
      ['Awaiting warehouse receipt', String(awaitingRcv.length)],
      ['Settled ledger entries', String(ledger.length)],
      ['Quarantined SKUs', String(damagedStock.length)],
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
      box.append(el('div', 'loading-bar'), el('p', 'muted', 'Loading operations queue…'));
      wrap.appendChild(box);
      root.appendChild(wrap);
      return;
    }

    // Queue section
    const qHead = el('div', 'section-header');
    qHead.appendChild(el('h2', 'section-title', 'Active HITL Review & Warehouse Receipt Queue'));
    wrap.appendChild(qHead);

    if (queue.length === 0) {
      const empty = el('div', 'empty-state');
      empty.append(
        el('h3', 'empty-state__title', 'Operations queue is clear'),
        el('p', 'empty-state__desc', 'New high-value returns, goodwill exceptions, or spoofed/mismatched evidence cases appear here automatically.')
      );
      wrap.appendChild(empty);
    } else {
      const qList = el('div', 'ops-queue-list');
      for (const item of queue) {
        const card = el('article', 'ops-case-card');
        const top = el('div', 'ops-case-card__top');
        const titleBlock = el('div', '');
        titleBlock.append(
          el('strong', 'mono', `Case ${item.case_id} · Order ${item.order_id}`),
          el(
            'div',
            'table-cell-sub',
            `${item.customer_name || item.user_id} (${item.customer_email || ''}) · 90d returns: ${item.prior_returns_90d || 0}`
          )
        );
        const badges = el('div', 'ops-case-card__badges');
        badges.appendChild(makeBadge(`Policy ${item.policy_version}`, 'info'));
        badges.appendChild(makeBadge(item.action, 'cobalt'));
        badges.appendChild(
          makeBadge(item.status, item.status === 'needs_human_review' ? 'warn' : 'success')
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
            `Reason: ${item.reason || 'n/a'} · Opened: ${item.opened ? 'Yes' : 'No'} · Eligible settlement: ${formatUsd(eligibleCents)}` +
              (feeCents > 0 ? ` (10% fee ${formatUsd(feeCents)})` : '') +
              (waivedCents > 0 ? ` (Smart Exchange waived ${formatUsd(waivedCents)})` : '')
          )
        );

        // Side-by-side Purchased SKU vs Protected Uploaded Evidence
        const compare = el('div', 'ops-compare-grid');
        const skuBox = el('div', 'ops-compare-box');
        if (item.purchased_sku) {
          const skuImg = document.createElement('img');
          skuImg.className = 'ops-compare-box__img';
          skuImg.src = item.purchased_sku.image || `/catalog-images/${item.purchased_sku.product_id}.webp`;
          skuImg.alt = item.purchased_sku.title;
          skuBox.appendChild(skuImg);
        }
        const skuMeta = el('div', 'ops-compare-box__meta');
        skuMeta.append(
          el('strong', '', 'Purchased Catalog SKU'),
          el('span', '', item.purchased_sku ? item.purchased_sku.title : 'Catalog SKU'),
          item.exchange_sku
            ? el('span', 'muted', `Exchange target: ${item.exchange_sku.title} (${item.exchange_sku.stock} in stock)`)
            : el('span', 'muted', `Order item action: ${item.action}`)
        );
        skuBox.appendChild(skuMeta);
        compare.appendChild(skuBox);

        const evBox = el('div', 'ops-compare-box');
        const latestEv = Array.isArray(item.evidence) && item.evidence[0] ? item.evidence[0] : null;
        if (latestEv) {
          const evImg = document.createElement('img');
          evImg.className = 'ops-compare-box__img';
          evImg.src = `/api/returns/cases/${encodeURIComponent(item.case_id)}/evidence/${encodeURIComponent(latestEv.evidence_id)}`;
          evImg.alt = `Uploaded evidence for case ${item.case_id}`;
          evBox.appendChild(evImg);
          const evMeta = el('div', 'ops-compare-box__meta');
          evMeta.append(
            el('strong', '', `Evidence (${latestEv.triage_status})`),
            el(
              'span',
              'mono',
              latestEv.purchased_sku_cosine != null
                ? `SKU cos: ${Number(latestEv.purchased_sku_cosine).toFixed(3)} · Top1 #${latestEv.top1_product_id} (${Number(latestEv.top1_cosine).toFixed(3)})`
                : 'Vision cosines unavailable (offline mode)'
            ),
            latestEv.exact_catalog_photo_id != null
              ? makeBadge(`Spoof alert: matches catalog #${latestEv.exact_catalog_photo_id}`, 'danger')
              : makeBadge('Unique customer upload', 'success')
          );
          evBox.appendChild(evMeta);
        } else {
          const evMeta = el('div', 'ops-compare-box__meta');
          evMeta.append(
            el('strong', '', 'Uploaded Evidence'),
            el('span', 'muted', 'No photo evidence attached to this case.')
          );
          evBox.appendChild(evMeta);
        }
        compare.appendChild(evBox);
        card.appendChild(compare);

        if (item.status === 'needs_human_review') {
          const decBar = el('div', 'ops-decision-bar');
          const notesF = el('div', 'field');
          const nLbl = el('label', 'field__label', 'Reviewer notes');
          nLbl.htmlFor = `ops-notes-${item.case_id}`;
          const nInp = document.createElement('input');
          nInp.id = `ops-notes-${item.case_id}`;
          nInp.type = 'text';
          nInp.className = 'field__input';
          nInp.placeholder = 'Inspection notes…';
          notesF.append(nLbl, nInp);

          const ovF = el('div', 'field');
          const ovLbl = el('label', 'field__label', 'Override ($ optional)');
          ovLbl.htmlFor = `ops-ov-${item.case_id}`;
          const ovInp = document.createElement('input');
          ovInp.id = `ops-ov-${item.case_id}`;
          ovInp.type = 'number';
          ovInp.step = '0.01';
          ovInp.min = '0';
          ovInp.className = 'field__input';
          ovInp.placeholder = 'e.g. 120.00';
          ovF.append(ovLbl, ovInp);

          const btns = el('div', 'ops-decision-bar__btns');
          const isBusy = busyKey === item.case_id;
          const appBtn = el('button', 'btn btn--cobalt btn--sm', 'Approve');
          appBtn.type = 'button';
          appBtn.disabled = isBusy;
          appBtn.addEventListener('click', () => runDecision(item, 'approve', ovInp.value, nInp.value));

          const rejBtn = el('button', 'btn btn--danger-outline btn--sm', 'Reject');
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
            rcvBar.appendChild(makeBadge(`Received: ${item.receipt_disposition}`, 'success'));
          } else {
            const isBusy = busyKey === `rcv-${item.case_id}`;
            const btns = el('div', 'ops-decision-bar__btns');
            for (const [disp, lbl, cls] of [
              ['sellable', 'Mark Received: Sellable (Restock)', 'btn btn--cobalt btn--sm'],
              ['defective', 'Mark Received: Defective (Quarantine)', 'btn btn--outline btn--sm'],
              ['damaged_in_transit', 'Mark Received: Damaged in Transit', 'btn btn--danger-outline btn--sm'],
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
    const ledTitle = el('h2', 'section-title', 'Refund & Exchange Ledger');
    ledTitle.id = 'ops-ledger-caption';
    ledCol.appendChild(ledTitle);
    const ledWrap = el('div', 'table-wrapper');
    ledWrap.tabIndex = 0;
    ledWrap.setAttribute('role', 'region');
    ledWrap.setAttribute('aria-labelledby', 'ops-ledger-caption');
    const ledTable = el('table', 'platform-table');
    const lThead = document.createElement('thead');
    const lHr = document.createElement('tr');
    for (const h of ['Order / Proposal', 'Kind', 'Amount', 'Fee', 'Created']) {
      lHr.appendChild(el('th', '', h));
    }
    lThead.appendChild(lHr);
    ledTable.appendChild(lThead);
    const lTbody = document.createElement('tbody');
    if (ledger.length === 0) {
      const tr = document.createElement('tr');
      const td = el('td', 'muted', 'No settlement ledger entries recorded yet.');
      td.colSpan = 5;
      tr.appendChild(td);
      lTbody.appendChild(tr);
    } else {
      for (const row of ledger) {
        const tr = document.createElement('tr');
        const th = el('th', 'mono', row.order_id);
        th.scope = 'row';
        th.appendChild(el('div', 'table-cell-sub mono', String(row.proposal_id || '').slice(0, 14)));
        const tdKind = el('td', '', row.settlement_kind);
        tdKind.dataset.label = 'Kind';
        const tdAmt = el('td', 'mono', formatUsd(row.amount_cents));
        tdAmt.dataset.label = 'Amount';
        const tdFee = el('td', 'mono', formatUsd(row.fee_cents));
        tdFee.dataset.label = 'Fee';
        const tdDt = el('td', '', formatDate(row.created_at));
        tdDt.dataset.label = 'Created';
        tr.append(th, tdKind, tdAmt, tdFee, tdDt);
        lTbody.appendChild(tr);
      }
    }
    ledTable.appendChild(lTbody);
    ledWrap.appendChild(ledTable);
    ledCol.appendChild(ledWrap);

    const dmgCol = el('section', '');
    const dmgTitle = el('h2', 'section-title', 'Damaged Stock Quarantine');
    dmgTitle.id = 'ops-damaged-caption';
    dmgCol.appendChild(dmgTitle);
    const dmgWrap = el('div', 'table-wrapper');
    dmgWrap.tabIndex = 0;
    dmgWrap.setAttribute('role', 'region');
    dmgWrap.setAttribute('aria-labelledby', 'ops-damaged-caption');
    const dmgTable = el('table', 'platform-table');
    const dThead = document.createElement('thead');
    const dHr = document.createElement('tr');
    for (const h of ['SKU', 'Quarantined Qty', 'Updated']) {
      dHr.appendChild(el('th', '', h));
    }
    dThead.appendChild(dHr);
    dmgTable.appendChild(dThead);
    const dTbody = document.createElement('tbody');
    if (damagedStock.length === 0) {
      const tr = document.createElement('tr');
      const td = el('td', 'muted', 'No quarantined units.');
      td.colSpan = 3;
      tr.appendChild(td);
      dTbody.appendChild(tr);
    } else {
      for (const row of damagedStock) {
        const tr = document.createElement('tr');
        const th = el('th', '', row.title || `SKU #${row.product_id}`);
        th.scope = 'row';
        const tdQty = el('td', 'mono', String(row.qty));
        tdQty.dataset.label = 'Quarantined Qty';
        const tdUp = el('td', '', formatDate(row.updated_at));
        tdUp.dataset.label = 'Updated';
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
