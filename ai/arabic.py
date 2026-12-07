"""Offline Arabic Copilot answers grounded in the existing English index."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

from ai.corpus import _care_guidance
from ai.knowledge_index import ScoredChunk
from policy_catalog import CollectionReturnRule, PolicyVersion, policy_spec, rule_for_item
from vendor.product_reranker.store import Product

Language = Literal["en", "ar"]
_Topic = Literal["returns", "cap", "compatibility", "care", "price"]
_ARABIC_LETTER = re.compile(r"[ء-يٱ-ۓ]")
_NORMALIZE = str.maketrans(
    "أإآٱىة٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹",
    "اااايه01234567890123456789",
)
_MARKS = re.compile(r"[ـ\u0610-\u061a\u064b-\u065f\u0670]")
_ALTERNATE_VERSION_MARKERS = {
    "v1.0": re.compile(
        r"\bv2(?:\.0)?\b|(?<!\d)(?:15|22|7)\s+(?:يوم|ايام)|(?<!\d)10\s*[%٪]|(?<!\d)150\s+دولار"
    ),
    "v2.0": re.compile(r"\bv1(?:\.0)?\b|(?<!\d)14\s+(?:يوم|ايام)|(?<!\d)200\s+دولار"),
}
_V1 = re.compile(r"\bv1(?:\.0)?\b", re.ASCII)
_V2 = re.compile(r"\bv2(?:\.0)?\b", re.ASCII)
_COMPARISON = re.compile(
    r"الفرق|مقارنه|قارن|اتغير|تغير|الاصدارين|\b(?:compare|difference|changed|versus|vs)\b"
)
_CAP = re.compile(
    r"(?:سقف|الحد الاقصي|الحد الاعلي)\s+(?:ل[ل]?|ال)?(?:استرداد|ارجاع)"
    r"|موافقه تلقائي|\b(?:approval cap|auto[- ]refund cap)\b"
)
_RETURNS = re.compile(
    r"رجاع|مرتجع|رجع|رد (?:المبلغ|الفلوس)|استرداد|استرجاع|استبدال|تبديل|اعاده التخزين"
    r"|\b(?:returns?|refunds?|restocking|exchange)\b"
)
_DEFECT = re.compile(r"معيب|عطل|تالف|فيه عيب|باظ|\b(?:defect(?:ive)?|broken|damaged)\b")
_NO_DEFECT = re.compile(r"غير معيب|مفيش عيب|بدون عيب|سليم|\b(?:non[- ]defective|not defective)\b")
_COMPATIBILITY = re.compile(r"توافق|يناسب|يشتغل مع|يعمل مع|\b(?:compatibility|compatible|fit)\b")
_CARE = re.compile(r"تنظيف|انظف|نظافه|اغسل|العنايه|اعتني|صيانه|\b(?:care|clean|wash|maintain)\b")
_PRICE = re.compile(r"سعر|بكام|بكم|تكلفه المنتج|\b(?:price|how much)\b")
_FEE = re.compile(r"رسوم|خصم|\b(?:fee|charge)\b")
_COLLECTION_ALIASES = (
    ("gift_card", r"بطاق(?:ه|ات) الهدايا|بطاق(?:ه|ات) هدي|\bgift cards?\b"),
    (
        "audio",
        r"سماع(?:ه|ات)|الكترونيات|الاجهزه الالكترونيه"
        r"|\b(?:audio|earbuds?|headphones?|electronics|speakers?)\b",
    ),
    ("computers", r"حاسوب|حواسيب|كمبيوتر|لابتوب|لاب توب|\b(?:computers?|laptops?)\b"),
    ("phones", r"تليفون|موبايل|جوال|هاتف|ايفون|\b(?:phones?|smartphones?|iphone)\b"),
    ("tablets", r"ايباد|تابلت|لوحي|\b(?:tablets?|ipad)\b"),
    ("beauty", r"تجميل|عنايه شخصيه|مستحضرات العنايه|ماسكارا|\b(?:beauty|skincare|personal care|mascara)\b"),
    ("pantry", r"اغذيه|مواد غذائيه|مستهلكات|قهوه|بن القهوه|\b(?:pantry|consumables?|coffee|snacks?)\b"),
    ("accessories", r"اكسسوار|ملحقات|\baccessories\b"),
    ("home", r"اثاث|منزلي|منزل|\b(?:home|furniture)\b"),
    ("kitchen", r"مطبخ|\bkitchen\b"),
    ("sports", r"رياضه|رياضي|\bsports\b"),
    ("workspace", r"مكتب|\bworkspace\b"),
)
_SKU_TOPICS = {"compatibility", "care", "price"}
_RETRIEVAL_QUESTIONS = {
    "returns": "What is the return window, eligibility and opened restocking fee?",
    "cap": "What is the auto-refund approval cap and when is human review required?",
    "compatibility": "What devices are listed as compatible with this product?",
    "care": "How should I clean and care for this product?",
    "price": "What is the listed price of this product?",
}
NO_ARABIC_EVIDENCE = (
    "ليست لدي معلومات موثّقة للإجابة عن هذا السؤال. "
    "يمكنك مراجعة تفاصيل طلبك في حسابك أو التواصل مع دعم Sightcart."
)


def has_arabic(text: str) -> bool:
    """Detect Arabic letters without letting punctuation or numbers decide the language."""
    return bool(_ARABIC_LETTER.search(text))


def _normalize(text: str) -> str:
    return _MARKS.sub("", text).translate(_NORMALIZE).lower()


def leaks_policy_version(answer: str, version: PolicyVersion) -> bool:
    return bool(_ALTERNATE_VERSION_MARKERS[version].search(_normalize(answer)))


@dataclass(frozen=True, slots=True)
class ArabicQuestion:
    topic: _Topic
    collection: str | None
    comparison: bool
    version: PolicyVersion | None
    defective: bool

    @property
    def sku_topic(self) -> bool:
        return self.topic in _SKU_TOPICS

    @property
    def retrieval_query(self) -> str:
        query = _RETRIEVAL_QUESTIONS[self.topic]
        if self.topic == "returns" and self.defective:
            query += " Defective items damaged in transit."
        return query


def parse_question(sanitized_query: str) -> ArabicQuestion | None:
    query = _normalize(sanitized_query)
    v1, v2 = _V1.search(query), _V2.search(query)
    comparison = bool((v1 and v2) or _COMPARISON.search(query))
    collection = next((name for name, alias in _COLLECTION_ALIASES if re.search(alias, query)), None)
    topic: _Topic
    if _CAP.search(query):
        topic = "cap"
    elif _RETURNS.search(query) or (collection and _FEE.search(query) and "شحن" not in query):
        topic = "returns"
    elif _COMPATIBILITY.search(query):
        topic = "compatibility"
    elif _CARE.search(query):
        topic = "care"
    elif _PRICE.search(query):
        topic = "price"
    elif v1 or v2 or (collection and comparison):
        topic = "returns"
    else:
        return None
    version: PolicyVersion | None = "v1.0" if v1 and not v2 else "v2.0" if v2 and not v1 else None
    return ArabicQuestion(
        topic, collection, comparison and topic not in _SKU_TOPICS, version,
        bool(_DEFECT.search(query) and not _NO_DEFECT.search(query)),
    )


@dataclass(frozen=True, slots=True)
class ArabicEvidence:
    answer: str
    doc_id: str
    version: str
    snippet: str

    def citation(self) -> dict[str, str]:
        return {"doc_id": self.doc_id, "version": self.version, "snippet": self.snippet}


def _return_rule_text(rule: CollectionReturnRule) -> tuple[str, str]:
    if rule.tier == "gift_card":
        return "Gift Cards", "بطاقات الهدايا غير قابلة للإرجاع أو استرداد قيمتها."
    if rule.tier == "personal_care":
        return (
            "Beauty & Personal Care",
            f"يمكن إرجاع منتجات التجميل والعناية الشخصية خلال {rule.window_days} يومًا "
            "إذا بقيت مختومة من المصنع.",
        )
    if rule.tier == "consumable":
        days = "أيام" if rule.window_days < 11 else "يومًا"
        return (
            "Pantry & Consumables",
            f"يمكن إرجاع المواد الغذائية والاستهلاكية خلال {rule.window_days} {days} "
            "فقط إذا كانت معيبة أو تضررت أثناء الشحن.",
        )

    label = "Standard"
    category = "المنتجات العادية"
    if rule.tier == "electronics":
        label = "Electronics"
        category = "الإلكترونيات"
        if rule.version == "v2.0":
            defective = rule.fact_id.endswith(".defect")
            label = "Electronics (Defective)" if defective else "Electronics (Non-Defective)"
            category = "الإلكترونيات المعيبة" if defective else "الإلكترونيات غير المعيبة"
    fee = f"{rule.restocking_fee_bps / 100:g}%"
    answer = f"مهلة إرجاع {category} {rule.window_days} يومًا. "
    if rule.restocking_fee_bps:
        answer += (
            f"تُخصم رسوم إعادة تخزين قدرها {fee} عند استرداد قيمة العبوة المفتوحة. "
            "الرسوم 0% للعبوة غير المفتوحة أو عند اختيار الاستبدال الذكي بمنتج متاح."
        )
    else:
        answer += f"رسوم إعادة التخزين {fee}."
    return label, answer


def _is_rule_row(line: str, label: str, rule: CollectionReturnRule) -> bool:
    fields = [part.strip() for part in line.strip("|").split("|")]
    if len(fields) < 6 or fields[0] != f"**{label}**":
        return False
    if rule.returnable:
        matches_terms = (
            fields[2] == f"{rule.window_days} days"
            and fields[3] == f"{rule.goodwill_days} days"
            and fields[4].startswith(f"{rule.restocking_fee_bps / 100:g}%")
        )
        if rule.restocking_fee_bps:
            return matches_terms and "0% unopened" in fields[4] and "**Waived to 0%**" in fields[5]
        return matches_terms
    return fields[2] == "Non-returnable"


def policy_answer(
    question: ArabicQuestion,
    version: PolicyVersion,
    collection: str | None,
    product: Product | None,
    docs: dict[str, ScoredChunk],
) -> ArabicEvidence | None:
    """Require an actual matching policy row or clause from the selected version."""
    candidates = (
        (doc_id, item.chunk.text.splitlines())
        for doc_id, item in docs.items()
        if item.chunk.doc_kind == "policy"
        and item.chunk.policy_version == version
        and item.chunk.source == f"policies/{version}.md"
    )
    if question.topic == "cap":
        dollars = policy_spec(version).auto_refund_cap_cents / 100
        answer = (
            f"يمكن الموافقة تلقائيًا على عمليات الاسترداد المؤهلة حتى {dollars:g} دولارًا "
            "إذا لم توجد أسباب تستوجب المراجعة. المبالغ الأعلى تحتاج إلى مراجعة من فريق العمليات."
        )
        for doc_id, lines in candidates:
            for line in lines:
                if "**Auto-Refund Cap:**" in line and f"${dollars:.2f}" in line:
                    return ArabicEvidence(answer, doc_id, version, line)
        return None

    is_gift_card = collection == "gift_card"
    rule = rule_for_item(
        version,
        "accessories" if is_gift_card else collection or "accessories",
        opened=True,
        is_defect=question.defective or collection == "pantry",
        tags=("gift_card",) if is_gift_card else product.tags if product else (),
        kind=product.kind if product else "",
    )
    label, answer = _return_rule_text(rule)
    if collection is None:
        answer += " تختلف شروط الفئات الأخرى، ويمكنك تحديد الفئة للحصول على تفاصيلها."
    for doc_id, lines in candidates:
        for line in lines:
            if _is_rule_row(line, label, rule):
                return ArabicEvidence(answer, doc_id, version, line)
    return None


_CARE_AR = {
    "computers": "امسح السطح الخارجي بقطعة قماش من الألياف الدقيقة الجافة وتجنّب الرطوبة والمذيبات الكاشطة.",
    "beauty": "احفظ المنتج في مكان بارد وجاف بعيدًا عن ضوء الشمس المباشر.",
    "pantry": "افحص أختام العبوة عند الاستلام واحفظ المنتج في مكان بارد وجاف.",
    "home": "أزل الغبار عن الأسطح بقطعة قماش ناعمة وجافة واتبع تعليمات العناية المرفقة.",
    "sports": "نظّف المعدّات بلطف بقطعة قماش مبللة واتركها تجف في الهواء بعيدًا عن الحرارة المباشرة.",
}


def product_answer(
    question: ArabicQuestion,
    product: Product,
    docs: dict[str, ScoredChunk],
) -> ArabicEvidence | None:
    """Localize only fields backed by the selected product's own indexed document."""
    if question.topic == "compatibility":
        values = ", ".join(product.compatible_with) or "Standard universal fit"
        published = "، ".join(product.compatible_with)
        answer = (
            f"الأجهزة المدرجة كمتوافقة مع {product.title} هي {published}."
            if published
            else f"يصف الكتالوج {product.title} بأنه قياسي الملاءمة دون ذكر طرازات محددة."
        )
        field = f"**Compatible With:** {values} |"
    elif question.topic == "care":
        category = {
            "phones": "computers", "tablets": "computers", "audio": "computers",
            "workspace": "home", "kitchen": "home",
        }.get(product.collection, product.collection)
        advice = _CARE_AR.get(
            category, "احتفظ بالبطاقات والعبوة الأصلية واتبع تعليمات العناية المدونة على المنتج.",
        )
        answer = f"تعليمات العناية بمنتج {product.title}. {advice}"
        field = f"**Care & Handling:** {_care_guidance(product)}"
    else:
        dollars = product.price_cents / 100
        answer = f"سعر {product.title} المدرج في الكتالوج {dollars:.2f} دولار أمريكي."
        field = f"**Price:** ${dollars:.2f} |"

    for doc_id, item in docs.items():
        chunk = item.chunk
        if (
            chunk.doc_kind == "sku_doc"
            and chunk.policy_version == "active"
            and chunk.product_id == product.id
            and chunk.source == f"sku/{product.slug}.md"
        ):
            for line in chunk.text.splitlines():
                if field in line:
                    return ArabicEvidence(answer, doc_id, chunk.policy_version, line)
    return None
