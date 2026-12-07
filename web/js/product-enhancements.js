/**
 * Rich PDP Enhancements (?view=product&slug=... and /store/p/{slug}):
 * - Department PolicyCatalog return-window badge & fee/exchange summary
 * - Device & compatible_with chips + spec table enrichment
 * - Inline bi("Ask Product & Policy Copilot", 'اسأل مساعد المنتجات والسياسات') button pre-bound to product slug
 * - Accessible Care / Specifications / Return Policy tabs
 * All dynamic text rendered via DOM nodes + textContent.
 */

import { bi, collectionLabel, language, locale, localizedProduct } from '/assets/js/i18n.js';

function localizeBadge(badge) {
  if (!badge || language !== 'ar') return badge;

  const days = new Intl.NumberFormat(locale).format(badge.window_days);
  const standard = {
    badge_label: `الإرجاع خلال ${days} يومًا`,
    details: `يمكن الإرجاع خلال ${days} يومًا دون رسوم، وقد تمتد المهلة إلى ${new Intl.NumberFormat(locale).format(badge.goodwill_days)} يومًا في الحالات الاستثنائية.`,
  };
  const exceptions = {
    gift_card: {
      badge_label: 'غير قابل للإرجاع',
      details: 'بطاقات الهدايا غير قابلة للإرجاع أو الاسترداد.',
    },
    personal_care: {
      badge_label: `إرجاع المنتجات المغلقة خلال ${days} يومًا`,
      details: `يمكن الإرجاع خلال ${days} يومًا إذا ظلّت العبوة مغلقة وختم المصنع سليمًا.`,
    },
    consumable: {
      badge_label: `الإرجاع للعيوب فقط خلال ${days} يومًا`,
      details: `يمكن إرجاع المواد الغذائية خلال ${days} يومًا إذا كانت معيبة أو تضرّرت أثناء الشحن.`,
    },
    electronics: badge.policy_version === 'v2.0' ? {
      badge_label: `الإرجاع خلال ${days} يومًا · الاستبدال الذكي يعفي من رسوم فتح العبوة`,
      details: `مهلة الإرجاع ${days} يومًا، وتمتد إلى ٣٠ يومًا للعيوب المثبتة. تُفرض رسوم ١٠٪ على الاسترداد النقدي للأجهزة المفتوحة السليمة، وتُعفى منها عند اختيار الاستبدال الذكي.`,
    } : {
      ...standard,
      details: `يمكن إرجاع الإلكترونيات خلال ${days} يومًا دون رسوم إعادة تخزين وفق سياسة ${badge.policy_version}.`,
    },
  };
  return { ...badge, ...(exceptions[badge.tier] || standard) };
}

