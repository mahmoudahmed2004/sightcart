"""Strict Pydantic v2 schemas, domain exceptions, and LangGraph state for Sightcart returns."""

from __future__ import annotations

from typing import Annotated, Any, Literal, TypedDict

from langchain_core.messages import AnyMessage
from langgraph.graph.message import add_messages
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class DomainError(Exception):
    """Base typed domain exception mapped to explicit HTTP statuses."""

    def __init__(self, message: str, *, code: str = "", details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.details = details or {}


class NotFoundError(DomainError):
    """Raised when a requested thread, case, order, or evidence item does not exist."""


class ConflictError(DomainError):
    """Raised on stale proposals, stock exhaustion, or conflicting review decisions."""


class PolicyValidationError(DomainError):
    """Raised when inputs or reviewer overrides violate policy domain bounds."""


class RuntimeUnavailableError(DomainError):
    """Raised when runtime reload or database availability fails."""


def _validate_int_no_bool(
    value: Any,
    *,
    name: str,
    min_value: int = 0,
    allow_none: bool = False,
) -> int | None:
    if value is None and allow_none:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer, not {type(value).__name__}")
    if value < min_value:
        raise ValueError(f"{name} must be >= {min_value}")
    return value


class CustomerSnapshot(BaseModel):
    model_config = ConfigDict(frozen=True)

    customer_id: str
    name: str
    email: str
    prior_returns_90d: int = Field(ge=0)

    @field_validator("prior_returns_90d", mode="before")
    @classmethod
    def _no_bool_prior_returns(cls, value: Any) -> int:
        res = _validate_int_no_bool(value, name="prior_returns_90d", min_value=0)
        assert res is not None
        return res


class OrderItemSnapshot(BaseModel):
    model_config = ConfigDict(frozen=True)

    order_item_id: str
    order_id: str
    product_id: int = Field(gt=0)
    title: str
    collection: str
    policy_tier: str
    tags: list[str] = Field(default_factory=list)
    kind: str = ""
    quantity: int = Field(gt=0)
    refunded_qty: int = Field(ge=0)
    exchanged_qty: int = Field(ge=0)
    unit_price_cents: int = Field(ge=0)

    @field_validator("product_id", "quantity", mode="before")
    @classmethod
    def _no_bool_pos_int(cls, value: Any, info: Any) -> int:
        res = _validate_int_no_bool(value, name=info.field_name, min_value=1)
        assert res is not None
        return res

    @field_validator("refunded_qty", "exchanged_qty", "unit_price_cents", mode="before")
    @classmethod
    def _no_bool_nonneg_int(cls, value: Any, info: Any) -> int:
        res = _validate_int_no_bool(value, name=info.field_name, min_value=0)
        assert res is not None
        return res


class OrderSnapshot(BaseModel):
    model_config = ConfigDict(frozen=True)

    order_id: str
    customer_id: str
    status: Literal["pending", "paid", "shipped", "delivered", "cancelled", "expired", "refunded"]
    policy_version: Literal["v1.0", "v2.0"] = "v2.0"
    created_at_iso: str = ""
    delivered_at_iso: str | None = None
    payment_method_status: Literal["active", "expired", "revoked"] = "active"
    total_cents: int = Field(ge=0)
    compensation_issued: bool = False
    items: list[OrderItemSnapshot] = Field(default_factory=list)

    @field_validator("total_cents", mode="before")
    @classmethod
    def _no_bool_total_cents(cls, value: Any) -> int:
        res = _validate_int_no_bool(value, name="total_cents", min_value=0)
        assert res is not None
        return res


class VisualTriageResult(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: Literal[
        "verified_sku_match",
        "exact_catalog_photo_warning",
        "inconclusive_low_confidence",
        "visual_sku_mismatch",
        "unavailable",
    ]
    purchased_product_id: int = Field(gt=0)
    purchased_sku_cosine: float | None = None
    top1_product_id: int | None = None
    top1_cosine: float | None = None
    margin: float | None = None
    exact_catalog_photo_id: int | None = None
    model_version: str = "siglip2"
    adapter_version: str | None = None
    notes: str = ""

    @field_validator("purchased_product_id", mode="before")
    @classmethod
    def _no_bool_purchased_pid(cls, value: Any) -> int:
        res = _validate_int_no_bool(value, name="purchased_product_id", min_value=1)
        assert res is not None
        return res

    @field_validator("top1_product_id", "exact_catalog_photo_id", mode="before")
    @classmethod
    def _no_bool_opt_pid(cls, value: Any, info: Any) -> int | None:
        return _validate_int_no_bool(value, name=info.field_name, min_value=1, allow_none=True)


class ExchangeOption(BaseModel):
    model_config = ConfigDict(frozen=True)

    product_id: int = Field(gt=0)
    slug: str
    title: str
    title_ar: str | None = None
    brand: str = ""
    collection: str
    kind: str
    price_cents: int = Field(ge=0)
    stock: int = Field(gt=0)
    image: str = ""
    compatibility_note: str = ""
    net_delta_cents: int = 0
    fee_waived_cents: int = Field(default=0, ge=0)
    score: float = 0.0

    @field_validator("product_id", "stock", mode="before")
    @classmethod
    def _no_bool_pos_fields(cls, value: Any, info: Any) -> int:
        res = _validate_int_no_bool(value, name=info.field_name, min_value=1)
        assert res is not None
        return res

    @field_validator("price_cents", "fee_waived_cents", mode="before")
    @classmethod
    def _no_bool_nonneg_fields(cls, value: Any, info: Any) -> int:
        res = _validate_int_no_bool(value, name=info.field_name, min_value=0)
        assert res is not None
        return res


class ReturnProposal(BaseModel):
    order_id: str | None = None
    item_ids: list[str] = Field(default_factory=list)
    quantities: dict[str, int] = Field(default_factory=dict)
    action: Literal["return", "exchange", "cancel", "refund_compensation"] | None = None
    reason: str = ""
    opened: bool = False
    has_photo_evidence: bool = False
    evidence_ids: list[str] = Field(default_factory=list)
    visual_triage: VisualTriageResult | None = None
    exchange_product_id: int | None = None
    requested_amount_cents: int | None = None
    missing_fields: list[str] = Field(default_factory=list)
    summary: str = ""

    @field_validator("requested_amount_cents", mode="before")
    @classmethod
    def _validate_requested_cents(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="requested_amount_cents", min_value=0, allow_none=True)

    @field_validator("exchange_product_id", mode="before")
    @classmethod
    def _validate_exchange_pid(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="exchange_product_id", min_value=1, allow_none=True)

    @field_validator("quantities", mode="before")
    @classmethod
    def _validate_quantities_positive(cls, value: Any) -> dict[str, int]:
        if not isinstance(value, dict):
            raise ValueError("quantities must be a mapping")
        cleaned: dict[str, int] = {}
        for key, qty in value.items():
            q = _validate_int_no_bool(qty, name=f"quantities[{key!r}]", min_value=1)
            assert q is not None
            cleaned[str(key)] = q
        return cleaned

    @model_validator(mode="after")
    def _validate_items_and_quantities_match(self) -> ReturnProposal:
        if len(set(self.item_ids)) != len(self.item_ids):
            raise ValueError("item_ids must not contain duplicates")
        if self.item_ids and not self.quantities:
            self.quantities = {item_id: 1 for item_id in self.item_ids}
        elif self.quantities and not self.item_ids:
            self.item_ids = list(self.quantities.keys())
        elif set(self.item_ids) != set(self.quantities.keys()):
            raise ValueError("item_ids and quantities keys must match exactly")
        return self


class BoundProposal(BaseModel):
    model_config = ConfigDict(frozen=True)

    proposal_id: str
    case_id: str = ""
    thread_id: str
    client_message_id: str
    proposal_revision: int = 1
    authenticated_customer_id: str
    policy_version: Literal["v1.0", "v2.0"] = "v2.0"
    reference_time_iso: str
    proposal: ReturnProposal
    eligible_amount_cents: int = Field(ge=0)
    fee_bps: int = Field(default=0, ge=0)
    fee_cents: int = Field(default=0, ge=0)
    fee_waived_cents: int = Field(default=0, ge=0)
    exchange_product_id: int | None = None
    order_total_cents: int = Field(ge=0)
    remaining_order_cents: int = Field(ge=0)
    fingerprint_sha256: str


class PolicyVerdict(BaseModel):
    model_config = ConfigDict(frozen=True)

    outcome: Literal[
        "auto_approve",
        "auto_reject",
        "needs_human_review",
        "request_customer_info",
    ]
    reason_code: str
    explanation: str
    eligible_amount_cents: int = Field(ge=0)
    fee_bps: int = Field(default=0, ge=0)
    fee_cents: int = Field(default=0, ge=0)
    fee_waived_cents: int = Field(default=0, ge=0)
    policy_version: Literal["v1.0", "v2.0"]
    triggered_rules: list[str] = Field(default_factory=list)


class HumanReviewPayload(BaseModel):
    model_config = ConfigDict(frozen=True)

    proposal_id: str
    case_id: str = ""
    interrupt_id: str | None = None
    thread_id: str
    order_id: str
    customer_id: str
    policy_version: Literal["v1.0", "v2.0"]
    action: str
    exchange_product_id: int | None = None
    eligible_amount_cents: int = Field(ge=0)
    fee_bps: int = Field(default=0, ge=0)
    fee_cents: int = Field(default=0, ge=0)
    fee_waived_cents: int = Field(default=0, ge=0)
    remaining_order_cents: int = Field(ge=0)
    reason_code: str
    triggered_rules: list[str] = Field(default_factory=list)
    visual_triage: VisualTriageResult | None = None
    summary: str = ""


class HumanReviewDecision(BaseModel):
    proposal_id: str = Field(min_length=1)
    reviewer_id: str = Field(min_length=1)
    decision: Literal["approve", "reject", "request_info"]
    override_amount_cents: int | None = None
    exchange_product_id: int | None = None
    notes: str = ""

    @field_validator("override_amount_cents", mode="before")
    @classmethod
    def _validate_override_cents(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="override_amount_cents", min_value=0, allow_none=True)

    @field_validator("exchange_product_id", mode="before")
    @classmethod
    def _validate_exchange_pid(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="exchange_product_id", min_value=1, allow_none=True)


class ExecutionReceipt(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: Literal["executed", "rejected_recorded", "info_requested", "duplicate_noop"]
    proposal_id: str
    decision_id: str
    ledger_id: str | None = None
    exchange_order_id: str | None = None
    credit_entry_id: str | None = None
    amount_cents: int = Field(ge=0)
    fee_cents: int = Field(default=0, ge=0)
    order_id: str
    created_at_iso: str


class CommitResult(BaseModel):
    model_config = ConfigDict(frozen=True)

    receipt: ExecutionReceipt
    replayed: bool


class ReturnTurnRequest(BaseModel):
    thread_id: str = Field(min_length=1, max_length=120)
    client_message_id: str = Field(min_length=1, max_length=120)
    order_id: str | None = Field(default=None, max_length=120)
    item_ids: list[str] = Field(default_factory=list)
    quantities: dict[str, int] = Field(default_factory=dict)
    action: Literal["return", "exchange", "cancel", "refund_compensation"] | None = None
    reason: str = Field(default="", max_length=120)
    opened: bool = False
    exchange_product_id: int | None = None
    requested_amount_cents: int | None = None
    evidence_ids: list[str] = Field(default_factory=list)
    message: str = Field(default="", max_length=2500)
    reference_time_iso: str | None = None

    @field_validator("requested_amount_cents", mode="before")
    @classmethod
    def _no_bool_req_cents(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="requested_amount_cents", min_value=0, allow_none=True)

    @field_validator("exchange_product_id", mode="before")
    @classmethod
    def _no_bool_exch_pid(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="exchange_product_id", min_value=1, allow_none=True)

    @field_validator("quantities", mode="before")
    @classmethod
    def _no_bool_quantities(cls, value: Any) -> dict[str, int]:
        if value is None:
            return {}
        if not isinstance(value, dict):
            raise ValueError("quantities must be a mapping")
        cleaned: dict[str, int] = {}
        for k, v in value.items():
            q = _validate_int_no_bool(v, name=f"quantities[{k!r}]", min_value=1)
            assert q is not None
            cleaned[str(k)] = q
        return cleaned


class OpsDecisionRequest(BaseModel):
    proposal_id: str = Field(min_length=1, max_length=128)
    decision: Literal["approve", "reject", "request_info"]
    override_amount_cents: int | None = None
    exchange_product_id: int | None = None
    notes: str = Field(default="", max_length=1000)

    @field_validator("override_amount_cents", mode="before")
    @classmethod
    def _no_bool_override(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="override_amount_cents", min_value=0, allow_none=True)

    @field_validator("exchange_product_id", mode="before")
    @classmethod
    def _no_bool_exch(cls, value: Any) -> int | None:
        return _validate_int_no_bool(value, name="exchange_product_id", min_value=1, allow_none=True)


class OpsReceiveRequest(BaseModel):
    disposition: Literal["sellable", "defective", "damaged_in_transit"]


class ReturnsGraphState(TypedDict):
    thread_id: str
    case_id: str
    client_message_id: str
    proposal_revision: int
    authenticated_customer_id: str
    customer_message: str
    reference_time_iso: str
    messages: Annotated[list[AnyMessage], add_messages]
    proposal_input: dict[str, Any] | None
    bound_proposal: dict[str, Any] | None
    verdict: dict[str, Any] | None
    exchange_candidates: list[dict[str, Any]]
    human_decision: dict[str, Any] | None
    receipt: dict[str, Any] | None
    final_reply: str
    clarification_turns: int
    security_audit: dict[str, Any] | None
    error_state: str | None


__all__ = [
    "BoundProposal",
    "CommitResult",
    "ConflictError",
    "CustomerSnapshot",
    "DomainError",
    "ExchangeOption",
    "ExecutionReceipt",
    "HumanReviewDecision",
    "HumanReviewPayload",
    "NotFoundError",
    "OpsDecisionRequest",
    "OpsReceiveRequest",
    "OrderItemSnapshot",
    "OrderSnapshot",
    "PolicyValidationError",
    "PolicyVerdict",
    "ReturnProposal",
    "ReturnTurnRequest",
    "ReturnsGraphState",
    "RuntimeUnavailableError",
    "VisualTriageResult",
]
