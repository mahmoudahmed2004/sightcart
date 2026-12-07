/**
 * Customer Profile Hub (?view=profile)
 * Accessible horizontal tabs: Overview & Orders, Shipping Addresses,
 * Payment & Store Credit, and Returns & Support.
 * All dynamic data rendered strictly via DOM nodes + textContent.
 */

import { apiFetch, profileApi } from '/assets/js/api.js';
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

function statusTone(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'paid' || s === 'delivered' || s === 'active' || s === 'approved') return 'success';
  if (s === 'pending' || s === 'needs_human_review') return 'warn';
  if (s === 'cancelled' || s === 'expired' || s === 'rejected') return 'danger';
  return 'info';
}

function makeBadge(label, tone = 'info', withDot = true) {
  const span = el('span', `badge badge--${tone}`);
  if (withDot) {
    const dot = el('span', 'badge__dot');
    dot.setAttribute('aria-hidden', 'true');
    span.appendChild(dot);
  }
  span.appendChild(document.createTextNode(String(label)));
  return span;
}

function dispatchCopilot(detail, showToast) {
  const ev = new CustomEvent('sightcart:open-copilot', {
    bubbles: true,
    cancelable: true,
    detail,
  });
  const notCancelled = window.dispatchEvent(ev);
  if (notCancelled && !window.__sightcartCopilotMounted && typeof showToast === 'function') {
    showToast(
      `Copilot context ready (${detail.orderId ? `Order ${detail.orderId}` : 'Account'}). Copilot drawer activates in Plan 2.`,
      { tone: 'info' }
    );
  }
}

function dispatchReturns(detail, showToast) {
  const ev = new CustomEvent('sightcart:open-returns', {
    bubbles: true,
    cancelable: true,
    detail,
  });
  const notCancelled = window.dispatchEvent(ev);
  if (notCancelled && !window.__sightcartReturnsMounted && typeof showToast === 'function') {
    showToast(
      `Return workflow queued for order ${detail.orderId}. Guided Return Drawer activates in Plan 3.`,
      { tone: 'info' }
    );
  }
}

function setupAccessibleTabs(tablist, tabs, panels, onSelect) {
  function selectTab(targetTab, { focus = false } = {}) {
    const nextId = targetTab.dataset.tab;
    for (const tab of tabs) {
      const selected = tab === targetTab;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
    }
    for (const panel of panels) {
      const match = panel.dataset.tabPanel === nextId;
      if (match) {
        panel.removeAttribute('hidden');
        panel.tabIndex = 0;
      } else {
        panel.hidden = 'until-found';
        panel.removeAttribute('tabindex');
      }
    }
    if (typeof targetTab.scrollIntoView === 'function') {
      targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    if (focus) {
      targetTab.focus();
    }
    if (typeof onSelect === 'function') {
      onSelect(nextId);
    }
  }

  tablist.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[role="tab"]');
    if (btn && tablist.contains(btn)) {
      selectTab(btn);
    }
  });

  tablist.addEventListener('keydown', (ev) => {
    const current = ev.target.closest('[role="tab"]');
    if (!current) return;
    const idx = tabs.indexOf(current);
    if (idx < 0) return;

    let nextIdx = -1;
    if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = tabs.length - 1;

    if (nextIdx >= 0) {
      ev.preventDefault();
      selectTab(tabs[nextIdx], { focus: true });
    }
  });

  for (const panel of panels) {
    panel.addEventListener('beforematch', () => {
      const targetTab = tabs.find((t) => t.dataset.tab === panel.dataset.tabPanel);
      if (targetTab) {
        selectTab(targetTab);
      }
    });
  }

  return selectTab;
}