const arabicProductKinds = {
  'american-football': 'كرة قدم أمريكية', 'analog-watch': 'ساعة بعقارب', 'artificial-plant': 'نبات صناعي',
  bag: 'حقيبة', baseball: 'كرة بيسبول', 'baseball-bat': 'مضرب بيسبول',
  'baseball-glove': 'قفاز بيسبول', basketball: 'كرة سلة', 'basketball-rim': 'حلقة كرة سلة',
  'bathroom-vanity': 'خزانة حوض الحمام', battery: 'بطارية', bed: 'سرير',
  blender: 'خلاط', 'body-lotion': 'مرطّب للجسم', 'body-wash': 'غسول للجسم',
  'camera-light': 'إضاءة تصوير', 'camera-support': 'حامل كاميرا', case: 'غطاء واقٍ',
  'cat-food': 'طعام قطط', chair: 'كرسي', charger: 'شاحن',
  coffee: 'قهوة', 'cooking-pot': 'قدر طبخ', 'cricket-ball': 'كرة كريكت',
  'cricket-bat': 'مضرب كريكت', 'cricket-helmet': 'خوذة كريكت', 'cricket-wicket': 'بوابة كريكت',
  'cutting-board': 'لوح تقطيع', 'dog-food': 'طعام كلاب', drinkware: 'أواني شرب',
  eggs: 'بيض', eyeshadow: 'ظل جفون', eyewear: 'نظارات',
  'face-powder': 'بودرة للوجه', flatware: 'أدوات مائدة', 'food-storage': 'حاويات حفظ الطعام',
  fragrance: 'عطر', fruit: 'فاكهة', 'golf-ball': 'كرة غولف',
  'golf-club': 'مضرب غولف', grater: 'مبشرة', 'hand-soap': 'صابون لليدين',
  honey: 'عسل', 'ice-cream': 'آيس كريم', 'ice-tray': 'قالب ثلج',
  juice: 'عصير', juicer: 'عصّارة', 'kitchen-knife': 'سكين مطبخ',
  lamp: 'مصباح', laptop: 'حاسوب محمول', lipstick: 'أحمر شفاه',
  mascara: 'ماسكارا', meat: 'لحوم', microwave: 'فرن ميكروويف',
  milk: 'حليب', 'nail-polish': 'طلاء أظافر', oil: 'زيت',
  organizer: 'منظّم', pan: 'مقلاة', 'personal-audio': 'سماعات شخصية',
  'pet-supply': 'مستلزمات حيوانات أليفة', phone: 'هاتف', 'photo-frame': 'إطار صور',
  planter: 'أصيص نبات', plate: 'طبق', 'protein-powder': 'مسحوق بروتين',
  rice: 'أرز', 'rolling-pin': 'نشّابة عجين', rug: 'سجادة',
  seafood: 'مأكولات بحرية', 'serving-tray': 'صينية تقديم', shoes: 'أحذية',
  shuttlecock: 'ريشة تنس الريشة', 'side-table': 'طاولة جانبية', slicer: 'قطّاعة',
  'soccer-ball': 'كرة قدم', sofa: 'أريكة', 'soft-drink': 'مشروب غازي',
  speaker: 'مكبّر صوت', stove: 'موقد', strainer: 'مصفاة',
  swing: 'أرجوحة', tablet: 'جهاز لوحي', 'tennis-ball': 'كرة تنس',
  'tennis-racket': 'مضرب تنس', tongs: 'ملقط', turner: 'ملعقة تقليب',
  vegetable: 'خضراوات', volleyball: 'كرة طائرة', watch: 'ساعة',
  water: 'ماء', whisk: 'مخفقة',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function buildCareCopy(product) {
  const col = String(product?.collection || '').toLowerCase();
  if (col === 'computers' || col === 'phones' || col === 'tablets' || col === 'audio') {
    return bi('Keep original retail packaging, serial label, and included cables during the inspection window. Clean surfaces with a dry microfiber cloth; avoid liquid solvents.', 'احتفظ بالعبوة الأصلية وملصق الرقم التسلسلي والكابلات المرفقة خلال فترة الفحص. نظّف الأسطح بقطعة قماش جافة من الألياف الدقيقة وتجنّب المذيبات السائلة.');
  }
  if (col === 'beauty') {
    return bi('Store sealed personal-care items in a cool, dry space away from direct sunlight. Factory seal must remain intact for return eligibility.', 'احفظ منتجات العناية الشخصية المغلقة في مكان بارد وجاف بعيدًا عن أشعة الشمس المباشرة. يجب أن يبقى ختم المصنع سليمًا ليُقبل الإرجاع.');
  }
  if (col === 'pantry') {
    return bi('Inspect seals upon arrival. Store in a cool pantry away from humidity and heat.', 'افحص أختام العبوات عند الاستلام. احفظها في مكان بارد بعيدًا عن الرطوبة والحرارة.');
  }
  if (col === 'home' || col === 'workspace') {
    return bi('Dust natural wood, brass, and matte finishes with a soft dry cloth. Spot-test upholstery cleaners in an inconspicuous area.', 'امسح الغبار عن الخشب الطبيعي والنحاس الأصفر والأسطح المطفأة بقطعة قماش ناعمة وجافة. اختبر منظف الأقمشة أولًا على جزء غير ظاهر.');
  }
  return bi('Retain original tags and protective packaging until you confirm fit and finish.', 'احتفظ بالبطاقات الأصلية والعبوة الواقية حتى تتأكد من ملاءمة المنتج وجودة تشطيبه.');
}

export function enhanceProductView(root, productPage, ctx = {}) {
  if (!root || !productPage || !productPage.product) {
    return () => {};
  }

  const controller = new AbortController();
  const { signal } = controller;
  const product = localizedProduct(productPage.product);
  const badge = localizeBadge(productPage.policy_badge);

  const pdpPanel = root.querySelector('.pdp-panel');
  const specList = root.querySelector('.spec-list');
  const viewStack = root.querySelector('.view-stack');

  if (specList) {
    if (product.device) {
      const row = el('div', 'spec-list__row');
      row.append(el('dt', '', bi('Device target', 'الجهاز المخصّص له')), el('dd', '', product.device));
      specList.appendChild(row);
    }
    if (Array.isArray(product.compatible_with) && product.compatible_with.length > 0) {
      const row = el('div', 'spec-list__row');
      row.append(el('dt', '', bi('Compatible with', 'متوافق مع')), el('dd', '', product.compatible_with.join(bi(', ', '، '))));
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
      const verBadge = el('span', 'badge badge--cobalt', bi(`Policy ${badge.policy_version || 'v2.0'}`, `السياسة ${badge.policy_version || 'v2.0'}`));
      const labelSpan = el('strong', 'pdp-policy-card__label', badge.badge_label || bi('Return policy', 'سياسة الإرجاع'));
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
      compatCard.appendChild(el('span', 'pdp-compat-card__title', bi('Hardware & fit compatibility', 'توافق الأجهزة والمقاسات')));

      const chips = el('div', 'pdp-compat-chips');
      if (product.device) {
        chips.appendChild(el('span', 'badge badge--navy', bi(`Device: ${product.device}`, `الجهاز: ${product.device}`)));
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
    const copilotBtn = el('button', 'btn btn--outline btn--block', bi('Ask Product & Policy Copilot', 'اسأل مساعد المنتجات والسياسات'));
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
            bi(`Copilot bound to ${product.title}. Interactive Copilot drawer activates in Plan 2.`, `تم ربط المساعد بالمنتج ${product.title}.`),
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
    tabsSection.setAttribute('aria-label', bi('Product details and return policy', 'تفاصيل المنتج وسياسة الإرجاع'));

    const tablist = el('div', 'platform-tablist');
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', bi('Product information', 'معلومات المنتج'));

    const specsTab = el('button', 'platform-tab', bi('Specifications', 'المواصفات'));
    specsTab.type = 'button';
    specsTab.id = 'pdp-tab-specs';
    specsTab.dataset.tab = 'specs';
    specsTab.setAttribute('role', 'tab');
    specsTab.setAttribute('aria-selected', 'true');
    specsTab.tabIndex = 0;

    const policyTab = el('button', 'platform-tab', bi('Return & Exchange Policy', 'سياسة الإرجاع والاستبدال'));
    policyTab.type = 'button';
    policyTab.id = 'pdp-tab-policy';
    policyTab.dataset.tab = 'policy';
    policyTab.setAttribute('role', 'tab');
    policyTab.setAttribute('aria-selected', 'false');
    policyTab.tabIndex = -1;

    const careTab = el('button', 'platform-tab', bi('Care & Compatibility', 'العناية والتوافق'));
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
      bi(
        `${product.title}${product.brand ? ` by ${product.brand}` : ''} · Collection: ${product.collection} · Category: ${product.kind}${product.device ? ` · Device: ${product.device}` : ''}.`,
        `${product.title}${product.brand ? ` من ${product.brand}` : ''} · القسم: ${collectionLabel(product.collection, product.collection)}${Object.hasOwn(arabicProductKinds, product.kind) ? ` · الفئة: ${arabicProductKinds[product.kind]}` : ''}${product.device ? ` · الجهاز: ${product.device}` : ''}.`
      )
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
      badge ? `${badge.badge_label} (${badge.policy_version})` : bi('Standard Sightcart return policy', 'سياسة الإرجاع العامة في سايت كارت')
    );
    const polText = el(
      'p',
      'pdp-tabpanel__text',
      badge?.details || bi('Eligible within the active policy window for your order creation date.', 'يمكن الإرجاع خلال المهلة المحددة في السياسة السارية عند إنشاء طلبك.')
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
        el('p', 'pdp-tabpanel__text muted', bi(`Verified compatibility: ${product.compatible_with.join(bi(', ', '، '))}`, `التوافق المؤكد: ${product.compatible_with.join('، ')}`))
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
        if (ev.key === (language === 'ar' ? 'ArrowLeft' : 'ArrowRight')) nextIdx = (idx + 1) % tabs.length;
        else if (ev.key === (language === 'ar' ? 'ArrowRight' : 'ArrowLeft')) nextIdx = (idx - 1 + tabs.length) % tabs.length;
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
