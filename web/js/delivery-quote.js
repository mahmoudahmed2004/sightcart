import { bi, locale } from './i18n.js';

const regionKey = 'sightcart:delivery-region';
const defaultRegion = 'cairo-giza';
const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
const regions = {
  'cairo-giza': {
    name: bi('Cairo and Giza', 'القاهرة والجيزة'),
    estimate: bi('2–3 business days', 'من يومين إلى ٣ أيام عمل'),
  },
  'other-egypt': {
    name: bi('Other governorates in Egypt', 'باقي المحافظات في مصر'),
    estimate: bi('3–5 business days', 'من ٣ إلى ٥ أيام عمل'),
  },
};

function savedRegion() {
  try {
    const region = localStorage.getItem(regionKey);
    if (Object.hasOwn(regions, region)) return region;
  } catch {
    // The estimate still works when browser storage is unavailable.
  }
  return defaultRegion;
}

let selectedRegion = savedRegion();

export function renderDeliveryQuote(subtotalCents) {
  const total = Number.isSafeInteger(subtotalCents) && subtotalCents >= 0
    ? usd.format(subtotalCents / 100)
    : '—';
  const options = Object.entries(regions).map(([value, region]) =>
    `<option value="${value}"${value === selectedRegion ? ' selected' : ''}>${region.name}</option>`
  ).join('');

  return `
    <div class="delivery-quote" data-delivery-quote>
      <label class="delivery-quote__destination">
        <span>${bi('Delivery area', 'منطقة التوصيل')}</span>
        <select data-delivery-region>${options}</select>
      </label>
      <p class="delivery-quote__estimate" aria-live="polite" aria-atomic="true">
        ${bi('Simulated delivery estimate', 'مدة التوصيل التقديرية في التجربة')}
        <strong data-delivery-estimate>${regions[selectedRegion].estimate}</strong>
      </p>
      <dl class="summary-rows">
        <div class="summary-row">
          <dt>${bi('Merchandise subtotal', 'المجموع الفرعي للمنتجات')}</dt>
          <dd class="mono"><bdi>${total}</bdi></dd>
        </div>
        <div class="summary-row">
          <dt>${bi('Shipping (free in demo)', 'الشحن (مجاني في التجربة)')}</dt>
          <dd class="mono"><bdi>${usd.format(0)}</bdi></dd>
        </div>
        <div class="summary-row summary-row--total">
          <dt>${bi('Demo order total', 'إجمالي الطلب التجريبي')}</dt>
          <dd><bdi>${total}</bdi></dd>
        </div>
      </dl>
      <p class="delivery-quote__note">${bi('No real charge. No items will be shipped.', 'لن تُخصم أي أموال ولن تُشحن أي منتجات.')}</p>
    </div>
  `;
}

function updateDeliveryRegion({ target }) {
  if (!target.matches?.('select[data-delivery-region]') || !Object.hasOwn(regions, target.value)) return;
  const estimate = target.closest('[data-delivery-quote]')?.querySelector('[data-delivery-estimate]');
  if (!estimate) return;

  selectedRegion = target.value;
  estimate.textContent = regions[selectedRegion].estimate;
  try {
    localStorage.setItem(regionKey, selectedRegion);
  } catch {
    // Keep the selection for the current page even when it cannot be saved.
  }
}

export function initDeliveryQuote() {
  document.addEventListener('change', updateDeliveryRegion);
}
