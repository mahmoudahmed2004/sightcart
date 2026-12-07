import { bi, language, locale, localizedProduct } from './i18n.js';

const storageKey = 'sightcart:saved-products';
const selectionLimit = 3;
const currency = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
const countFormat = new Intl.NumberFormat(locale);
const slugPattern = /^[a-z0-9][a-z0-9-]*$/i;
const seenProducts = new Map();
let state = readSavedState();
let announcement;

function readSavedState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    const products = Array.isArray(saved?.products)
      ? saved.products.filter((product) => typeof product?.slug === 'string' && slugPattern.test(product.slug))
      : [];
    const uniqueProducts = [...new Map(products.map((product) => [product.slug, product])).values()];
    const selected = Array.isArray(saved?.selected)
      ? [...new Set(saved.selected)].filter((slug) => uniqueProducts.some((product) => product.slug === slug))
      : [];
    return { products: uniqueProducts, selected: selected.slice(0, selectionLimit) };
  } catch {
    return { products: [], selected: [] };
  }
}

function persist() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Saving and comparing still work until the page closes.
  }
}

export function savedProductSlugs() {
  return state.products.map(({ slug }) => slug);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function productTitle(product) {
  return localizedProduct(product)?.title || bi('Saved product', 'منتج محفوظ');
}

function safeImage(value) {
  try {
    if (typeof value !== 'string' || !value.trim()) return '';
    const url = new URL(value, location.origin);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function productSnapshot(product) {
  return {
    slug: product.slug,
    title: product.title,
    title_ar: product.title_ar,
    description: product.description,
    material: product.material,
    material_ar: product.material_ar,
    dimensions: product.dimensions,
    dimensions_ar: product.dimensions_ar,
    image: safeImage(product.image || product.images?.[0]),
  };
}

function routeHref(route) {
  const params = new URLSearchParams();
  if (language === 'ar' || new URL(location.href).searchParams.has('lang')) params.set('lang', language);
  if (route.slug) params.set('product', route.slug);
  return params.size ? '/?' + params : '/';
}

function saveLabel(saved) {
  return saved ? bi('Saved', 'محفوظ') : bi('Save', 'حفظ');
}

export function renderSaveControl(product, { compact = false } = {}) {
  if (typeof product?.slug !== 'string' || !slugPattern.test(product.slug)) return '';
  seenProducts.set(product.slug, productSnapshot(product));
  const saved = state.products.some(({ slug }) => slug === product.slug);
  const title = productTitle(product);
  return `<button type="button" class="btn btn--outline saved-toggle${compact ? ' saved-toggle--compact' : ''}"
    data-saved-action="save" data-saved-slug="${escapeHtml(product.slug)}" aria-pressed="${saved}"
    aria-label="${escapeHtml(bi(`Save ${title}`, `حفظ ${title}`))}" title="${saveLabel(saved)}">
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.75"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v15l-6-4-6 4z"/></svg>
    <span data-saved-label${compact ? ' hidden' : ''}>${saveLabel(saved)}</span>
  </button>`;
}

function priceLabel(cents) {
  return Number.isFinite(cents) && cents >= 0 ? currency.format(cents / 100) : '';
}

function stockLabel(stock) {
  if (!Number.isInteger(stock) || stock < 0) return '';
  if (stock === 0) return bi('Out of stock', 'نفد المخزون');
  const count = countFormat.format(stock);
  return stock <= 3
    ? bi(`Only ${count} left`, `المتبقي ${count} فقط`)
    : bi(`In stock (${count})`, `متوفر (${count})`);
}

// Include only named substances or components stated in the catalog copy.
const materialClaims = [
  [/\bvelvet (?:accent )?chair\b/i, 'Velvet', 'مخمل'],
  [/\b(?:genuine leather strap|leather cover|leather (?:accent|dining) chair|hard leather ball|leather (?:uppers?|travel tote))\b/i, 'Leather', 'جلد'],
  [/\bfaux leather\b/i, 'Faux leather', 'جلد صناعي'],
  [/\breconstituted leather\b/i, 'Reconstituted leather', 'جلد معاد تشكيله'],
  [/\bbamboo spatula\b/i, 'Bamboo', 'الخيزران'],
  [/\bsilicone case\b/i, 'Silicone', 'سيليكون'],
  [/\b(?:made of wood|wood (?:frame|legs)|solid (?:birch wood|oak)|birch hardwood)\b/i, 'Wood', 'خشب'],
  [/\b(?:cast[ -]alumini?um|alumini?um (?:frame|wrapped))\b/i, 'Aluminum', 'ألمنيوم'],
  [/\bstainless[ -]steel\b/i, 'Stainless steel', 'فولاذ مقاوم للصدأ'],
  [/\b(?:glass (?:cap|shade)|clear (?:crystal )?glass|solid glass)\b/i, 'Glass', 'زجاج'],
  [/\bresin wicker\b/i, 'Resin wicker', 'خوص صناعي'],
  [/\b(?:polyester blend fabric|polyester with subtle washed look)\b/i, 'Polyester', 'بوليستر'],
  [/\bmarble base\b/i, 'Marble', 'رخام'],
  [/\blinen (?:hardback )?shade\b/i, 'Linen', 'كتان'],
  [/\bAB-grade porcelain\b/i, 'Porcelain', 'بورسلين'],
];

function materialLabel(product) {
  const explicit = bi(product.material, product.material_ar || product.material);
  if (typeof explicit === 'string' && explicit.trim()) return explicit;
  const copy = `${product.title || ''} ${product.description || ''}`;
  return materialClaims.filter(([pattern]) => pattern.test(copy))
    .map(([, english, arabic]) => bi(english, arabic)).join(bi(', ', '، '));
}

const number = String.raw`(\d+(?:\.\d+)?)`;
const measurement = number + String.raw`\s*["”″'‘’]+\s*([WDH])`;
const labeledDimensions = new RegExp(`\\b${measurement}\\s*[x×]\\s*${measurement}\\s*[x×]\\s*${measurement}\\b`, 'i');
const measuredDimensions = new RegExp(`\\b${number}\\s*[x×]\\s*${number}\\s*[x×]\\s*${number}\\s*(inches|cm|mm)\\b`, 'gi');
const directionLabels = { W: 'عرض', D: 'عمق', H: 'ارتفاع' };
const unitLabels = { inches: 'بوصة', cm: 'سم', mm: 'مم' };

function dimensionLabel(product) {
  const explicit = bi(product.dimensions, product.dimensions_ar || product.dimensions);
  if (typeof explicit === 'string' && explicit.trim()) return explicit;
  const source = `${product.description || ''} ${product.title || ''}`;
  const labeled = source.match(labeledDimensions);
  if (labeled) {
    const axes = [[labeled[1], labeled[2]], [labeled[3], labeled[4]], [labeled[5], labeled[6]]];
    return axes.map(([length, axis]) => bi(
      `${length}″ ${axis.toUpperCase()}`,
      `${countFormat.format(length)} ${unitLabels.inches} ${directionLabels[axis.toUpperCase()]}`,
    )).join(' × ');
  }
  const measurements = [...source.matchAll(measuredDimensions)];
  // Copy with several measurement sets needs more context than a single cell can supply.
  if (measurements.length !== 1) return '';
  const [, a, b, c, unit] = measurements[0];
  const lengths = [a, b, c].map((length) => countFormat.format(length)).join(' × ');
  return `${lengths} ${bi(unit, unitLabels[unit.toLowerCase()])}`;
}

function renderSavedCard(product, href) {
  const selected = state.selected.includes(product.slug);
  const atLimit = !selected && state.selected.length >= selectionLimit;
  const title = productTitle(product);
  const slug = escapeHtml(product.slug);
  const image = safeImage(product.image || product.images?.[0]);
  return `<li class="saved-card">
    <a class="saved-card__product" href="${escapeHtml(href)}">
      ${image ? `<img src="${escapeHtml(image)}" alt="" width="64" height="64" loading="lazy" decoding="async">` : ''}
      <span><strong><bdi>${escapeHtml(title)}</bdi></strong>
      ${priceLabel(product.price_cents) ? `<span><bdi>${escapeHtml(priceLabel(product.price_cents))}</bdi></span>` : ''}
      </span>
    </a>
    <div class="saved-card__actions">
      <button type="button" class="btn btn--outline btn--sm saved-compare-toggle" data-saved-action="compare" data-saved-slug="${slug}"
        aria-pressed="${selected}"${atLimit ? ' aria-disabled="true" aria-describedby="saved-selection-count"' : ''}
        aria-label="${escapeHtml(bi(`Compare ${title}`, `مقارنة ${title}`))}">
        ${selected ? bi('Selected', 'محدد') : bi('Compare', 'مقارنة')}
      </button>
      <button type="button" class="btn btn--subtle btn--sm" data-saved-action="remove" data-saved-slug="${slug}"
        aria-label="${escapeHtml(bi(`Remove ${title}`, `إزالة ${title}`))}">${bi('Remove', 'إزالة')}</button>
    </div>
  </li>`;
}

function renderComparison(products, buildHref) {
  if (products.length < 2) return '';
  const columns = products.map((product) => `<th scope="col">
    <a href="${escapeHtml(buildHref({ view: 'product', slug: product.slug }))}"><bdi>${escapeHtml(productTitle(product))}</bdi></a>
  </th>`).join('');
  const rows = [
    [bi('Price', 'السعر'), (product) => priceLabel(product.price_cents)],
    [bi('Material', 'الخامة'), materialLabel],
    [bi('Dimensions', 'الأبعاد'), dimensionLabel],
    [bi('Stock', 'المخزون'), (product) => stockLabel(product.stock)],
  ].map(([label, value]) => `<tr><th scope="row">${label}</th>${
    products.map((product) => {
      const detail = value(product);
      return detail
        ? `<td><bdi>${escapeHtml(detail)}</bdi></td>`
        : `<td class="saved-comparison__missing">${bi('Not available', 'غير متاح')}</td>`;
    }).join('')
  }</tr>`).join('');
  return `<section class="saved-comparison" aria-labelledby="saved-comparison-heading">
    <h2 id="saved-comparison-heading" tabindex="-1">${bi('Product comparison', 'مقارنة المنتجات')}</h2>
    <div class="saved-comparison__scroll" tabindex="0" role="region" aria-labelledby="saved-comparison-heading">
      <table aria-labelledby="saved-comparison-heading">
        <thead><tr><th scope="col">${bi('Details', 'التفاصيل')}</th>${columns}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </section>`;
}

export function renderSavedProducts(products = [], { buildHref = routeHref, loading = false } = {}) {
  const current = new Map(products.filter(Boolean).map((product) => [product.slug, product]));
  const saved = state.products.map((snapshot) => {
    const product = current.get(snapshot.slug);
    return product ? { ...snapshot, ...product } : snapshot;
  });
  const compared = state.selected.map((slug) => saved.find((product) => product.slug === slug));
  const count = countFormat.format(compared.length);
  const reachedLimit = compared.length >= selectionLimit;
  const selectionMessage = reachedLimit
    ? bi('3 selected. Deselect a product to compare another.', 'تم تحديد ٣ منتجات. ألغِ تحديد أحدها لإضافة منتج آخر.')
    : bi(`${count} of 3 selected`, `تم تحديد ${count} من ٣`);
  return `<div class="container view-stack saved-view">
    <header class="saved-view__head">
      <h1 id="saved-products-heading" tabindex="-1">${bi('Saved products', 'المنتجات المحفوظة')}</h1>
      <a class="btn btn--outline btn--sm" href="${escapeHtml(buildHref({ view: 'catalog' }))}">${bi('Browse catalog', 'تصفّح الكتالوج')}</a>
    </header>
    ${saved.length ? `
      <div class="saved-view__selection">
        <p>${bi('Select 2 or 3 products to compare side by side.', 'حدّد منتجين أو ثلاثة للمقارنة جنبًا إلى جنب.')}</p>
        <div><span id="saved-selection-count">${selectionMessage}</span>
          ${compared.length >= 2 ? `<a href="#saved-comparison-heading" data-scroll-target="saved-comparison-heading">${bi('View comparison', 'عرض المقارنة')}</a>` : ''}
        </div>
      </div>
      ${loading ? `<p class="saved-view__loading" role="status">${bi('Updating product details…', 'جارٍ تحديث تفاصيل المنتجات…')}</p>` : ''}
      <ul class="saved-view__list">${saved.map((product) => renderSavedCard(product, buildHref({ view: 'product', slug: product.slug }))).join('')}</ul>
      ${renderComparison(compared, buildHref)}
    ` : `<div class="empty-state"><h2 class="empty-state__title">${bi('No saved products yet', 'لا توجد منتجات محفوظة بعد')}</h2>
      <p class="empty-state__desc">${bi('Save products while browsing to find them here later.', 'احفظ المنتجات أثناء التصفّح لتجدها هنا لاحقًا.')}</p></div>`}
  </div>`;
}

function updateSaveControls() {
  for (const button of document.querySelectorAll('[data-saved-action="save"]')) {
    const saved = state.products.some(({ slug }) => slug === button.dataset.savedSlug);
    button.setAttribute('aria-pressed', String(saved));
    button.title = saveLabel(saved);
    const label = button.querySelector('[data-saved-label]');
    if (label) label.textContent = saveLabel(saved);
  }
}

export function initSavedProducts({ onChange = () => {} } = {}) {
  if (announcement) return;
  announcement = document.createElement('div');
  announcement.className = 'saved-announcement';
  announcement.setAttribute('role', 'status');
  document.body.append(announcement);
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-saved-action]');
    if (!button) return;
    const { savedAction: action, savedSlug: slug } = button.dataset;
    const index = state.products.findIndex((product) => product.slug === slug);
    const product = state.products[index] || seenProducts.get(slug);
    if (!product) return;
    event.preventDefault();

    let message;
    if (action === 'compare') {
      if (index < 0 || button.getAttribute('aria-disabled') === 'true') return;
      if (state.selected.includes(slug)) {
        state.selected = state.selected.filter((selected) => selected !== slug);
      } else {
        if (state.selected.length >= selectionLimit) return;
        state.selected.push(slug);
      }
      const count = countFormat.format(state.selected.length);
      message = bi(`Selected products: ${count} of 3`, `المنتجات المحددة: ${count} من ٣`);
    } else if (index >= 0) {
      state.products.splice(index, 1);
      state.selected = state.selected.filter((selected) => selected !== slug);
      message = bi(`Removed ${productTitle(product)}`, `تمت إزالة ${productTitle(product)}`);
    } else if (action === 'save') {
      state.products.push(product);
      message = bi(`Saved ${productTitle(product)}`, `تم حفظ ${productTitle(product)}`);
    } else {
      return;
    }

    persist();
    const hadFocus = document.activeElement === button;
    onChange({ type: action === 'compare' ? 'compare' : 'save', slug });
    updateSaveControls();
    announcement.textContent = message;
    if (hadFocus && !button.isConnected) {
      const nextSlug = action === 'remove' ? state.products[Math.min(index, state.products.length - 1)]?.slug : slug;
      const replacement = document.querySelector(`[data-saved-action="${action}"][data-saved-slug="${nextSlug}"]`)
        || document.getElementById('saved-products-heading');
      replacement?.focus({ preventScroll: true });
    }
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey && event.key !== null) return;
    state = readSavedState();
    onChange({ type: 'storage' });
    updateSaveControls();
  });
}
