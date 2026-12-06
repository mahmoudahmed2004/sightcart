/**
 * Rich PDP Enhancements (?view=product&slug=... and /store/p/{slug}):
 * - Department PolicyCatalog return-window badge & fee/exchange summary
 * - Device & compatible_with chips + spec table enrichment
 * - Inline "Ask Product & Policy Copilot" button pre-bound to product slug
 * - Accessible Care / Specifications / Return Policy tabs
 * All dynamic text rendered via DOM nodes + textContent.
 */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function buildCareCopy(product) {
  const col = String(product?.collection || '').toLowerCase();
  if (col === 'computers' || col === 'phones' || col === 'tablets' || col === 'audio') {
    return 'Keep original retail packaging, serial label, and included cables during the inspection window. Clean surfaces with a dry microfiber cloth; avoid liquid solvents.';
  }
  if (col === 'beauty') {
    return 'Store sealed personal-care items in a cool, dry space away from direct sunlight. Factory seal must remain intact for return eligibility.';
  }
  if (col === 'pantry') {
    return 'Inspect seals upon arrival. Store in a cool pantry away from humidity and heat.';
  }
  if (col === 'home' || col === 'workspace') {
    return 'Dust natural wood, brass, and matte finishes with a soft dry cloth. Spot-test upholstery cleaners in an inconspicuous area.';
  }
  return 'Retain original tags and protective packaging until you confirm fit and finish.';
}

