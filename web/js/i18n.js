const localeKey = 'sightcart:language';
const requestedLanguage = new URL(location.href).searchParams.get('lang');

function savedLanguage() {
  try {
    return localStorage.getItem(localeKey);
  } catch {
    return null;
  }
}

export const language = ['ar', 'en'].includes(requestedLanguage)
  ? requestedLanguage
  : savedLanguage() === 'ar' ? 'ar' : 'en';
export const locale = language === 'ar' ? 'ar-EG' : 'en-US';
export const bi = (english, arabic) => language === 'ar' ? arabic : english;

document.documentElement.lang = language;
document.documentElement.dir = bi('ltr', 'rtl');
try {
  localStorage.setItem(localeKey, language);
} catch {
  // A language link still works when browser storage is unavailable.
}

const collections = {
  computers: 'الحواسيب',
  phones: 'الهواتف',
  tablets: 'الأجهزة اللوحية',
  audio: 'الأجهزة الصوتية',
  accessories: 'الإكسسوارات',
  workspace: 'المكتب والإضاءة',
  kitchen: 'المطبخ والسفرة',
  sports: 'الرياضة والأنشطة الخارجية',
  home: 'المنزل والمعيشة',
  beauty: 'الجمال والعناية',
  style: 'الأزياء والحقائب',
  pantry: 'المواد الغذائية',
  pets: 'الحيوانات الأليفة',
};

export function collectionLabel(key, englishFallback = key) {
  return language === 'ar' && Object.hasOwn(collections, key) ? collections[key] : englishFallback;
}

const statuses = {
  pending: 'بانتظار الدفع',
  paid: 'تم الدفع',
  shipped: 'تم الشحن',
  delivered: 'تم التوصيل',
  cancelled: 'ملغى',
  canceled: 'ملغى',
  expired: 'انتهت المهلة',
  refunded: 'تم الاسترداد',
  awaiting_review: 'بانتظار المراجعة',
  needs_customer_info: 'بانتظار معلومات منك',
  completed: 'مكتمل',
  clarification_limit: 'انتهت محاولات الاستيضاح',
  idle: 'جاهز',
  executed: 'تم التنفيذ',
  duplicate_noop: 'تمت المعالجة بالفعل',
  rejected_recorded: 'تم تسجيل الرفض',
  needs_human_review: 'يتطلب مراجعة بشرية',
  auto_approve: 'قبول تلقائي',
  auto_reject: 'رفض تلقائي',
  request_customer_info: 'طلب معلومات من العميل',
  approved: 'مقبول',
  approved_waiting_receipt: 'مقبول وبانتظار الاستلام',
  rejected: 'مرفوض',
  sellable: 'صالح للبيع',
  defective: 'معيب',
  damaged_in_transit: 'تالف أثناء الشحن',
  active: 'نشط',
  return: 'إرجاع',
  exchange: 'استبدال',
  refund_compensation: 'تعويض برصيد المتجر',
  cancel: 'إلغاء',
  ops_reviewer: 'مراجع العمليات',
  customer: 'عميل',
};

export function statusLabel(value) {
  return language === 'ar' && Object.hasOwn(statuses, value) ? statuses[value] : value;
}

export function localizedProduct(product) {
  if (language === 'en' || !product || (!product.title_ar && !product.description_ar)) return product;
  return {
    ...product,
    title: product.title_ar || product.title,
    description: product.description_ar || product.description,
  };
}

const shellMessages = {
  'Skip to main content': 'انتقل إلى المحتوى الرئيسي',
  'Sightcart home': 'الصفحة الرئيسية لـ Sightcart',
  'Collections': 'الأقسام',
  'Search the catalog': 'ابحث في الكتالوج',
  'Search catalog, e.g. table lamp, velvet chair…': 'ابحث عن كرسي مخمل، مصباح طاولة…',
  'Clear search text': 'امسح نص البحث',
  'Submit search': 'ابحث',
  'Open Product and Policy Copilot': 'افتح مساعد المنتجات والسياسات',
  'Copilot': 'المساعد',
  'Profile': 'حسابي',
  'My account': 'حسابي',
  'Ops': 'العمليات',
  'Sign in or switch demo persona': 'سجّل الدخول أو بدّل الحساب التجريبي',
  'Sign in': 'تسجيل الدخول',
  'Shopping bag, 0 items': 'سلة التسوّق فارغة',
  'Loading Sightcart catalog…': 'جارٍ تحميل الكتالوج…',
  'Visual retrieval & sandbox commerce · Simulated checkout, no payment card':
    'تسوّق بالصورة · إتمام الطلب للتجربة بدون بطاقة دفع',
  'Footer links': 'روابط أسفل الصفحة',
};

export function initializeLocaleShell(translateStorefront) {
  const translate = (text) => bi(
    text,
    Object.hasOwn(shellMessages, text) ? shellMessages[text] : translateStorefront(text)
  );
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = translate(node.textContent);
  }
  for (const node of document.querySelectorAll('[data-i18n-attrs]')) {
    for (const attribute of node.dataset.i18nAttrs.split(' ')) {
      node.setAttribute(attribute, translate(node.getAttribute(attribute)));
    }
  }
}

export function languageSwitchHref(currentUrl = location.href) {
  const url = new URL(currentUrl, location.origin);
  url.searchParams.set('lang', bi('ar', 'en'));
  return url.pathname + url.search + url.hash;
}