export function mountProfileView(root, ctx = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  let activeTab = ctx.initialTab || 'overview';
  let profileData = null;
  let returnsCases = [];
  let loading = true;
  let errorMsg = '';
  let busyOrderAction = '';

  const validTabs = new Set(['overview', 'addresses', 'payments', 'returns']);
  if (!validTabs.has(activeTab)) activeTab = 'overview';

  function renderUnauthenticated() {
    root.replaceChildren();
    const wrap = el('div', 'container view-stack');

    const nav = el('nav', 'breadcrumb');
    nav.setAttribute('aria-label', 'Breadcrumb');
    const homeLink = el('a', '', 'Catalog');
    homeLink.href = '/';
    const sep = el('span', 'breadcrumb__sep', '/');
    sep.setAttribute('aria-hidden', 'true');
    const cur = el('span', 'breadcrumb__current', 'Profile');
    nav.append(homeLink, sep, cur);

    const card = el('section', 'empty-state profile-gate');
    const h1 = el('h1', 'editorial-title', 'Customer Profile Hub.');
    const desc = el(
      'p',
      'empty-state__desc',
      'Sign in or switch to a sandbox demo persona to view your order timelines, saved shipping addresses, payment tokens, store credit ledger, and return cases.'
    );
    const actions = el('div', 'empty-state__actions');
    const signBtn = el('button', 'btn btn--cobalt', 'Sign in or pick demo persona');
    signBtn.type = 'button';
    signBtn.addEventListener('click', () => {
      if (typeof ctx.openAuthDialog === 'function') {
        ctx.openAuthDialog('signin');
      }
    });
    const backBtn = el('a', 'btn btn--outline', 'Back to catalog');
    backBtn.href = '/';
    actions.append(signBtn, backBtn);

    card.append(h1, desc, actions);
    wrap.append(nav, card);
    root.appendChild(wrap);
  }

  async function refreshProfile() {
    const session = getSessionState();
    if (!session.authenticated) {
      loading = false;
      renderUnauthenticated();
      return;
    }

    loading = true;
    errorMsg = '';
    renderAuthenticated();

    try {
      const data = await profileApi.getProfile(signal);
      if (signal.aborted) return;
      profileData = data;
      loading = false;

      // Best-effort live returns fetch (available once Plan 3 mounts /api/returns/cases).
      try {
        const ret = await apiFetch('/api/returns/cases', { method: 'GET', signal });
        if (!signal.aborted && ret) {
          returnsCases = Array.isArray(ret) ? ret : Array.isArray(ret.cases) ? ret.cases : [];
        }
      } catch (_ignored) {
        returnsCases = [];
      }

      if (!signal.aborted) {
        renderAuthenticated();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      loading = false;
      errorMsg = (err && err.message) || 'Could not load profile.';
      renderAuthenticated();
    }
  }

  function buildOverviewPanel(session) {
    const panel = el('div', 'platform-tabpanel');
    panel.id = 'panel-overview';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'tab-overview');
    panel.dataset.tabPanel = 'overview';

    const orders = Array.isArray(profileData?.orders) ? profileData.orders : [];
    const addresses = Array.isArray(profileData?.addresses) ? profileData.addresses : [];
    const creditCents = Number(profileData?.store_credit_balance_cents || 0);
    const priorReturns = Number(profileData?.user?.prior_returns_90d || 0);

    const statsGrid = el('div', 'profile-stats');
    const statItems = [
      { label: 'Total orders', value: String(orders.length), mono: true },
      { label: 'Store credit', value: formatUsd(creditCents), mono: true },
      { label: 'Saved addresses', value: String(addresses.length), mono: true },
      { label: 'Returns (90d)', value: String(priorReturns), mono: true },
    ];
    for (const item of statItems) {
      const card = el('div', 'profile-stat-card');
      card.append(
        el('span', 'profile-stat-card__label', item.label),
        el('strong', `profile-stat-card__value${item.mono ? ' mono' : ''}`, item.value)
      );
      statsGrid.appendChild(card);
    }
    panel.appendChild(statsGrid);

    const ordersHeader = el('div', 'section-header');
    const left = el('div', 'section-header__left');
    const h2 = el('h2', 'section-title', 'Orders & Fulfillment Timeline');
    h2.id = 'profile-orders-caption';
    left.appendChild(h2);
    const right = el('div', 'section-header__right');
    const refreshBtn = el('button', 'btn btn--outline btn--sm', 'Refresh orders');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => refreshProfile());
    right.appendChild(refreshBtn);
    ordersHeader.append(left, right);
    panel.appendChild(ordersHeader);

    if (orders.length === 0) {
      const empty = el('div', 'empty-state');
      empty.append(
        el('h3', 'empty-state__title', 'No orders on this account yet'),
        el('p', 'empty-state__desc', 'Browse the catalog and place a sandbox order to test fulfillment and policy-versioned returns.')
      );
      const shopLink = el('a', 'btn btn--cobalt', 'Explore catalog');
      shopLink.href = '/';
      empty.appendChild(shopLink);
      panel.appendChild(empty);
      return panel;
    }

    const wrapper = el('div', 'table-wrapper');
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-labelledby', 'profile-orders-caption');

    const table = el('table', 'platform-table platform-table--orders');
    const caption = el('caption', 'sr-only', 'Customer orders, policy contracts, and fulfillment actions');
    table.appendChild(caption);

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const colTitle of ['Order', 'Policy', 'Status & Timeline', 'Total', 'Actions']) {
      headRow.appendChild(el('th', '', colTitle));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const order of orders) {
      const tr = document.createElement('tr');

      const th = document.createElement('th');
      th.scope = 'row';
      const orderLink = el('a', 'text-link mono', order.id);
      orderLink.href = `/?order=${encodeURIComponent(order.id)}`;
      const itemCount = Array.isArray(order.items)
        ? order.items.reduce((acc, it) => acc + (Number(it.quantity) || 1), 0)
        : 0;
      const meta = el(
        'div',
        'table-cell-sub',
        `${itemCount} ${itemCount === 1 ? 'item' : 'items'} · ${formatDate(order.created_at_iso)}`
      );
      th.append(orderLink, meta);
      tr.appendChild(th);

      const tdPolicy = document.createElement('td');
      tdPolicy.dataset.label = 'Policy';
      tdPolicy.appendChild(makeBadge(`Policy ${order.policy_version || 'v2.0'}`, 'info', false));
      if (Array.isArray(order.return_cases_summary) && order.return_cases_summary.length > 0) {
        const latest = order.return_cases_summary[0];
        const caseWrap = el('div', 'table-cell-sub');
        caseWrap.appendChild(makeBadge(`Return: ${latest.status}`, statusTone(latest.status), true));
        tdPolicy.appendChild(caseWrap);
      }
      tr.appendChild(tdPolicy);

      const tdStatus = document.createElement('td');
      tdStatus.dataset.label = 'Status & Timeline';
      tdStatus.appendChild(makeBadge(order.status, statusTone(order.status), true));
      const timeline = el('div', 'timeline-pills');
      const stages = ['pending', 'paid', 'shipped', 'delivered'];
      const currentIdx = stages.indexOf(String(order.status || '').toLowerCase());
      for (let i = 0; i < stages.length; i += 1) {
        const s = stages[i];
        const reached =
          currentIdx >= i ||
          (s === 'shipped' && Boolean(order.shipped_at_iso)) ||
          (s === 'delivered' && Boolean(order.delivered_at_iso));
        const pill = el('span', `timeline-pill${reached ? ' is-done' : ''}`, s);
        timeline.appendChild(pill);
      }
      tdStatus.appendChild(timeline);
      if (order.delivered_at_iso) {
        tdStatus.appendChild(el('div', 'table-cell-sub', `Delivered ${formatDate(order.delivered_at_iso)}`));
      }
      tr.appendChild(tdStatus);

      const tdTotal = document.createElement('td');
      tdTotal.dataset.label = 'Total';
      tdTotal.className = 'mono';
      tdTotal.textContent = formatUsd(order.total_cents);
      tr.appendChild(tdTotal);

      const tdActions = document.createElement('td');
      tdActions.dataset.label = 'Actions';
      const actGroup = el('div', 'table-actions');

      if (session.demo_mode && order.status === 'paid') {
        const shipBtn = el('button', 'btn btn--outline btn--sm', 'Simulate Shipment');
        shipBtn.type = 'button';
        shipBtn.disabled = busyOrderAction === order.id;
        shipBtn.addEventListener('click', async () => {
          busyOrderAction = order.id;
          renderAuthenticated();
          try {
            await profileApi.simulateFulfillment(order.id, 'ship', signal);
            busyOrderAction = '';
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(`Order ${order.id} marked shipped.`, { tone: 'success' });
            }
            await refreshProfile();
          } catch (err) {
            busyOrderAction = '';
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(err.message || 'Could not simulate shipment.', { tone: 'error' });
            }
            renderAuthenticated();
          }
        });
        actGroup.appendChild(shipBtn);
      }

      if (session.demo_mode && order.status === 'shipped') {
        const delivBtn = el('button', 'btn btn--cobalt btn--sm', 'Simulate Delivery');
        delivBtn.type = 'button';
        delivBtn.disabled = busyOrderAction === order.id;
        delivBtn.addEventListener('click', async () => {
          busyOrderAction = order.id;
          renderAuthenticated();
          try {
            await profileApi.simulateFulfillment(order.id, 'deliver', signal);
            busyOrderAction = '';
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(`Order ${order.id} marked delivered.`, { tone: 'success' });
            }
            await refreshProfile();
          } catch (err) {
            busyOrderAction = '';
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(err.message || 'Could not simulate delivery.', { tone: 'error' });
            }
            renderAuthenticated();
          }
        });
        actGroup.appendChild(delivBtn);
      }

      const copilotBtn = el('button', 'btn btn--subtle btn--sm', 'Ask Copilot');
      copilotBtn.type = 'button';
      copilotBtn.addEventListener('click', () => {
        dispatchCopilot(
          { orderId: order.id, policyVersion: order.policy_version || 'v2.0' },
          ctx.showToast
        );
      });
      actGroup.appendChild(copilotBtn);

      if (order.status === 'delivered') {
        const retBtn = el('button', 'btn btn--navy btn--sm', 'Start return / exchange');
        retBtn.type = 'button';
        retBtn.addEventListener('click', () => {
          dispatchReturns({ orderId: order.id, order }, ctx.showToast);
        });
        actGroup.appendChild(retBtn);
      }

      tdActions.appendChild(actGroup);
      tr.appendChild(tdActions);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    wrapper.appendChild(table);
    panel.appendChild(wrapper);
    return panel;
  }

  function buildAddressesPanel() {
    const panel = el('div', 'platform-tabpanel');
    panel.id = 'panel-addresses';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'tab-addresses');
    panel.dataset.tabPanel = 'addresses';

    const addresses = Array.isArray(profileData?.addresses) ? profileData.addresses : [];
    const layout = el('div', 'profile-split-layout');

    const listCol = el('div', 'profile-split-main');
    listCol.appendChild(el('h2', 'section-title', 'Saved shipping addresses'));
    if (addresses.length === 0) {
      const empty = el('div', 'empty-state');
      empty.append(
        el('h3', 'empty-state__title', 'No saved addresses'),
        el('p', 'empty-state__desc', 'Add a shipping address for faster sandbox checkout.')
      );
      listCol.appendChild(empty);
    } else {
      const grid = el('div', 'address-grid');
      for (const addr of addresses) {
        const card = el('article', 'profile-card');
        const top = el('div', 'profile-card__top');
        top.appendChild(el('strong', '', addr.label || 'Address'));
        if (addr.is_default) {
          top.appendChild(makeBadge('Default', 'cobalt', false));
        }

        const recipient = el('p', 'profile-card__line', addr.recipient_name);
        const street = el('p', 'profile-card__line', addr.street_address);
        const cityLine = el(
          'p',
          'profile-card__line muted',
          `${addr.city}${addr.region ? `, ${addr.region}` : ''} ${addr.postal_code} · ${addr.country}`
        );

        const actions = el('div', 'profile-card__actions');
        if (!addr.is_default) {
          const defBtn = el('button', 'btn btn--outline btn--sm', 'Set default');
          defBtn.type = 'button';
          defBtn.addEventListener('click', async () => {
            try {
              await profileApi.updateAddress(addr.address_id, { is_default: true }, signal);
              if (typeof ctx.showToast === 'function') {
                ctx.showToast('Default shipping address updated.', { tone: 'success' });
              }
              await refreshProfile();
            } catch (err) {
              if (typeof ctx.showToast === 'function') {
                ctx.showToast(err.message || 'Could not update address.', { tone: 'error' });
              }
            }
          });
          actions.appendChild(defBtn);
        }

        const delBtn = el('button', 'btn btn--danger-outline btn--sm', 'Delete');
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          try {
            await profileApi.deleteAddress(addr.address_id, signal);
            if (typeof ctx.showToast === 'function') {
              ctx.showToast('Address removed.', { tone: 'info' });
            }
            await refreshProfile();
          } catch (err) {
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(err.message || 'Could not delete address.', { tone: 'error' });
            }
          }
        });
        actions.appendChild(delBtn);

        card.append(top, recipient, street, cityLine, actions);
        grid.appendChild(card);
      }
      listCol.appendChild(grid);
    }

    const formCol = el('aside', 'profile-form-card');
    const formTitle = el('h3', 'profile-form-card__title', 'Add shipping address');
    const form = el('form', 'profile-form');
    form.id = 'profile-address-form';

    const makeInputField = ({ id, name, labelText, type = 'text', autocomplete, required = true, value = '' }) => {
      const f = el('div', 'field');
      const l = el('label', 'field__label', labelText);
      l.htmlFor = id;
      const inp = document.createElement('input');
      inp.id = id;
      inp.name = name;
      inp.type = type;
      inp.className = 'field__input';
      if (autocomplete) inp.autocomplete = autocomplete;
      if (required) inp.required = true;
      if (value) inp.value = value;
      f.append(l, inp);
      return { field: f, input: inp };
    };

    const labelF = makeInputField({
      id: 'addr-label',
      name: 'label',
      labelText: 'Label (e.g. Home, Studio)',
      autocomplete: 'off',
    });
    const recF = makeInputField({
      id: 'addr-recipient',
      name: 'recipient_name',
      labelText: 'Recipient full name',
      autocomplete: 'name',
      value: profileData?.user?.name || '',
    });

    const streetField = el('div', 'field');
    const streetLabel = el('label', 'field__label', 'Street address');
    streetLabel.htmlFor = 'addr-street';
    const streetArea = document.createElement('textarea');
    streetArea.id = 'addr-street';
    streetArea.name = 'street_address';
    streetArea.className = 'field__input field__textarea';
    streetArea.autocomplete = 'street-address';
    streetArea.rows = 2;
    streetArea.required = true;
    streetField.append(streetLabel, streetArea);

    const cityF = makeInputField({
      id: 'addr-city',
      name: 'city',
      labelText: 'City',
      autocomplete: 'address-level2',
    });
    const regionF = makeInputField({
      id: 'addr-region',
      name: 'region',
      labelText: 'State / Region',
      autocomplete: 'address-level1',
      required: false,
    });
    const postalF = makeInputField({
      id: 'addr-postal',
      name: 'postal_code',
      labelText: 'Postal code',
      autocomplete: 'postal-code',
    });
    const countryF = makeInputField({
      id: 'addr-country',
      name: 'country',
      labelText: 'Country',
      autocomplete: 'country',
      value: 'US',
    });

    const defWrap = el('label', 'checkbox-row');
    const defBox = document.createElement('input');
    defBox.type = 'checkbox';
    defBox.name = 'is_default';
    defWrap.append(defBox, el('span', '', 'Set as default shipping address'));

    const submitBtn = el('button', 'btn btn--cobalt btn--block', 'Save address');
    submitBtn.type = 'submit';

    form.append(
      labelF.field,
      recF.field,
      streetField,
      cityF.field,
      regionF.field,
      postalF.field,
      countryF.field,
      defWrap,
      submitBtn
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      submitBtn.disabled = true;
      try {
        await profileApi.createAddress(
          {
            label: labelF.input.value.trim(),
            recipient_name: recF.input.value.trim(),
            street_address: streetArea.value.trim(),
            city: cityF.input.value.trim(),
            region: regionF.input.value.trim(),
            postal_code: postalF.input.value.trim(),
            country: countryF.input.value.trim() || 'US',
            is_default: defBox.checked,
          },
          signal
        );
        if (typeof ctx.showToast === 'function') {
          ctx.showToast('Shipping address saved.', { tone: 'success' });
        }
        await refreshProfile();
      } catch (err) {
        submitBtn.disabled = false;
        if (typeof ctx.showToast === 'function') {
          ctx.showToast(err.message || 'Could not save address.', { tone: 'error' });
        }
      }
    });

    formCol.append(formTitle, form);
    layout.append(listCol, formCol);
    panel.appendChild(layout);
    return panel;
  }

  function buildPaymentsPanel() {
    const panel = el('div', 'platform-tabpanel');
    panel.id = 'panel-payments';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'tab-payments');
    panel.dataset.tabPanel = 'payments';

    const methods = Array.isArray(profileData?.payment_methods) ? profileData.payment_methods : [];
    const ledger = Array.isArray(profileData?.store_credit_ledger) ? profileData.store_credit_ledger : [];
    const balanceCents = Number(profileData?.store_credit_balance_cents || 0);

    const layout = el('div', 'profile-split-layout');
    const mainCol = el('div', 'profile-split-main');

    const creditBanner = el('div', 'profile-credit-banner');
    const creditLeft = el('div', '');
    creditLeft.append(
      el('span', 'profile-stat-card__label', 'Available store credit'),
      el('strong', 'profile-credit-banner__amount mono', formatUsd(balanceCents))
    );
    creditBanner.appendChild(creditLeft);
    creditBanner.appendChild(
      el(
        'span',
        'muted',
        'Courtesy credits and store-credit return settlements post automatically to this ledger.'
      )
    );
    mainCol.appendChild(creditBanner);

    mainCol.appendChild(el('h2', 'section-title', 'Sandbox payment tokens'));
    if (methods.length === 0) {
      const empty = el('div', 'empty-state');
      empty.append(
        el('h3', 'empty-state__title', 'No sandbox payment tokens'),
        el('p', 'empty-state__desc', 'Add a simulated card token (last 4 digits only) to test active vs expired HITL return escalations.')
      );
      mainCol.appendChild(empty);
    } else {
      const grid = el('div', 'payment-grid');
      for (const pm of methods) {
        const card = el('article', 'profile-card');
        const top = el('div', 'profile-card__top');
        top.appendChild(el('strong', '', `${pm.brand} •••• ${pm.last4}`));
        const badgeRow = el('div', 'profile-card__badges');
        badgeRow.appendChild(makeBadge(pm.status, pm.status === 'active' ? 'success' : 'danger', true));
        if (pm.is_default) badgeRow.appendChild(makeBadge('Default', 'cobalt', false));
        top.appendChild(badgeRow);

        const exp = el(
          'p',
          'profile-card__line muted mono',
          `Expires ${String(pm.exp_month).padStart(2, '0')}/${pm.exp_year}`
        );
        const actions = el('div', 'profile-card__actions');

        const nextStatus = pm.status === 'active' ? 'expired' : 'active';
        const toggleBtn = el(
          'button',
          'btn btn--outline btn--sm',
          pm.status === 'active' ? 'Simulate expired card' : 'Mark active'
        );
        toggleBtn.type = 'button';
        toggleBtn.addEventListener('click', async () => {
          try {
            await profileApi.updatePaymentMethod(pm.method_id, { status: nextStatus }, signal);
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(`Payment token marked ${nextStatus}.`, { tone: 'info' });
            }
            await refreshProfile();
          } catch (err) {
            if (typeof ctx.showToast === 'function') {
              ctx.showToast(err.message || 'Could not update payment token.', { tone: 'error' });
            }
          }
        });
        actions.appendChild(toggleBtn);

        if (!pm.is_default) {
          const defBtn = el('button', 'btn btn--subtle btn--sm', 'Set default');
          defBtn.type = 'button';
          defBtn.addEventListener('click', async () => {
            try {
              await profileApi.updatePaymentMethod(pm.method_id, { is_default: true }, signal);
              await refreshProfile();
            } catch (err) {
              if (typeof ctx.showToast === 'function') {
                ctx.showToast(err.message || 'Could not update default card.', { tone: 'error' });
              }
            }
          });
          actions.appendChild(defBtn);
        }

        card.append(top, exp, actions);
        grid.appendChild(card);
      }
      mainCol.appendChild(grid);
    }

    const ledgerHeading = el('h3', 'section-title', 'Store credit ledger');
    ledgerHeading.id = 'profile-credit-caption';
    mainCol.appendChild(ledgerHeading);

    if (ledger.length === 0) {
      mainCol.appendChild(el('p', 'muted', 'No store credit transactions recorded yet.'));
    } else {
      const wrap = el('div', 'table-wrapper');
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('aria-labelledby', 'profile-credit-caption');

      const table = el('table', 'platform-table');
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      for (const h of ['Date', 'Reason', 'Delta', 'Balance']) {
        hr.appendChild(el('th', '', h));
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const row of ledger) {
        const tr = document.createElement('tr');
        const th = el('th', '', formatDate(row.created_at));
        th.scope = 'row';
        const tdReason = el('td', '', row.reason || 'Credit adjustment');
        tdReason.dataset.label = 'Reason';
        const delta = Number(row.delta_cents || 0);
        const tdDelta = el('td', 'mono', `${delta >= 0 ? '+' : ''}${formatUsd(delta)}`);
        tdDelta.dataset.label = 'Delta';
        const tdBal = el('td', 'mono', formatUsd(row.balance_after_cents));
        tdBal.dataset.label = 'Balance';
        tr.append(th, tdReason, tdDelta, tdBal);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      mainCol.appendChild(wrap);
    }

    const formCol = el('aside', 'profile-form-card');
    formCol.appendChild(el('h3', 'profile-form-card__title', 'Add sandbox card token'));
    const pmForm = el('form', 'profile-form');
    pmForm.id = 'profile-payment-form';

    const brandF = el('div', 'field');
    const brandLbl = el('label', 'field__label', 'Card network');
    brandLbl.htmlFor = 'pm-brand';
    const brandSel = document.createElement('select');
    brandSel.id = 'pm-brand';
    brandSel.name = 'brand';
    brandSel.className = 'field__select';
    for (const b of ['Visa', 'Mastercard', 'Amex']) {
      const opt = document.createElement('option');
      opt.value = b;
      opt.textContent = b;
      brandSel.appendChild(opt);
    }
    brandF.append(brandLbl, brandSel);

    const last4F = el('div', 'field');
    const last4Lbl = el('label', 'field__label', 'Last 4 digits (sandbox token)');
    last4Lbl.htmlFor = 'pm-last4';
    const last4Inp = document.createElement('input');
    last4Inp.id = 'pm-last4';
    last4Inp.name = 'last4';
    last4Inp.type = 'text';
    last4Inp.inputMode = 'numeric';
    last4Inp.pattern = '\\d{4}';
    last4Inp.maxLength = 4;
    last4Inp.placeholder = '4242';
    last4Inp.className = 'field__input';
    last4Inp.required = true;
    last4F.append(last4Lbl, last4Inp);

    const expRow = el('div', 'profile-form-row');
    const moF = el('div', 'field');
    const moLbl = el('label', 'field__label', 'Exp month');
    moLbl.htmlFor = 'pm-month';
    const moInp = document.createElement('input');
    moInp.id = 'pm-month';
    moInp.name = 'exp_month';
    moInp.type = 'number';
    moInp.min = '1';
    moInp.max = '12';
    moInp.value = '12';
    moInp.className = 'field__input';
    moInp.required = true;
    moF.append(moLbl, moInp);

    const yrF = el('div', 'field');
    const yrLbl = el('label', 'field__label', 'Exp year');
    yrLbl.htmlFor = 'pm-year';
    const yrInp = document.createElement('input');
    yrInp.id = 'pm-year';
    yrInp.name = 'exp_year';
    yrInp.type = 'number';
    yrInp.min = '2024';
    yrInp.max = '2100';
    yrInp.value = '2029';
    yrInp.className = 'field__input';
    yrInp.required = true;
    yrF.append(yrLbl, yrInp);
    expRow.append(moF, yrF);

    const pmSubmit = el('button', 'btn btn--cobalt btn--block', 'Add card token');
    pmSubmit.type = 'submit';

    pmForm.append(brandF, last4F, expRow, pmSubmit);
    pmForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      pmSubmit.disabled = true;
      try {
        await profileApi.createPaymentMethod(
          {
            brand: brandSel.value,
            last4: last4Inp.value.trim(),
            exp_month: Number(moInp.value),
            exp_year: Number(yrInp.value),
            status: 'active',
            is_default: methods.length === 0,
          },
          signal
        );
        if (typeof ctx.showToast === 'function') {
          ctx.showToast('Sandbox payment token added.', { tone: 'success' });
        }
        await refreshProfile();
      } catch (err) {
        pmSubmit.disabled = false;
        if (typeof ctx.showToast === 'function') {
          ctx.showToast(err.message || 'Could not add payment token.', { tone: 'error' });
        }
      }
    });

    formCol.append(pmForm);
    layout.append(mainCol, formCol);
    panel.appendChild(layout);
    return panel;
  }

  function buildReturnsPanel() {
    const panel = el('div', 'platform-tabpanel');
    panel.id = 'panel-returns';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'tab-returns');
    panel.dataset.tabPanel = 'returns';

    const orders = Array.isArray(profileData?.orders) ? profileData.orders : [];
    const summaryCases = [];
    for (const order of orders) {
      if (Array.isArray(order.return_cases_summary)) {
        for (const c of order.return_cases_summary) {
          summaryCases.push({ ...c, order_id: order.id, policy_version: order.policy_version });
        }
      }
    }
    const mergedCases = returnsCases.length > 0 ? returnsCases : summaryCases;

    const head = el('div', 'section-header');
    const h2 = el('h2', 'section-title', 'Return & Exchange Cases');
    h2.id = 'profile-returns-caption';
    const copBtn = el('button', 'btn btn--outline btn--sm', 'Ask policy Copilot');
    copBtn.type = 'button';
    copBtn.addEventListener('click', () => dispatchCopilot({ source: 'profile-returns' }, ctx.showToast));
    head.append(h2, copBtn);
    panel.appendChild(head);

    if (mergedCases.length === 0) {
      const empty = el('div', 'empty-state');
      empty.append(
        el('h3', 'empty-state__title', 'No return or exchange cases yet'),
        el(
          'p',
          'empty-state__desc',
          'Delivered orders can initiate a guided return or Smart Exchange directly from Overview & Orders.'
        )
      );
      panel.appendChild(empty);
    } else {
      const list = el('div', 'returns-case-list');
      for (const c of mergedCases) {
        const card = el('article', 'profile-card');
        const top = el('div', 'profile-card__top');
        top.append(
          el('strong', 'mono', `Case ${c.case_id}`),
          makeBadge(c.status || 'pending', statusTone(c.status), true)
        );
        const meta = el(
          'p',
          'profile-card__line muted',
          `Order ${c.order_id || '—'} · Action: ${c.action || 'return'} · Updated ${formatDate(c.updated_at)}`
        );
        card.append(top, meta);
        list.appendChild(card);
      }
      panel.appendChild(list);
    }

    const deliveredOrders = orders.filter((o) => o.status === 'delivered');
    if (deliveredOrders.length > 0) {
      const eligWrap = el('div', 'profile-eligible-returns');
      eligWrap.appendChild(el('h3', 'section-title', 'Eligible delivered orders'));
      const grid = el('div', 'address-grid');
      for (const o of deliveredOrders) {
        const card = el('article', 'profile-card');
        const top = el('div', 'profile-card__top');
        top.append(
          el('strong', 'mono', `Order ${o.id}`),
          makeBadge(`Policy ${o.policy_version || 'v2.0'}`, 'info', false)
        );
        const meta = el(
          'p',
          'profile-card__line muted',
          `Delivered ${formatDate(o.delivered_at_iso)} · ${formatUsd(o.total_cents)}`
        );
        const actions = el('div', 'profile-card__actions');
        const startBtn = el('button', 'btn btn--cobalt btn--sm', 'Start return / exchange');
        startBtn.type = 'button';
        startBtn.addEventListener('click', () => dispatchReturns({ orderId: o.id, order: o }, ctx.showToast));
        const askBtn = el('button', 'btn btn--outline btn--sm', 'Ask Copilot');
        askBtn.type = 'button';
        askBtn.addEventListener('click', () =>
          dispatchCopilot({ orderId: o.id, policyVersion: o.policy_version || 'v2.0' }, ctx.showToast)
        );
        actions.append(startBtn, askBtn);
        card.append(top, meta, actions);
        grid.appendChild(card);
      }
      eligWrap.appendChild(grid);
      panel.appendChild(eligWrap);
    }

    return panel;
  }

  function renderAuthenticated() {
    const session = getSessionState();
    if (!session.authenticated) {
      renderUnauthenticated();
      return;
    }

    root.replaceChildren();
    const wrap = el('div', 'container view-stack');

    const nav = el('nav', 'breadcrumb');
    nav.setAttribute('aria-label', 'Breadcrumb');
    const homeLink = el('a', '', 'Catalog');
    homeLink.href = '/';
    const sep = el('span', 'breadcrumb__sep', '/');
    sep.setAttribute('aria-hidden', 'true');
    const cur = el('span', 'breadcrumb__current', 'Profile Hub');
    nav.append(homeLink, sep, cur);
    wrap.appendChild(nav);

    const user = profileData?.user || session.user || {};
    const headerCard = el('section', 'profile-header');
    const headerInfo = el('div', 'profile-header__info');
    const overline = el('p', 'order-banner__overline', 'Customer Profile Hub');
    const h1 = el('h1', 'editorial-title');
    h1.textContent = user.name || 'Account';
    const sub = el('p', 'profile-header__sub');
    sub.textContent = user.email || '';
    const badges = el('div', 'profile-header__badges');
    badges.appendChild(
      makeBadge(
        user.role === 'ops_reviewer' ? 'ops_reviewer' : 'customer',
        user.role === 'ops_reviewer' ? 'navy' : 'cobalt',
        false
      )
    );
    if (Number(user.prior_returns_90d || 0) >= 3) {
      badges.appendChild(makeBadge(`90d returns: ${user.prior_returns_90d}`, 'warn', true));
    }
    headerInfo.append(overline, h1, sub, badges);

    const headerActions = el('div', 'profile-header__actions');
    const switchBtn = el('button', 'btn btn--outline btn--sm', 'Switch account / persona');
    switchBtn.type = 'button';
    switchBtn.addEventListener('click', () => {
      if (typeof ctx.openAuthDialog === 'function') {
        ctx.openAuthDialog('account');
      }
    });
    headerActions.appendChild(switchBtn);
    headerCard.append(headerInfo, headerActions);
    wrap.appendChild(headerCard);

    if (loading) {
      const loadingBox = el('div', 'initial-loading');
      loadingBox.setAttribute('role', 'status');
      loadingBox.append(el('div', 'loading-bar'), el('p', 'muted', 'Loading profile hub…'));
      wrap.appendChild(loadingBox);
      root.appendChild(wrap);
      return;
    }

    if (errorMsg) {
      const alert = el('div', 'alert alert--error');
      alert.setAttribute('role', 'alert');
      const alertBody = el('div', 'alert__body');
      alertBody.append(el('strong', '', 'Could not load profile'), el('span', '', errorMsg));
      const alertActs = el('div', 'alert__actions');
      const retry = el('button', 'btn btn--outline btn--sm', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', () => refreshProfile());
      alertActs.appendChild(retry);
      alert.append(alertBody, alertActs);
      wrap.appendChild(alert);
      root.appendChild(wrap);
      return;
    }

    const tabsSection = el('section', 'profile-tabs-shell');
    const tablist = el('div', 'platform-tablist');
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', 'Profile Hub sections');

    const tabDefs = [
      { id: 'overview', label: 'Overview & Orders' },
      { id: 'addresses', label: 'Shipping Addresses' },
      { id: 'payments', label: 'Payment & Store Credit' },
      { id: 'returns', label: 'Returns & Support' },
    ];

    const tabButtons = [];
    for (const def of tabDefs) {
      const btn = el('button', 'platform-tab', def.label);
      btn.type = 'button';
      btn.id = `tab-${def.id}`;
      btn.dataset.tab = def.id;
      btn.setAttribute('role', 'tab');
      const isSel = def.id === activeTab;
      btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
      btn.tabIndex = isSel ? 0 : -1;
      tablist.appendChild(btn);
      tabButtons.push(btn);
    }

    const panels = [
      buildOverviewPanel(session),
      buildAddressesPanel(),
      buildPaymentsPanel(),
      buildReturnsPanel(),
    ];

    for (const panel of panels) {
      const isSel = panel.dataset.tabPanel === activeTab;
      if (isSel) {
        panel.removeAttribute('hidden');
        panel.tabIndex = 0;
      } else {
        panel.hidden = 'until-found';
        panel.removeAttribute('tabindex');
      }
    }

    setupAccessibleTabs(tablist, tabButtons, panels, (selectedId) => {
      activeTab = selectedId;
    });

    tabsSection.append(tablist, ...panels);
    wrap.appendChild(tabsSection);
    root.appendChild(wrap);
  }

  const handleReturnsUpdated = () => {
    refreshProfile();
  };
  window.addEventListener('sightcart:returns-updated', handleReturnsUpdated);

  refreshProfile();

  return () => {
    window.removeEventListener('sightcart:returns-updated', handleReturnsUpdated);
    controller.abort();
  };
}
