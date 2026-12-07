# Demo walkthrough | شرح الديمو

[Back to Sightcart](../README.md) · [Architecture](platform-architecture.md) · [Evaluation](evaluation.md)

Start the local app with demo mode enabled. The current desktop UI can switch between English and Arabic without changing the active page. The catalog, checkout and delivery estimates are simulated.

## From a photo to a product

1. Open **Photo search** and choose a JPEG, PNG, or WebP file. Drag a box around the object you want to compare, or search using the whole image.
2. Add words such as **brown leather chair** or **كرسي جلد بني** to steer the visual ranking, then open a product to check its details.
3. Use **Saved** to keep products in this browser and compare up to three. Prices and stock are fetched from the demo catalog, and missing material or size data is marked unavailable.

| Choose the object in the photo | Refine visual matches in Arabic |
| --- | --- |
| ![Arabic photo-crop editor with a selected rectangle around part of the chair](images/crop-ar.webp) | ![Arabic visual search results with a brown leather chair and a text refinement](images/photo-results-ar.webp) |

[Arabic storefront screenshot](images/storefront-ar.webp) · [Side-by-side product comparison](images/comparison-en.webp)

## From a policy question to human review

1. In **My account → Sign in / Demo**, choose **Ava Lin**, then open **Profile** from the same menu. Find the delivered audio order on policy `v1.0` and use **Ask Copilot**. Ask about the fee for returning opened headphones. The answer shows which policy version it used and a citation you can expand.
2. Switch to **Liam Vance** and open **Start return / exchange** next to the delivered order. Submit a standard return. This seeded account’s prior return count routes the request to a reviewer.
3. Switch to **Morgan Reyes** and open **Ops** from **My account** or at `/ops`. Inspect the pending case, its resolution controls, and the settlement and stock records.

![Arabic Copilot response with a redacted email, a v1.0 policy lock, and the original citation excerpt](images/copilot-ar.webp)

![Merchant operations console showing a seeded return pending human review](images/ops-en.webp)

## تجربة سريعة بالعربي

- اختار **العربية** من الهيدر. جرّب **بحث بالصورة**، وحدّد جزء من الصورة قبل ما تدور. اكتب «كرسي جلد بني» لو عايز ترتّب النتائج حسب الوصف كمان.
- احفظ منتجين وافتح **المحفوظات** عشان تقارن السعر والتوفر والخامة والمقاس حسب البيانات المتاحة.
- من **حسابي** اختار حساب Ava التجريبي واسأل المساعد كتابةً عن رسوم المرتجع. الرد بالعربي للأسئلة المدعومة، والاقتباس بيتعرض بلغة المستند.
- حساب Liam بيوضح إزاي طلب المرتجع ينتقل للمراجعة، وحساب Morgan بيفتح لوحة **العمليات** عشان تشوف الخطوة دي من ناحية التاجر.

All screenshots were captured from the local app using seeded demo accounts and catalog fixtures. [Photo credits](photo-credits.md)
