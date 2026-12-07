import { bi } from './i18n.js';

export function renderAboutView() {
  return `
    <section class="about-view container view-stack" aria-labelledby="about-heading">
      <nav class="breadcrumb about-breadcrumb" aria-label="Breadcrumb">
        <a href="/">${bi('Home', 'الرئيسية')}</a>
        <span class="about-breadcrumb__sep" aria-hidden="true">/</span>
        <span aria-current="page">${bi('About', 'عن سايت كارت')}</span>
      </nav>

      <header class="about-hero">
        <h1 id="about-heading" class="editorial-title about-hero__title">
          ${bi(
            'How Sightcart search works',
            'كيف يعمل البحث في سايت كارت؟'
          )}
        </h1>
        <p class="about-hero__lead">
          ${bi(
            'Sightcart is a demo store with photo search. Start with a photo, refine with a few words, or check store policies in plain language.',
            'سايت كارت متجر تجريبي يتيح البحث بالصورة. ارفع صورة لغرفة أو قطعة أثاث، أضف بضع كلمات إن شئت، أو راجع سياسات المتجر بلغة واضحة.'
          )}
        </p>
        <div class="about-actions">
          <a class="btn btn--cobalt" href="/?view=visual">
            ${bi('Try photo search', 'جرّب البحث بالصور')}
          </a>
          <a class="btn btn--outline" href="/">
            ${bi('Back to home', 'العودة إلى الرئيسية')}
          </a>
        </div>
      </header>

      <section class="about-section" aria-labelledby="about-retrieval-heading">
        <div class="about-section__head">
          <h2 id="about-retrieval-heading" class="about-section__title">
            ${bi('How search and policy lookup work', 'كيف يعمل البحث ومساعد السياسات')}
          </h2>
        </div>

        <div class="about-grid">
          <article class="about-card">
            <p class="about-card__kicker">${bi('Visual retrieval', 'البحث البصري')}</p>
            <h3 class="about-card__title">${bi('SigLIP 2 image matching', 'المطابقة البصرية عبر SigLIP 2')}</h3>
            <p class="about-card__body">
              ${bi(
                'Compares image similarities across the catalog by form, palette, and texture. Optional words can be added alongside a photo to guide results toward a preferred material, color, or style.',
                'يقارن التشابه البصري بين صورتك وقطع الكتالوج من حيث الشكل واللون والخامة، مع إمكانية إضافة كلمات اختيارية لتوجيه النتائج نحو لون أو خامة أو طراز محدد.'
              )}
            </p>
          </article>

          <article class="about-card">
            <p class="about-card__kicker">${bi('Catalog text ranking', 'ترتيب البحث النصي')}</p>
            <h3 class="about-card__title">${bi('LightGBM LambdaRank', 'إعادة الترتيب عبر LightGBM LambdaRank')}</h3>
            <p class="about-card__body">
              ${bi(
                'Reranks English catalog search results. Arabic queries use a separate match against the Arabic catalog.',
                'يعيد ترتيب نتائج البحث بالإنجليزي. البحث بالعربي يطابق كلماتك مع بيانات الكتالوج العربية.'
              )}
            </p>
          </article>

          <article class="about-card">
            <p class="about-card__kicker">${bi('Policy Copilot', 'مساعد السياسات')}</p>
            <h3 class="about-card__title">${bi('Hybrid RAG + FlashRank', 'الاسترجاع الهجين مع FlashRank')}</h3>
            <p class="about-card__body">
              ${bi(
                'Finds relevant store-policy and contract excerpts with hybrid keyword and semantic retrieval, then reranks those passages with FlashRank before answering.',
                'يستخرج مقاطع السياسات والعقود ذات الصلة عبر البحث اللفظي والدلالي معاً، ثم يعيد FlashRank ترتيب المقاطع قبل صياغة الإجابة.'
              )}
            </p>
          </article>
        </div>
      </section>

      <section class="about-section" aria-labelledby="about-limits-heading">
        <div class="about-section__head">
          <h2 id="about-limits-heading" class="about-section__title">
            ${bi('What to keep in mind', 'نقاط مهمة عن هذه النسخة')}
          </h2>
        </div>

        <div class="about-notices">
          <article class="about-notice">
            <h3 class="about-notice__title">
              ${bi('Payments are simulated', 'المدفوعات تجريبية فقط')}
            </h3>
            <p class="about-notice__body">
              ${bi(
                'Checkout is a demonstration flow only. No real payment is charged, processed, or fulfilled.',
                'إتمام الطلب للتجربة فقط. لا تُخصم أموال ولا تُشحن منتجات.'
              )}
            </p>
          </article>

          <article class="about-notice">
            <h3 class="about-notice__title">
              ${bi('Image matches are not exact guarantees', 'المطابقة البصرية لا تضمن تطابقاً تاماً')}
            </h3>
            <p class="about-notice__body">
              ${bi(
                'Visual search surfaces close catalog lookalikes rather than guaranteed exact products. Always verify dimensions, materials, and finish on the product page.',
                'يعرض البحث البصري أقرب القطع تشابهاً في الكتالوج ولا يضمن مطابقة المنتج نفسه تماماً. راجع المقاسات والخامات والتشطيب في صفحة المنتج.'
              )}
            </p>
          </article>
        </div>
      </section>

    </section>
  `.trim();
}