export function enhanceProductView(root, productPage, ctx = {}) {
  if (!root || !productPage || !productPage.product) {
    return () => {};
  }

  const controller = new AbortController();
  const { signal } = controller;
  const { product, policy_badge: badge } = productPage;

  const pdpPanel = root.querySelector('.pdp-panel');
  const specList = root.querySelector('.spec-list');
  const viewStack = root.querySelector('.view-stack');

  if (specList) {
    if (product.device) {
      const row = el('div', 'spec-list__row');
      row.append(el('dt', '', 'Device target'), el('dd', '', product.device));
      specList.appendChild(row);
    }
    if (Array.isArray(product.compatible_with) && product.compatible_with.length > 0) {
      const row = el('div', 'spec-list__row');
      row.append(el('dt', '', 'Compatible with'), el('dd', '', product.compatible_with.join(', ')));
      specList.appendChild(row);
    }
  }

  if (pdpPanel) {
    // Remove previous enhancement nodes if re-enhancing in place
    pdpPanel.querySelectorAll('[data-pdp-enhanced]').forEach((node) => node.remove());

    const insertBeforeNode = specList || pdpPanel.querySelector('.sandbox-note');

    if (badge) {
      const policyCard = el('div', 'pdp-policy-card');
      policyCard.dataset.pdpEnhanced = '1';
      policyCard.id = 'pdp-policy-badge';

      const topRow = el('div', 'pdp-policy-card__top');
      const verBadge = el('span', 'badge badge--cobalt', `Policy ${badge.policy_version || 'v2.0'}`);
      const labelSpan = el('strong', 'pdp-policy-card__label', badge.badge_label || 'Return policy');
      topRow.append(verBadge, labelSpan);

      const details = el('p', 'pdp-policy-card__details', badge.details || '');
      policyCard.append(topRow, details);

      if (insertBeforeNode) {
        pdpPanel.insertBefore(policyCard, insertBeforeNode);
      } else {
        pdpPanel.appendChild(policyCard);
      }
    }

    if (product.device || (Array.isArray(product.compatible_with) && product.compatible_with.length > 0)) {
      const compatCard = el('div', 'pdp-compat-card');
      compatCard.dataset.pdpEnhanced = '1';
      compatCard.appendChild(el('span', 'pdp-compat-card__title', 'Hardware & fit compatibility'));

      const chips = el('div', 'pdp-compat-chips');
      if (product.device) {
        chips.appendChild(el('span', 'badge badge--navy', `Device: ${product.device}`));
      }
      if (Array.isArray(product.compatible_with)) {
        for (const item of product.compatible_with) {
          chips.appendChild(el('span', 'badge badge--info', item));
        }
      }
      compatCard.appendChild(chips);
      if (insertBeforeNode) {
        pdpPanel.insertBefore(compatCard, insertBeforeNode);
      } else {
        pdpPanel.appendChild(compatCard);
      }
    }

    const copilotWrap = el('div', 'pdp-copilot-cta');
    copilotWrap.dataset.pdpEnhanced = '1';
    const copilotBtn = el('button', 'btn btn--outline btn--block', 'Ask Product & Policy Copilot');
    copilotBtn.type = 'button';
    copilotBtn.id = 'pdp-copilot-btn';
    copilotBtn.dataset.action = 'open-product-copilot';
    copilotBtn.addEventListener(
      'click',
      () => {
        const ev = new CustomEvent('sightcart:open-copilot', {
          bubbles: true,
          cancelable: true,
          detail: {
            slug: product.slug,
            productId: product.id,
            title: product.title,
            collection: product.collection,
          },
        });
        const notCancelled = window.dispatchEvent(ev);
        if (notCancelled && !window.__sightcartCopilotMounted && typeof ctx.showToast === 'function') {
          ctx.showToast(
            `Copilot bound to ${product.title}. Interactive Copilot drawer activates in Plan 2.`,
            { tone: 'info' }
          );
        }
      },
      { signal }
    );
    copilotWrap.appendChild(copilotBtn);
    if (insertBeforeNode) {
      pdpPanel.insertBefore(copilotWrap, insertBeforeNode);
    } else {
      pdpPanel.appendChild(copilotWrap);
    }
  }

  if (viewStack) {
    viewStack.querySelectorAll('.pdp-tabs-section').forEach((n) => n.remove());

    const tabsSection = el('section', 'pdp-tabs-section');
    tabsSection.setAttribute('aria-label', 'Product details and return policy');

    const tablist = el('div', 'platform-tablist');
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', 'Product information');

    const specsTab = el('button', 'platform-tab', 'Specifications');
    specsTab.type = 'button';
    specsTab.id = 'pdp-tab-specs';
    specsTab.dataset.tab = 'specs';
    specsTab.setAttribute('role', 'tab');
    specsTab.setAttribute('aria-selected', 'true');
    specsTab.tabIndex = 0;

    const policyTab = el('button', 'platform-tab', 'Return & Exchange Policy');
    policyTab.type = 'button';
    policyTab.id = 'pdp-tab-policy';
    policyTab.dataset.tab = 'policy';
    policyTab.setAttribute('role', 'tab');
    policyTab.setAttribute('aria-selected', 'false');
    policyTab.tabIndex = -1;

    const careTab = el('button', 'platform-tab', 'Care & Compatibility');
    careTab.type = 'button';
    careTab.id = 'pdp-tab-care';
    careTab.dataset.tab = 'care';
    careTab.setAttribute('role', 'tab');
    careTab.setAttribute('aria-selected', 'false');
    careTab.tabIndex = -1;

    tablist.append(specsTab, policyTab, careTab);

    const specsPanel = el('div', 'platform-tabpanel pdp-tabpanel');
    specsPanel.setAttribute('role', 'tabpanel');
    specsPanel.setAttribute('aria-labelledby', 'pdp-tab-specs');
    specsPanel.dataset.tabPanel = 'specs';
    specsPanel.tabIndex = 0;
    const specsSummary = el(
      'p',
      'pdp-tabpanel__text',
      `${product.title}${product.brand ? ` by ${product.brand}` : ''} · Collection: ${product.collection} · Category: ${product.kind}${product.device ? ` · Device: ${product.device}` : ''}.`
    );
    specsPanel.appendChild(specsSummary);

    const policyPanel = el('div', 'platform-tabpanel pdp-tabpanel');
    policyPanel.setAttribute('role', 'tabpanel');
    policyPanel.setAttribute('aria-labelledby', 'pdp-tab-policy');
    policyPanel.dataset.tabPanel = 'policy';
    policyPanel.hidden = 'until-found';
    const polTitle = el(
      'p',
      'pdp-tabpanel__title',
      badge ? `${badge.badge_label} (${badge.policy_version})` : 'Standard Sightcart return policy'
    );
    const polText = el(
      'p',
      'pdp-tabpanel__text',
      badge?.details || 'Eligible within the active policy window for your order creation date.'
    );
    policyPanel.append(polTitle, polText);

    const carePanel = el('div', 'platform-tabpanel pdp-tabpanel');
    carePanel.setAttribute('role', 'tabpanel');
    carePanel.setAttribute('aria-labelledby', 'pdp-tab-care');
    carePanel.dataset.tabPanel = 'care';
    carePanel.hidden = 'until-found';
    carePanel.appendChild(el('p', 'pdp-tabpanel__text', buildCareCopy(product)));
    if (Array.isArray(product.compatible_with) && product.compatible_with.length > 0) {
      carePanel.appendChild(
        el('p', 'pdp-tabpanel__text muted', `Verified compatibility: ${product.compatible_with.join(', ')}`)
      );
    }

    const tabs = [specsTab, policyTab, careTab];
    const panels = [specsPanel, policyPanel, carePanel];

    function activatePdpTab(target, focus = false) {
      const id = target.dataset.tab;
      for (const t of tabs) {
        const sel = t === target;
        t.setAttribute('aria-selected', sel ? 'true' : 'false');
        t.tabIndex = sel ? 0 : -1;
      }
      for (const p of panels) {
        if (p.dataset.tabPanel === id) {
          p.removeAttribute('hidden');
          p.tabIndex = 0;
        } else {
          p.hidden = 'until-found';
          p.removeAttribute('tabindex');
        }
      }
      if (focus) target.focus();
    }

    tablist.addEventListener(
      'click',
      (ev) => {
        const btn = ev.target.closest('[role="tab"]');
        if (btn && tablist.contains(btn)) activatePdpTab(btn);
      },
      { signal }
    );

    tablist.addEventListener(
      'keydown',
      (ev) => {
        const current = ev.target.closest('[role="tab"]');
        if (!current) return;
        const idx = tabs.indexOf(current);
        let nextIdx = -1;
        if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (ev.key === 'Home') nextIdx = 0;
        else if (ev.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          ev.preventDefault();
          activatePdpTab(tabs[nextIdx], true);
        }
      },
      { signal }
    );

    for (const panel of panels) {
      panel.addEventListener(
        'beforematch',
        () => {
          const tab = tabs.find((t) => t.dataset.tab === panel.dataset.tabPanel);
          if (tab) activatePdpTab(tab);
        },
        { signal }
      );
    }

    tabsSection.append(tablist, ...panels);

    const firstRecs = viewStack.querySelector('.recs-section');
    if (firstRecs) {
      viewStack.insertBefore(tabsSection, firstRecs);
    } else {
      viewStack.appendChild(tabsSection);
    }
  }

  return () => {
    controller.abort();
  };
}
