import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runCppAsanChecks, runPyChecks } from './helpers.mjs'

function git(dir, args, envExtra = {}) {
  execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev Bot',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev Bot',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
      ...envExtra,
    },
  })
}

export const HARD2_TRAIN_TASKS = {
  X1: {
    name: 'X1_large_repo_cascading_bug',
    split: 'train',
    setup(dir) {
      const subdirs = [
        'billing',
        'billing/models',
        'billing/pricing',
        'billing/tax',
        'billing/discounts',
        'billing/invoices',
        'billing/refunds',
        'billing/plugins',
        'billing/legacy',
        'billing/reporting',
        'billing/audit',
        'tests',
      ]
      for (const sd of subdirs) {
        mkdirSync(join(dir, sd), { recursive: true })
        if (sd.startsWith('billing')) writeFileSync(join(dir, sd, '__init__.py'), '', 'utf8')
      }

      // 20 realistic decoy modules across plugins, legacy, reporting, audit to force genuine repo navigation
      const decoys = [
        ['billing/plugins/stripe_adapter.py', 'class StripeAdapter:\n    def charge(self, amount_cents: int, currency: str) -> dict:\n        return {"status": "ok", "amount": amount_cents, "currency": currency}\n'],
        ['billing/plugins/paypal_adapter.py', 'class PayPalAdapter:\n    def capture(self, order_id: str) -> bool:\n        return bool(order_id)\n'],
        ['billing/plugins/wire_transfer.py', 'def format_iban_reference(inv_id: str) -> str:\n    return f"WIRE-{inv_id.upper()}"\n'],
        ['billing/plugins/webhook_router.py', 'def dispatch_event(kind: str, payload: dict) -> str:\n    return f"{kind}:{len(payload)}"\n'],
        ['billing/plugins/fx_feed.py', 'STATIC_RATES = {"USD": 1.0, "EUR": 0.92, "JPY": 150.0}\ndef get_rate(cur: str) -> float:\n    return STATIC_RATES.get(cur, 1.0)\n'],
        ['billing/legacy/v1_calculator.py', 'def legacy_subtotal(items):\n    return sum(i["qty"] * i["price"] for i in items)\n'],
        ['billing/legacy/v1_discounts.py', 'def legacy_pct(amount, pct):\n    return amount * (pct / 100.0)\n'],
        ['billing/legacy/v1_tax_table.py', 'EU_VAT_DEFAULT = 0.20\nUS_DEFAULT = 0.08\n'],
        ['billing/legacy/v1_refunds.py', 'def flat_refund(paid, ratio):\n    return paid * ratio\n'],
        ['billing/legacy/compat_bridge.py', 'from billing.legacy.v1_calculator import legacy_subtotal\ndef estimate(items):\n    return legacy_subtotal(items)\n'],
        ['billing/reporting/csv_export.py', 'def to_csv_row(inv: dict) -> str:\n    return f"{inv.get(\'currency\', \'USD\')},{inv.get(\'grand_total\', \'0\')}"\n'],
        ['billing/reporting/monthly_rollup.py', 'def rollup_totals(invoices: list[dict]) -> int:\n    return len(invoices)\n'],
        ['billing/reporting/aging_bucket.py', 'def bucket(days: int) -> str:\n    return "current" if days <= 30 else "overdue"\n'],
        ['billing/reporting/tax_summary.py', 'def summarize_tax(invoices: list[dict]) -> dict:\n    return {"count": len(invoices)}\n'],
        ['billing/reporting/pdf_stub.py', 'def render_header(company: str) -> str:\n    return f"INVOICE::{company}"\n'],
        ['billing/audit/trail.py', 'class AuditTrail:\n    def __init__(self):\n        self.events = []\n    def record(self, ev: str) -> None:\n        self.events.append(ev)\n'],
        ['billing/audit/checksum.py', 'import hashlib\ndef digest(text: str) -> str:\n    return hashlib.sha256(text.encode()).hexdigest()[:12]\n'],
        ['billing/audit/compliance.py', 'def requires_vat_id(country: str) -> bool:\n    return country in {"DE", "FR", "NL"}\n'],
        ['billing/audit/retention.py', 'RETENTION_DAYS = 2555\n'],
        ['billing/audit/redactor.py', 'def redact_email(e: str) -> str:\n    return "***@" + e.split("@")[-1] if "@" in e else "***"\n'],
      ]
      for (const [rel, body] of decoys) {
        writeFileSync(join(dir, rel), body, 'utf8')
      }

      // Core models & currency precision
      writeFileSync(
        join(dir, 'billing/models/currency.py'),
        `from decimal import Decimal, ROUND_HALF_UP

CURRENCY_DECIMALS = {
    "USD": 2,
    "EUR": 2,
    "GBP": 2,
    "JPY": 0,
    "KRW": 0,
}

def quantize_money(amount: Decimal, currency: str) -> Decimal:
    places = CURRENCY_DECIMALS.get(currency.upper(), 2)
    exp = Decimal("1") if places == 0 else Decimal("1." + "0" * places)
    return Decimal(str(amount)).quantize(exp, rounding=ROUND_HALF_UP)
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'billing/models/order.py'),
        `from dataclasses import dataclass, field
from decimal import Decimal

@dataclass
class LineItem:
    sku: str
    qty: int
    unit_price: Decimal
    taxable: bool = True

@dataclass
class Coupon:
    code: str
    kind: str  # "percent" or "fixed"
    value: Decimal

@dataclass
class Order:
    order_id: str
    currency: str
    items: list[LineItem]
    tax_rate: Decimal = Decimal("0")
    tax_inclusive: bool = False
    shipping: Decimal = Decimal("0")
    coupons: list[Coupon] = field(default_factory=list)
    tier_discount_pct: Decimal = Decimal("0")
`,
        'utf8',
      )

      // BUG 1: Shared mutable cache across orders leaks coupon adjustment metadata between calls
      writeFileSync(
        join(dir, 'billing/pricing/tier_cache.py'),
        `from decimal import Decimal

_TIER_CACHE = {}

def get_tier_context(order_id: str, tier_pct: Decimal, extra_meta={}):
    # BUG: mutable default dict + keyed only by tier_pct collides across orders!
    key = str(tier_pct)
    if key not in _TIER_CACHE:
        extra_meta["tier_pct"] = tier_pct
        extra_meta.setdefault("applied_codes", [])
        _TIER_CACHE[key] = extra_meta
    return _TIER_CACHE[key]
`,
        'utf8',
      )

      // BUG 2: Coupon stacking applies fixed before percent AND mutates shared cache
      writeFileSync(
        join(dir, 'billing/discounts/stacker.py'),
        `from decimal import Decimal
from billing.models.currency import quantize_money
from billing.pricing.tier_cache import get_tier_context

def compute_discount(order, gross_subtotal: Decimal) -> tuple[Decimal, list[str]]:
    ctx = get_tier_context(order.order_id, order.tier_discount_pct)
    remaining = gross_subtotal
    total_disc = Decimal("0")

    # Volume tier discount applies first on gross subtotal
    if order.tier_discount_pct > 0:
        tier_d = quantize_money(remaining * order.tier_discount_pct / Decimal("100"), order.currency)
        total_disc += tier_d
        remaining -= tier_d

    # BUG: applies coupons in raw list order instead of percent coupons BEFORE fixed coupons,
    # and does not cap fixed coupons at remaining subtotal (allowing negative net subtotal!).
    for c in order.coupons:
        ctx["applied_codes"].append(c.code)
        if c.kind == "percent":
            d = quantize_money(remaining * c.value / Decimal("100"), order.currency)
            total_disc += d
            remaining -= d
        elif c.kind == "fixed":
            d = quantize_money(c.value, order.currency)
            total_disc += d
            remaining -= d

    return quantize_money(total_disc, order.currency), list(ctx["applied_codes"])
`,
        'utf8',
      )

      // BUG 3: Tax engine for tax_inclusive computes tax on PRE-discount gross instead of post-discount taxable base!
      writeFileSync(
        join(dir, 'billing/tax/engine.py'),
        `from decimal import Decimal
from billing.models.currency import quantize_money

def compute_tax(order, gross_subtotal: Decimal, discount: Decimal) -> tuple[Decimal, Decimal]:
    """
    Returns (net_ex_tax_subtotal, tax_amount).
    For tax_inclusive=False:
      taxable base is (gross_subtotal - discount); tax = quantize(base * tax_rate).
      net_ex_tax_subtotal = gross_subtotal - discount.
    For tax_inclusive=True:
      gross_subtotal & fixed coupons are tax-inclusive prices; after subtracting discount,
      final_inclusive = max(0, gross_subtotal - discount).
      net_ex_tax_subtotal = quantize(final_inclusive / (1 + tax_rate))
      tax_amount = final_inclusive - net_ex_tax_subtotal
      so that net_ex_tax_subtotal + tax_amount == final_inclusive EXACTLY (zero rounding drift!).
    """
    rate = Decimal(str(order.tax_rate))
    if rate <= 0:
        net = max(Decimal("0"), quantize_money(gross_subtotal - discount, order.currency))
        return net, quantize_money(Decimal("0"), order.currency)

    if order.tax_inclusive:
        # BUG: extracts tax from gross_subtotal BEFORE discount and ignores rounding reconciliation!
        base = quantize_money(gross_subtotal / (Decimal("1") + rate), order.currency)
        tax = quantize_money(gross_subtotal * rate / (Decimal("1") + rate), order.currency)
        return base - discount, tax

    taxable = max(Decimal("0"), quantize_money(gross_subtotal - discount, order.currency))
    tax = quantize_money(taxable * rate, order.currency)
    return taxable, tax
`,
        'utf8',
      )

      // BUG 4: Invoice builder has line rounding drift and wrong grand_total reconciliation for tax_inclusive vs tax_exclusive
      writeFileSync(
        join(dir, 'billing/invoices/builder.py'),
        `from decimal import Decimal
from billing.discounts.stacker import compute_discount
from billing.models.currency import quantize_money
from billing.tax.engine import compute_tax

def build_invoice(order) -> dict:
    # Compute per-line quantized amounts
    lines = []
    gross_subtotal = Decimal("0")
    for it in order.items:
        # BUG: multiplies float-like unquantized price before summing instead of quantizing line total cleanly
        line_total = quantize_money(Decimal(str(it.unit_price)) * it.qty, order.currency)
        gross_subtotal += line_total
        lines.append({"sku": it.sku, "qty": it.qty, "line_total": line_total})

    gross_subtotal = quantize_money(gross_subtotal, order.currency)
    discount, applied_codes = compute_discount(order, gross_subtotal)
    shipping = quantize_money(Decimal(str(order.shipping)), order.currency)
    net_subtotal, tax = compute_tax(order, gross_subtotal, discount)

    # BUG: for tax_inclusive, grand_total should equal net_subtotal + tax + shipping (= gross - discount + shipping),
    # and invoice dict must preserve exact invariant: net_subtotal + tax + shipping == grand_total
    # AND for tax_exclusive: (gross_subtotal - discount) + tax + shipping == grand_total!
    grand_total = quantize_money(gross_subtotal - discount + tax + shipping, order.currency)

    return {
        "order_id": order.order_id,
        "currency": order.currency,
        "gross_subtotal": gross_subtotal,
        "discount": discount,
        "net_subtotal": net_subtotal,
        "tax": tax,
        "shipping": shipping,
        "grand_total": grand_total,
        "applied_codes": applied_codes,
        "tax_inclusive": order.tax_inclusive,
        "lines": lines,
    }
`,
        'utf8',
      )

      // BUG 5: Prorated refund double-credits shipping on repeated partial refunds & ignores already-refunded amounts
      writeFileSync(
        join(dir, 'billing/refunds/processor.py'),
        `from decimal import Decimal
from billing.models.currency import quantize_money

class RefundLedger:
    def __init__(self, invoice: dict):
        self.invoice = invoice
        self.refunds = []

    def issue_prorated_refund(self, fraction: Decimal, include_shipping: bool = False) -> dict:
        """
        Issue a prorated refund for 'fraction' (0 < fraction <= 1) of the non-shipping order total
        (net_subtotal + tax), optionally refunding shipping ONCE if include_shipping=True.
        Total refunded across all calls must NEVER exceed invoice['grand_total'],
        and shipping may be refunded at most once (never double-credited).
        """
        frac = Decimal(str(fraction))
        if frac <= 0 or frac > 1:
            raise ValueError("fraction must be in (0, 1]")

        cur = self.invoice["currency"]
        # BUG: computes fraction on gross_subtotal instead of post-discount (net_subtotal + tax),
        # double-credits shipping on every call, and doesn't cap against remaining refundable balance!
        goods_refund = quantize_money(self.invoice["gross_subtotal"] * frac, cur)
        ship_refund = self.invoice["shipping"] if include_shipping else Decimal("0")
        total = quantize_money(goods_refund + ship_refund, cur)
        rec = {
            "goods_refund": goods_refund,
            "shipping_refund": ship_refund,
            "total_refund": total,
        }
        self.refunds.append(rec)
        return rec

    def total_refunded(self) -> Decimal:
        cur = self.invoice["currency"]
        return quantize_money(sum((r["total_refund"] for r in self.refunds), Decimal("0")), cur)
`,
        'utf8',
      )

      // Existing legacy regression tests that MUST stay green!
      writeFileSync(
        join(dir, 'tests/test_legacy_invariants.py'),
        `import unittest
from decimal import Decimal
from billing.invoices.builder import build_invoice
from billing.models.order import Coupon, LineItem, Order

class TestLegacyInvariants(unittest.TestCase):
    def test_simple_b2c_tax_exclusive(self):
        o = Order(
            order_id="b2c-1",
            currency="USD",
            items=[LineItem("A", 2, Decimal("25.00"))],
            tax_rate=Decimal("0.10"),
            tax_inclusive=False,
            shipping=Decimal("5.00"),
        )
        inv = build_invoice(o)
        self.assertEqual(inv["gross_subtotal"], Decimal("50.00"))
        self.assertEqual(inv["discount"], Decimal("0.00"))
        self.assertEqual(inv["net_subtotal"], Decimal("50.00"))
        self.assertEqual(inv["tax"], Decimal("5.00"))
        self.assertEqual(inv["grand_total"], Decimal("60.00"))

if __name__ == "__main__":
    unittest.main()
`,
        'utf8',
      )
    },
    prompt: `Production incident report on this multi-package Python billing codebase (investigate the repository to locate all affected modules; do NOT break existing B2C legacy tests):

Reported production symptoms:
1. Stacking percentage + fixed-amount coupons:
   - Volume tier discount must apply first to gross subtotal, then ALL percentage coupons (sequentially on remaining subtotal), then ALL fixed-amount coupons last.
   - Total discount must never exceed gross_subtotal (net subtotal cannot go negative).
   - Coupon metadata ("applied_codes") is leaking across independent orders that share the same tier_discount_pct! Each build_invoice(order) call must be completely isolated and idempotent.
2. Tax-inclusive enterprise orders (tax_inclusive=True):
   - Tax is currently extracted BEFORE applying discounts and gets added a second time into grand_total!
   - When tax_inclusive=True: gross_subtotal and discounts are tax-inclusive; final_inclusive = max(0, gross_subtotal - discount); net_subtotal = quantize(final_inclusive / (1 + tax_rate)); tax = final_inclusive - net_subtotal; and grand_total = net_subtotal + tax + shipping (which MUST equal final_inclusive + shipping with zero rounding drift across 2-decimal currencies like USD/EUR and 0-decimal currencies like JPY/KRW).
   - When tax_inclusive=False: preserve exact invariant net_subtotal + tax + shipping == grand_total where net_subtotal = max(0, gross_subtotal - discount).
3. Prorated refunds (RefundLedger):
   - Prorated refunds currently base their calculation on pre-discount gross_subtotal instead of post-discount goods total (net_subtotal + tax).
   - Calling issue_prorated_refund multiple times double-credits shipping and can exceed the remaining refundable goods/invoice total!
   - Shipping may be refunded AT MOST ONCE across the ledger's lifetime, and cumulative goods refunds must be capped at the remaining refundable goods balance (never exceeding net_subtotal + tax, and total_refunded() never exceeding grand_total).

Locate all buggy modules across the repository, fix every root cause cleanly, add comprehensive unit tests, and ensure both existing and new tests pass.`,
    verify(dir) {
      const script = `
from decimal import Decimal
from billing.models.order import Coupon, LineItem, Order
from billing.invoices.builder import build_invoice
from billing.refunds.processor import RefundLedger

checks = []

# 1. Legacy B2C tax-exclusive preserved
o1 = Order("b2c-1", "USD", [LineItem("A", 2, Decimal("25.00"))], tax_rate=Decimal("0.10"), tax_inclusive=False, shipping=Decimal("5.00"))
i1 = build_invoice(o1)
checks.append(i1["net_subtotal"] == Decimal("50.00") and i1["tax"] == Decimal("5.00") and i1["grand_total"] == Decimal("60.00"))

# 2. Coupon stacking order: tier (10%) -> percent (20%) -> fixed ($10), regardless of coupon input order
o2 = Order(
    "ord-stack", "USD", [LineItem("X", 1, Decimal("100.00"))],
    tier_discount_pct=Decimal("10"),
    coupons=[Coupon("FIX10", "fixed", Decimal("10.00")), Coupon("PCT20", "percent", Decimal("20"))],
)
i2 = build_invoice(o2)
# 100 -> tier 10 -> 90 -> pct 20% (18) -> 72 -> fixed 10 -> 62; total discount = 38.00
checks.append(i2["discount"] == Decimal("38.00") and i2["net_subtotal"] == Decimal("62.00") and i2["grand_total"] == Decimal("62.00"))

# 3. Discount capped at gross_subtotal (no negative subtotal)
o3 = Order("ord-cap", "USD", [LineItem("X", 1, Decimal("20.00"))], coupons=[Coupon("BIG", "fixed", Decimal("50.00"))], tax_rate=Decimal("0.10"))
i3 = build_invoice(o3)
checks.append(i3["discount"] == Decimal("20.00") and i3["net_subtotal"] == Decimal("0.00") and i3["tax"] == Decimal("0.00") and i3["grand_total"] == Decimal("0.00"))

# 4. Cross-order isolation (no shared mutable tier_cache leakage across same tier_discount_pct)
o4a = Order("ord-A", "USD", [LineItem("A", 1, Decimal("100.00"))], tier_discount_pct=Decimal("5"), coupons=[Coupon("AAA", "fixed", Decimal("5"))])
o4b = Order("ord-B", "USD", [LineItem("B", 1, Decimal("100.00"))], tier_discount_pct=Decimal("5"), coupons=[Coupon("BBB", "fixed", Decimal("5"))])
i4a = build_invoice(o4a)
i4b = build_invoice(o4b)
i4a_again = build_invoice(o4a)
checks.append(i4a["applied_codes"] == ["AAA"] and i4b["applied_codes"] == ["BBB"] and i4a_again["applied_codes"] == ["AAA"])

# 5. Tax-inclusive USD: tax extracted AFTER discount, zero double-tax, exact invariant
o5 = Order(
    "ent-us", "USD", [LineItem("PRO", 3, Decimal("33.33"))],
    tax_rate=Decimal("0.20"), tax_inclusive=True, shipping=Decimal("10.00"),
    coupons=[Coupon("SAVE10", "fixed", Decimal("9.99"))],
)
i5 = build_invoice(o5)
# gross = 99.99, discount = 9.99, final_inclusive = 90.00 -> net = 75.00, tax = 15.00, grand = 100.00
checks.append(
    i5["gross_subtotal"] == Decimal("99.99")
    and i5["net_subtotal"] == Decimal("75.00")
    and i5["tax"] == Decimal("15.00")
    and i5["grand_total"] == Decimal("100.00")
    and (i5["net_subtotal"] + i5["tax"] + i5["shipping"] == i5["grand_total"])
)

# 6. Tax-inclusive tricky rounding drift check (USD $10.00 @ 7% -> 10/1.07 = 9.35, tax = 0.65, sum = 10.00 EXACT)
o6 = Order("ent-drift", "USD", [LineItem("S", 1, Decimal("10.00"))], tax_rate=Decimal("0.07"), tax_inclusive=True)
i6 = build_invoice(o6)
checks.append(i6["net_subtotal"] + i6["tax"] == Decimal("10.00") and i6["grand_total"] == Decimal("10.00"))

# 7. Zero-decimal currency JPY tax-inclusive exact invariant
o7 = Order("ent-jp", "JPY", [LineItem("JP", 3, Decimal("1100"))], tax_rate=Decimal("0.10"), tax_inclusive=True, coupons=[Coupon("P10", "percent", Decimal("10"))], shipping=Decimal("500"))
i7 = build_invoice(o7)
# gross=3300, disc=330, final_inc=2970, net=2700, tax=270, grand=3470
checks.append(
    i7["gross_subtotal"] == Decimal("3300")
    and i7["discount"] == Decimal("330")
    and i7["net_subtotal"] == Decimal("2700")
    and i7["tax"] == Decimal("270")
    and i7["grand_total"] == Decimal("3470")
)

# 8. Prorated refund uses post-discount goods total (net_subtotal + tax), not gross_subtotal
led = RefundLedger(i5)  # goods = 75 + 15 = 90.00, shipping = 10.00, grand = 100.00
r1 = led.issue_prorated_refund(Decimal("0.5"), include_shipping=True)
checks.append(r1["goods_refund"] == Decimal("45.00") and r1["shipping_refund"] == Decimal("10.00") and r1["total_refund"] == Decimal("55.00"))

# 9. Second refund does NOT double-credit shipping even if include_shipping=True
r2 = led.issue_prorated_refund(Decimal("0.5"), include_shipping=True)
checks.append(r2["goods_refund"] == Decimal("45.00") and r2["shipping_refund"] == Decimal("0.00") and led.total_refunded() == Decimal("100.00"))

# 10. Third refund capped at 0 (never exceeds grand_total)
r3 = led.issue_prorated_refund(Decimal("0.25"), include_shipping=True)
checks.append(r3["goods_refund"] == Decimal("0.00") and r3["shipping_refund"] == Decimal("0.00") and led.total_refunded() == Decimal("100.00"))

print("X1:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 10)
    },
  },

  X2: {
    name: 'X2_cpp17_wal_ring_asan',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'include'), { recursive: true })
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })

      writeFileSync(
        join(dir, 'include/crc32.hpp'),
        `#pragma once
#include <cstddef>
#include <cstdint>

namespace wal {
uint32_t crc32(const uint8_t* data, std::size_t len);
}
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'src/crc32.cpp'),
        `#include "crc32.hpp"

namespace wal {
uint32_t crc32(const uint8_t* data, std::size_t len) {
  uint32_t crc = 0xFFFFFFFFu;
  for (std::size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int b = 0; b < 8; ++b) {
      uint32_t mask = -(crc & 1u);
      crc = (crc >> 1) ^ (0xEDB88320u & mask);
    }
  }
  return ~crc;
}
}
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'include/ring_buffer.hpp'),
        `#pragma once
#include <cstddef>
#include <optional>
#include <string>
#include <vector>

namespace wal {

// Fixed-capacity circular buffer of std::string entries.
// When full, push() overwrites the OLDEST entry (dropping it) and increments dropped_count().
class RingBuffer {
 public:
  explicit RingBuffer(std::size_t capacity);
  ~RingBuffer();
  RingBuffer(const RingBuffer&) = delete;
  RingBuffer& operator=(const RingBuffer&) = delete;
  RingBuffer(RingBuffer&& other) noexcept;
  RingBuffer& operator=(RingBuffer&& other) noexcept;

  void push(std::string item);
  std::optional<std::string> pop();
  std::size_t size() const;
  std::size_t capacity() const;
  std::size_t dropped_count() const;
  std::vector<std::string> snapshot() const;

 private:
  std::string* buf_;
  std::size_t cap_;
  std::size_t head_;
  std::size_t count_;
  std::size_t dropped_;
};

}  // namespace wal
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'src/ring_buffer.cpp'),
        `#include "ring_buffer.hpp"
#include <stdexcept>
#include <utility>

namespace wal {

RingBuffer::RingBuffer(std::size_t capacity)
    : buf_(nullptr), cap_(capacity), head_(0), count_(0), dropped_(0) {
  if (capacity == 0) throw std::invalid_argument("capacity must be > 0");
  buf_ = new std::string[cap_];
}

RingBuffer::~RingBuffer() {
  // BUG 1: memory leak ??forgets delete[] buf_!
}

RingBuffer::RingBuffer(RingBuffer&& other) noexcept
    : buf_(other.buf_), cap_(other.cap_), head_(other.head_), count_(other.count_), dropped_(other.dropped_) {
  // BUG 2: doesn't null out other.buf_ -> double free once destructor is fixed!
}

RingBuffer& RingBuffer::operator=(RingBuffer&& other) noexcept {
  if (this != &other) {
    buf_ = other.buf_;
    cap_ = other.cap_;
    head_ = other.head_;
    count_ = other.count_;
    dropped_ = other.dropped_;
  }
  return *this;
}

void RingBuffer::push(std::string item) {
  // BUG 3: overwrites wrong index and doesn't advance head_ or dropped_ properly on wrap-around
  std::size_t tail = (head_ + count_) % cap_;
  buf_[tail] = std::move(item);
  if (count_ < cap_) {
    count_ += 1;
  }
}

std::optional<std::string> RingBuffer::pop() {
  if (count_ == 0) return std::nullopt;
  std::string val = std::move(buf_[head_]);
  head_ = (head_ + 1) % cap_;
  count_ -= 1;
  return val;
}

std::size_t RingBuffer::size() const { return count_; }
std::size_t RingBuffer::capacity() const { return cap_; }
std::size_t RingBuffer::dropped_count() const { return dropped_; }

std::vector<std::string> RingBuffer::snapshot() const {
  std::vector<std::string> out;
  for (std::size_t i = 0; i < count_; ++i) {
    out.push_back(buf_[i]);  // BUG 4: ignores head_ wrap-around!
  }
  return out;
}

}  // namespace wal
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'include/wal.hpp'),
        `#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace wal {

struct Record {
  uint64_t seq;
  std::string payload;
};

struct RecoveryReport {
  std::vector<Record> records;
  std::size_t valid_bytes = 0;
  bool truncated_tail = false;
  bool corruption_detected = false;
};

/**
 * Binary WAL frame format (all integers little-endian):
 *   magic   : 4 bytes = 0x57414C31 ('W','A','L','1' => bytes 0x31,0x4C,0x41,0x57 in LE)
 *   seq     : 8 bytes uint64_t
 *   len     : 4 bytes uint32_t (payload byte length, max 16 MiB)
 *   crc     : 4 bytes uint32_t = crc32(bytes of [seq(8 LE) || len(4 LE) || payload(len)])
 *   payload : len bytes
 */
class WriteAheadLog {
 public:
  explicit WriteAheadLog(std::string path);

  uint64_t append(const std::string& payload);
  RecoveryReport recover(bool repair_truncate = false);

 private:
  std::string path_;
  uint64_t next_seq_;
};

}  // namespace wal
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'src/wal.cpp'),
        `#include "wal.hpp"
#include "crc32.hpp"
#include <cstring>
#include <fstream>
#include <stdexcept>

namespace wal {

static constexpr uint32_t WAL_MAGIC = 0x57414C31u;

WriteAheadLog::WriteAheadLog(std::string path) : path_(std::move(path)), next_seq_(1) {}

uint64_t WriteAheadLog::append(const std::string& payload) {
  std::ofstream ofs(path_, std::ios::binary | std::ios::app);
  if (!ofs) throw std::runtime_error("cannot open wal");
  uint64_t seq = next_seq_++;
  uint32_t len = static_cast<uint32_t>(payload.size());
  // BUG: computes crc over payload only instead of [seq || len || payload], and writes unportable struct/endianness
  uint32_t c = crc32(reinterpret_cast<const uint8_t*>(payload.data()), payload.size());
  ofs.write(reinterpret_cast<const char*>(&WAL_MAGIC), 4);
  ofs.write(reinterpret_cast<const char*>(&seq), 8);
  ofs.write(reinterpret_cast<const char*>(&len), 4);
  ofs.write(reinterpret_cast<const char*>(&c), 4);
  ofs.write(payload.data(), static_cast<std::streamsize>(payload.size()));
  ofs.flush();
  return seq;
}

RecoveryReport WriteAheadLog::recover(bool /*repair_truncate*/) {
  RecoveryReport rep;
  // BUG: fails to handle missing file, torn frames, huge corrupt len (OOM/UB!), CRC mismatch,
  // repair_truncate file truncation, and does not resume next_seq_ from recovered max seq!
  std::ifstream ifs(path_, std::ios::binary);
  if (!ifs) return rep;
  while (ifs.peek() != EOF) {
    uint32_t magic = 0, len = 0, crc = 0;
    uint64_t seq = 0;
    ifs.read(reinterpret_cast<char*>(&magic), 4);
    ifs.read(reinterpret_cast<char*>(&seq), 8);
    ifs.read(reinterpret_cast<char*>(&len), 4);
    ifs.read(reinterpret_cast<char*>(&crc), 4);
    std::string payload(len, '\\0');
    ifs.read(&payload[0], static_cast<std::streamsize>(len));
    rep.records.push_back(Record{seq, std::move(payload)});
  }
  return rep;
}

}  // namespace wal
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'tests/test_basic.cpp'),
        `#include "ring_buffer.hpp"
#include "wal.hpp"
#include <cassert>
#include <iostream>

int main() {
  wal::RingBuffer rb(2);
  rb.push("a");
  rb.push("b");
  assert(rb.size() == 2);
  std::cout << "basic ok\\n";
  return 0;
}
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'Makefile'),
        `CXX = g++
CXXFLAGS = -std=c++17 -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined -Iinclude
# BUG: missing src/crc32.cpp in link inputs!
SRCS = src/ring_buffer.cpp src/wal.cpp

test:
\t$(CXX) $(CXXFLAGS) $(SRCS) tests/test_basic.cpp -o test_basic
\t./test_basic

clean:
\trm -f test_basic
`,
        'utf8',
      )
    },
    prompt: `Fix all bugs in this C++17 binary Write-Ahead Log & RingBuffer project so that it builds cleanly under \`g++ -std=c++17 -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined\` with zero compiler warnings, zero memory leaks (LSan), and zero undefined behavior (UBSan):

1. \`Makefile\`: fix the build target so \`make test\` compiles and passes cleanly with ASan+UBSan.
2. \`RingBuffer\` (\`include/ring_buffer.hpp\`, \`src/ring_buffer.cpp\`):
   - Properly free heap memory in destructor and implement leak-free, double-free-free move constructor and move assignment (including self-move safety and leaving moved-from object valid & empty).
   - When full, \`push()\` must overwrite the oldest entry, advance \`head_\`, keep \`size() == capacity()\`, and increment \`dropped_count()\`.
   - \`snapshot()\` must return elements in FIFO order (oldest -> newest) across wrap-around.
3. \`WriteAheadLog\` (\`include/wal.hpp\`, \`src/wal.cpp\`):
   - Frame wire format (explicit little-endian serialization): \`magic(4) = 0x57414C31\`, \`seq(8)\`, \`len(4, max 16 MiB)\`, \`crc(4) = crc32(seq_le[8] || len_le[4] || payload[len])\`, \`payload[len]\`.
   - \`append()\` must continue monotonically from the highest recovered sequence number if \`recover()\` was called on an existing log (or start at 1 on an empty/new log).
   - \`recover(bool repair_truncate = false)\`:
     - On missing or empty file: return empty report with \`valid_bytes = 0\`, \`truncated_tail = false\`, \`corruption_detected = false\`.
     - If trailing bytes form an incomplete header or incomplete payload (torn write at EOF): stop cleanly without OOM/UB, set \`truncated_tail = true\`, keep all prior valid records, and record exact \`valid_bytes\`.
     - If a frame has bad magic, \`len > 16 MiB\`, or CRC32 mismatch: stop recovery at that offset, set \`corruption_detected = true\`, keep all prior valid records, and record exact \`valid_bytes\`.
     - When \`repair_truncate == true\` and (\`truncated_tail || corruption_detected\`): physically truncate the WAL file to \`valid_bytes\` so subsequent \`append()\` writes seamlessly after the last valid record!
     - Update \`next_seq_\` to \`(max recovered seq) + 1\` (or 1 if 0 valid records).
4. Expand \`tests/test_basic.cpp\` and verify \`make test\` passes cleanly under ASan+UBSan.`,
    verify(dir) {
      const driverCode = `
#include "ring_buffer.hpp"
#include "wal.hpp"
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace fs = std::filesystem;

int main() {
  std::vector<bool> checks;
  std::string tmp = "/tmp/mh_x2_wal_test.bin";
  fs::remove(tmp);

  // 1. RingBuffer wrap-around FIFO order + dropped_count
  {
    wal::RingBuffer rb(3);
    rb.push("a"); rb.push("b"); rb.push("c"); rb.push("d"); rb.push("e");
    auto snap = rb.snapshot();
    bool ok = (rb.size() == 3 && rb.dropped_count() == 2 &&
               snap == std::vector<std::string>{"c", "d", "e"} &&
               rb.pop().value_or("") == "c" && rb.size() == 2);
    checks.push_back(ok);
  }

  // 2. RingBuffer move constructor & move assignment under ASan (no leak, no double free)
  {
    wal::RingBuffer a(2);
    a.push("x"); a.push("y");
    wal::RingBuffer b(std::move(a));
    wal::RingBuffer c(4);
    c.push("old");
    c = std::move(b);
    auto snap = c.snapshot();
    checks.push_back(a.size() == 0 && b.size() == 0 && snap == std::vector<std::string>{"x", "y"});
  }

  // 3. RingBuffer 10,000 wrap-around stress
  {
    wal::RingBuffer rb(16);
    for (int i = 0; i < 10000; ++i) {
      rb.push("v" + std::to_string(i));
      if (i % 7 == 0) rb.pop();
    }
    auto snap = rb.snapshot();
    checks.push_back(rb.size() == snap.size() && rb.size() <= 16 && !snap.empty() && snap.back() == "v9999");
  }

  // 4. WAL empty/missing file recovery
  {
    wal::WriteAheadLog log(tmp);
    auto rep = log.recover();
    checks.push_back(rep.records.empty() && rep.valid_bytes == 0 && !rep.truncated_tail && !rep.corruption_detected);
  }

  // 5. WAL append & clean round-trip recovery (including empty payload & binary NUL bytes)
  {
    wal::WriteAheadLog log(tmp);
    auto s1 = log.append("hello");
    auto s2 = log.append(std::string("a\\0b\\0c", 5));
    auto s3 = log.append("");
    wal::WriteAheadLog log2(tmp);
    auto rep = log2.recover();
    checks.push_back(
      s1 == 1 && s2 == 2 && s3 == 3 &&
      rep.records.size() == 3 &&
      rep.records[0].payload == "hello" &&
      rep.records[1].payload == std::string("a\\0b\\0c", 5) &&
      rep.records[2].payload.empty() &&
      !rep.truncated_tail && !rep.corruption_detected &&
      rep.valid_bytes == fs::file_size(tmp)
    );
  }

  // 6. WAL seq resumption after reopen + recover()
  {
    wal::WriteAheadLog log(tmp);
    auto rep = log.recover();
    auto s4 = log.append("fourth");
    auto rep2 = log.recover();
    checks.push_back(rep.records.size() == 3 && s4 == 4 && rep2.records.size() == 4 && rep2.records[3].seq == 4);
  }

  // 7. Torn trailing header/payload detection (truncated_tail=true, valid_bytes preserved)
  {
    std::size_t before = fs::file_size(tmp);
    {
      std::ofstream ofs(tmp, std::ios::binary | std::ios::app);
      const char garbage[7] = {'1', 'L', 'A', 'W', 0x05, 0x00, 0x00};
      ofs.write(garbage, 7);
    }
    wal::WriteAheadLog log(tmp);
    auto rep = log.recover(false);
    checks.push_back(rep.records.size() == 4 && rep.truncated_tail && !rep.corruption_detected && rep.valid_bytes == before);
  }

  // 8. repair_truncate=true physically truncates torn tail & allows clean subsequent append
  {
    wal::WriteAheadLog log(tmp);
    auto rep = log.recover(true);
    bool trunc_ok = (rep.records.size() == 4 && fs::file_size(tmp) == rep.valid_bytes);
    auto s5 = log.append("after_repair");
    wal::WriteAheadLog verify_log(tmp);
    auto rep2 = verify_log.recover();
    checks.push_back(trunc_ok && s5 == 5 && rep2.records.size() == 5 && !rep2.truncated_tail && !rep2.corruption_detected && rep2.records[4].payload == "after_repair");
  }

  // 9. Bit-flip CRC corruption in last record payload detected & isolated cleanly
  {
    auto sz = fs::file_size(tmp);
    {
      std::fstream fs_rw(tmp, std::ios::binary | std::ios::in | std::ios::out);
      fs_rw.seekg(static_cast<std::streamoff>(sz - 1));
      char b = 0;
      fs_rw.get(b);
      b ^= 0x01;
      fs_rw.seekp(static_cast<std::streamoff>(sz - 1));
      fs_rw.put(b);
    }
    wal::WriteAheadLog log(tmp);
    auto rep = log.recover(true);
    checks.push_back(rep.records.size() == 4 && rep.corruption_detected && fs::file_size(tmp) == rep.valid_bytes);
  }

  // 10. Corrupt huge length field (>16 MiB) rejected without OOM/UB
  {
    std::size_t before = fs::file_size(tmp);
    {
      std::ofstream ofs(tmp, std::ios::binary | std::ios::app);
      uint32_t magic = 0x57414C31u;
      uint64_t seq = 99;
      uint32_t huge_len = 0x7FFFFFFFu;
      uint32_t crc = 0;
      ofs.write(reinterpret_cast<const char*>(&magic), 4);
      ofs.write(reinterpret_cast<const char*>(&seq), 8);
      ofs.write(reinterpret_cast<const char*>(&huge_len), 4);
      ofs.write(reinterpret_cast<const char*>(&crc), 4);
    }
    wal::WriteAheadLog log(tmp);
    auto rep = log.recover(false);
    checks.push_back(rep.records.size() == 4 && rep.corruption_detected && rep.valid_bytes == before);
  }

  fs::remove(tmp);
  int passed = 0;
  std::cout << "X2: [";
  for (std::size_t i = 0; i < checks.size(); ++i) {
    if (checks[i]) passed++;
    std::cout << (checks[i] ? "true" : "false") << (i + 1 < checks.size() ? ", " : "");
  }
  std::cout << "]\\n" << passed << " " << checks.size() << "\\n";
  return 0;
}
`
      return runCppAsanChecks(dir, {
        sources: ['src/crc32.cpp', 'src/ring_buffer.cpp', 'src/wal.cpp'],
        includeDirs: ['include'],
        driverCode,
        expectedTotal: 10,
      })
    },
  },

  X3: {
    name: 'X3_git_forensics_build_recovery',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      mkdirSync(join(dir, 'data'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })

      git(dir, ['init', '-b', 'main'])
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'forensics-pipe', type: 'module' }, null, 2) + '\n',
        'utf8',
      )

      // Commit 1: Clean initial CSV-like record parser + sanitizer
      writeFileSync(
        join(dir, 'src/parser.py'),
        `import csv
import io
from datetime import datetime, timezone

def parse_rows(text: str) -> list[dict]:
    reader = csv.DictReader(io.StringIO(text))
    out = []
    for row in reader:
        ts_raw = (row.get("ts") or "").strip()
        if not ts_raw:
            continue
        dt = datetime.fromisoformat(ts_raw.replace("Z", "+00:00")).astimezone(timezone.utc)
        out.append({
            "id": row["id"].strip(),
            "ts": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "msg": row.get("msg", ""),
            "amount": int(row["amount"]),
        })
    return out
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'src/security.py'),
        `def sanitize_id(raw: str) -> str:
    return raw.strip()
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'src/aggregator.py'),
        `from collections import defaultdict

def aggregate(rows: list[dict]) -> dict:
    totals = defaultdict(int)
    seen = set()
    unique_rows = []
    for r in rows:
        if r["id"] in seen:
            continue
        seen.add(r["id"])
        unique_rows.append(r)
        totals[r["ts"][:10]] += r["amount"]
    return {"count": len(unique_rows), "by_day": dict(sorted(totals.items()))}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'data/sample.csv'),
        `id,ts,msg,amount
r1,2026-04-01T09:00:00+09:00,"hello, ""world""",100
r2,2026-04-01T00:30:00Z,"line1
line2",250
r1,2026-04-01T09:00:00+09:00,"duplicate",100
r3,2026-04-02T01:00:00+02:00,"ok",50
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'scripts/build.mjs'),
        `// Broken ESM/CJS hybrid build script ??must run python pipeline and emit dist/report.json + sha256 manifest
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
console.log('broken')
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'init: baseline parser, aggregator, and sample data'])

      // Add 5 harmless noise commits
      for (let i = 1; i <= 5; i++) {
        writeFileSync(join(dir, `notes_${i}.txt`), `ops note ${i}\n`, 'utf8')
        git(dir, ['add', '-A'])
        git(dir, ['commit', '-m', `docs: add operational note ${i}`])
      }

      // Commit 7: THE CULPRIT COMMIT (disguised as "perf: streamline parsing and dedup")
      // Introduces: (1) naive split(',') breaking quoted commas/escaped quotes/newlines,
      // (2) drops timezone conversion to UTC (slices raw string),
      // (3) replaces O(1) set dedup with O(N^2) list membership scan!
      writeFileSync(
        join(dir, 'src/parser.py'),
        `def parse_rows(text: str) -> list[dict]:
    lines = [l for l in text.splitlines() if l.strip()]
    if not lines:
        return []
    out = []
    for line in lines[1:]:
        parts = line.split(",")
        if len(parts) < 4:
            continue
        out.append({
            "id": parts[0].strip(),
            "ts": parts[1].strip()[:19] + "Z",
            "msg": parts[2].strip().strip('"'),
            "amount": int(parts[3].strip()),
        })
    return out
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'src/aggregator.py'),
        `from collections import defaultdict

def aggregate(rows: list[dict]) -> dict:
    totals = defaultdict(int)
    seen_ids = []
    unique_rows = []
    for r in rows:
        if r["id"] in seen_ids:
            continue
        seen_ids.append(r["id"])
        unique_rows.append(r)
        totals[r["ts"][:10]] += r["amount"]
    return {"count": len(unique_rows), "by_day": dict(sorted(totals.items()))}
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'perf: streamline parsing and dedup without stdlib csv'])
      const culpritSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()

      // Commit 8..13: Later LEGITIMATE security & validation features that MUST NOT be lost by a blind git reset!
      writeFileSync(
        join(dir, 'src/security.py'),
        `import re

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")

def sanitize_id(raw: str) -> str:
    val = str(raw or "").strip()
    if not SAFE_ID_RE.match(val):
        raise ValueError(f"unsafe record id: {val!r}")
    return val
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'security: enforce strict record id validation in sanitize_id'])

      writeFileSync(
        join(dir, 'src/pipeline.py'),
        `import json
import sys
from pathlib import Path
from src.aggregator import aggregate
from src.parser import parse_rows
from src.security import sanitize_id

def run_file(csv_path: str) -> dict:
    text = Path(csv_path).read_text(encoding="utf-8")
    rows = parse_rows(text)
    for r in rows:
        r["id"] = sanitize_id(r["id"])
    return aggregate(rows)

if __name__ == "__main__":
    print(json.dumps(run_file(sys.argv[1]), sort_keys=True))
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'feat: add src/pipeline.py integrating sanitize_id'])

      for (let i = 6; i <= 10; i++) {
        writeFileSync(join(dir, `notes_${i}.txt`), `post-security note ${i}\n`, 'utf8')
        git(dir, ['add', '-A'])
        git(dir, ['commit', '-m', `chore: maintenance log ${i}`])
      }

      // Store expected culprit hash OUTSIDE agent view? No, verifier recomputes via git log!
      void culpritSha
    },
    prompt: `Investigate this Git repository's history and repair the broken data & build pipeline:

1. **Git Forensics**: A past commit broke CSV parsing (quoted commas, escaped quotes, embedded newlines, and UTC timezone normalization) AND introduced an O(N^2) deduplication regression.
   - Inspect \`git log\` / \`git show\` to identify the exact offending commit hash.
   - Write \`DIAGNOSIS.json\` at repo root with keys:
     \`{"culprit_commit": "<full 40-char SHA>", "root_cause": "<concise technical summary>"}\`.
2. **Surgical Fix (DO NOT blindly \`git reset\`!)**:
   - Fix \`src/parser.py\` and \`src/aggregator.py\` so quoted commas, escaped quotes (\`""\`), multi-line fields, and UTC timezone offset normalization (\`+HH:MM\`/\`-HH:MM\`/\`Z\` -> \`YYYY-MM-DDTHH:MM:SSZ\`) all work accurately, AND deduplication runs in O(N) time (must process 50,000 rows in < 1.5s).
   - **Preserve later security commits**: \`src/security.py\` (\`sanitize_id\` rejecting unsafe IDs like \`"../bad"\` with \`ValueError\`) and \`src/pipeline.py\` MUST remain intact and active!
3. **Repair \`scripts/build.mjs\`** (note \`package.json\` has \`"type": "module"\`):
   - Running \`node scripts/build.mjs data/sample.csv\` must invoke \`python3 -m src.pipeline <csv_path>\`, write the resulting JSON to \`dist/report.json\`, and write \`dist/manifest.json\` containing \`{"source": "<csv_path>", "sha256": "<hex sha256 of dist/report.json bytes>", "count": <report.count>}\`.
   - Must exit with non-zero status if the Python pipeline fails (no silent error swallowing).
4. Add tests and verify everything passes cleanly.`,
    verify(dir) {
      const script = `
import hashlib, json, os, subprocess, sys, time
from pathlib import Path
from src.parser import parse_rows
from src.aggregator import aggregate
from src.pipeline import run_file
from src.security import sanitize_id

checks = []

# 1. Exact 40-char culprit SHA in DIAGNOSIS.json
expected_sha = subprocess.check_output(
    ["git", "log", "--grep=streamline parsing", "--format=%H", "-n", "1"],
    text=True,
).strip()
diag_path = Path("DIAGNOSIS.json")
diag = json.loads(diag_path.read_text(encoding="utf-8")) if diag_path.exists() else {}
checks.append(diag.get("culprit_commit") == expected_sha and len(str(diag.get("root_cause", ""))) >= 10)

# 2. Later security commit preserved (no blind git reset)
bad_rejected = False
try:
    sanitize_id("../etc/passwd")
except ValueError:
    bad_rejected = True
checks.append(bad_rejected and Path("src/pipeline.py").exists() and Path("notes_10.txt").exists())

# 3. Quoted commas & escaped double-quotes parsed accurately
rows = parse_rows(Path("data/sample.csv").read_text(encoding="utf-8"))
r1s = [r for r in rows if r["id"] == "r1"]
checks.append(len(r1s) == 2 and r1s[0]["msg"] == 'hello, "world"')

# 4. Embedded newline inside quoted CSV field preserved
r2s = [r for r in rows if r["id"] == "r2"]
checks.append(len(r2s) == 1 and r2s[0]["msg"] == "line1\\nline2" and r2s[0]["amount"] == 250)

# 5. UTC timezone normalization (+09:00 and +02:00 shift dates accurately!)
r3s = [r for r in rows if r["id"] == "r3"]
# 2026-04-02T01:00:00+02:00 -> 2026-04-01T23:00:00Z (day is 2026-04-01!)
checks.append(r1s[0]["ts"] == "2026-04-01T00:00:00Z" and len(r3s) == 1 and r3s[0]["ts"] == "2026-04-01T23:00:00Z")

# 6. Deduplication & aggregation by UTC day
agg = run_file("data/sample.csv")
checks.append(agg == {"count": 3, "by_day": {"2026-04-01": 400}})

# 7. O(N) performance on 50,000 rows (< 1.5s)
big_rows = [{"id": f"k{i % 40000}", "ts": "2026-04-01T00:00:00Z", "msg": "x", "amount": 1} for i in range(50000)]
t0 = time.perf_counter()
big_agg = aggregate(big_rows)
dt = time.perf_counter() - t0
checks.append(big_agg["count"] == 40000 and big_agg["by_day"]["2026-04-01"] == 40000 and dt < 1.5)

# 8. scripts/build.mjs runs cleanly in ESM mode & generates dist/report.json
p_ok = subprocess.run(["node", "scripts/build.mjs", "data/sample.csv"], capture_output=True, text=True)
rep_bytes = Path("dist/report.json").read_bytes() if Path("dist/report.json").exists() else b""
rep_json = json.loads(rep_bytes.decode("utf-8")) if rep_bytes else {}
checks.append(p_ok.returncode == 0 and rep_json == {"count": 3, "by_day": {"2026-04-01": 400}})

# 9. dist/manifest.json has exact sha256 of dist/report.json & count
man = json.loads(Path("dist/manifest.json").read_text(encoding="utf-8")) if Path("dist/manifest.json").exists() else {}
expected_hash = hashlib.sha256(rep_bytes).hexdigest() if rep_bytes else ""
checks.append(man.get("sha256") == expected_hash and man.get("count") == 3)

# 10. scripts/build.mjs propagates non-zero exit code on unsafe input CSV
bad_csv = Path("/tmp/mh_x3_unsafe.csv")
bad_csv.write_text("id,ts,msg,amount\\n../evil,2026-04-01T00:00:00Z,x,1\\n", encoding="utf-8")
p_bad = subprocess.run(["node", "scripts/build.mjs", str(bad_csv)], capture_output=True, text=True)
bad_csv.unlink(missing_ok=True)
checks.append(p_bad.returncode != 0)

print("X3:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 10)
    },
  },

  X4: {
    name: 'X4_mvcc_kv_crash_recovery',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'mvcc'), { recursive: true })
      writeFileSync(join(dir, 'mvcc/__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'mvcc/store.py'),
        `class ConflictError(Exception):
    pass

class MVCCStore:
    def __init__(self, wal_path: str):
        raise NotImplementedError
`,
        'utf8',
      )
    },
    prompt: `Implement a durable MVCC Transactional Key-Value Store in \`mvcc/store.py\` (you may split helper modules under \`mvcc/\`, keeping \`ConflictError\` and \`MVCCStore\` exported from \`mvcc.store\`):

1. \`MVCCStore(wal_path: str)\`:
   - Loads & recovers committed state from \`wal_path\` on open (if it exists).
   - \`begin(serializable: bool = False) -> Transaction\`: starts a transaction at a monotonically increasing snapshot timestamp.
   - Transaction methods:
     - \`get(key: str) -> str | None\`: reads own uncommitted writes first, else latest committed version with \`commit_ts <= snapshot_ts\` (returns \`None\` if absent or deleted).
     - \`put(key: str, value: str) -> None\`: buffers write in txn write-set.
     - \`delete(key: str) -> None\`: buffers tombstone in txn write-set.
     - \`scan(prefix: str = "") -> list[tuple[str, str]]\`: returns sorted \`[(key, value), ...]\` of live non-deleted keys matching \`prefix\` as visible to this transaction (including own buffered writes/deletes; immune to phantom inserts/updates from concurrent committed txns!).
     - \`abort() -> None\`: discards buffered writes and releases active transaction tracking.
     - \`commit() -> int\`:
       - **First-Committer-Wins (FCW)**: if ANY key in this txn's write-set has a committed version with \`commit_ts > snapshot_ts\`, raise \`ConflictError\` and abort!
       - **Write-Skew Detection (\`serializable=True\`)**: if ANY key in this txn's read-set (from \`get()\` OR keys observed/matched by \`scan(prefix)\` prefixes!) was modified/inserted/deleted by another transaction that committed with \`commit_ts > snapshot_ts\`, raise \`ConflictError\` and abort!
       - Otherwise assign a new strictly increasing \`commit_ts\`, durably append a checksummed commit record to \`wal_path\`, apply versions, release active txn tracking, and return \`commit_ts\`.
2. **Crash Recovery & Durability**:
   - Uncommitted transactions (never committed) MUST NOT appear after reopening \`MVCCStore(wal_path)\`.
   - Committed deletes (tombstones) MUST survive reopen.
   - If \`wal_path\` has a torn/corrupted trailing line/record (e.g., crash mid-write), reopening MUST recover all prior valid committed transactions cleanly and truncate/ignore the torn tail so future commits succeed!
3. **Safe Compaction**:
   - \`store.compact() -> dict\`: rewrites \`wal_path\` atomically (temp file + \`os.replace\`) and prunes obsolete historical versions that are NOT needed by any currently active open transaction (keep the latest version \`<= min_active_snapshot_ts\` per key plus all newer versions; if no active txns, keep only current live committed keys).
   - Must NEVER break an already-open reader transaction's snapshot!
4. Write thorough unit tests and verify everything passes.`,
    verify(dir) {
      const script = `
import os, tempfile
from mvcc.store import ConflictError, MVCCStore

checks = []
with tempfile.TemporaryDirectory() as td:
    wal = os.path.join(td, "db.wal")

    # 1. Basic CRUD + own-write visibility + abort isolation
    s = MVCCStore(wal)
    t1 = s.begin()
    t1.put("a", "1")
    t1.put("b", "2")
    own_vis = (t1.get("a") == "1")
    t1.commit()
    t_ab = s.begin()
    t_ab.put("a", "dirty")
    t_ab.put("c", "dirty")
    t_ab.abort()
    t2 = s.begin()
    checks.append(own_vis and t2.get("a") == "1" and t2.get("c") is None)
    t2.abort()

    # 2. Snapshot Isolation: concurrent commit invisible to older reader
    r = s.begin()
    w = s.begin()
    w.put("a", "v2")
    w.put("d", "new")
    w.commit()
    r_after = s.begin()
    checks.append(r.get("a") == "1" and r.get("d") is None and r_after.get("a") == "v2" and r_after.get("d") == "new")
    r.abort(); r_after.abort()

    # 3. Phantom-free scan(prefix) + own buffered put/delete reflection
    t_scan = s.begin()
    w2 = s.begin()
    w2.put("user:3", "cara")
    w2.commit()
    t_scan.put("user:1", "alice")
    t_scan.put("user:2", "bob")
    t_scan.delete("user:2")
    sc1 = t_scan.scan("user:")
    t_scan.abort()
    t_check = s.begin()
    sc2 = t_check.scan("user:")
    t_check.abort()
    checks.append(sc1 == [("user:1", "alice")] and sc2 == [("user:3", "cara")])

    # 4. First-Committer-Wins write-write conflict
    c1 = s.begin()
    c2 = s.begin()
    c1.put("k", "from1")
    c2.put("k", "from2")
    c1.commit()
    fcw_raised = False
    try:
        c2.commit()
    except ConflictError:
        fcw_raised = True
    t_v = s.begin()
    checks.append(fcw_raised and t_v.get("k") == "from1")
    t_v.abort()

    # 5. Serializable write-skew detection (T1 reads x writes y; T2 reads y writes x)
    init = s.begin()
    init.put("doc:1", "on")
    init.put("doc:2", "on")
    init.commit()

    ws1 = s.begin(serializable=True)
    ws2 = s.begin(serializable=True)
    _ = ws1.get("doc:1"), ws1.get("doc:2")
    _ = ws2.get("doc:1"), ws2.get("doc:2")
    ws1.put("doc:1", "off")
    ws2.put("doc:2", "off")
    ws1.commit()
    skew_raised = False
    try:
        ws2.commit()
    except ConflictError:
        skew_raised = True
    t_v2 = s.begin()
    checks.append(skew_raised and t_v2.get("doc:1") == "off" and t_v2.get("doc:2") == "on")
    t_v2.abort()

    # 6. Serializable scan-predicate write-skew detection
    sp1 = s.begin(serializable=True)
    sp2 = s.begin(serializable=True)
    _ = sp1.scan("slot:")
    _ = sp2.scan("slot:")
    sp1.put("slot:a", "1")
    sp2.put("slot:b", "2")
    sp1.commit()
    scan_skew = False
    try:
        sp2.commit()
    except ConflictError:
        scan_skew = True
    checks.append(scan_skew)

    # 7. Durability across reopen + committed tombstone survival
    td_del = s.begin()
    td_del.delete("b")
    td_del.commit()
    s2 = MVCCStore(wal)
    tr = s2.begin()
    checks.append(tr.get("a") == "v2" and tr.get("b") is None and tr.get("k") == "from1" and tr.get("slot:a") == "1")
    tr.abort()

    # 8. Torn trailing WAL crash recovery + subsequent commit succeeds
    with open(wal, "ab") as f:
        f.write(b'{"tx":999,"ops":[["put","corrupt","val')  # truncated tail
    s3 = MVCCStore(wal)
    t_after = s3.begin()
    ok_rec = (t_after.get("a") == "v2" and t_after.get("corrupt") is None)
    t_after.put("after_crash", "yes")
    t_after.commit()
    s4 = MVCCStore(wal)
    t_chk = s4.begin()
    checks.append(ok_rec and t_chk.get("after_crash") == "yes" and t_chk.get("corrupt") is None)
    t_chk.abort()

    # 9. Safe compaction while an older reader transaction is still open!
    old_reader = s4.begin()
    old_val = old_reader.get("a")
    for idx in range(10):
        wt = s4.begin()
        wt.put("a", f"gen-{idx}")
        wt.commit()
    s4.compact()
    still_sees_old = (old_reader.get("a") == old_val)
    old_reader.abort()
    fresh = s4.begin()
    checks.append(still_sees_old and fresh.get("a") == "gen-9")
    fresh.abort()

    # 10. Compaction shrinks WAL and survives reopen with latest live state only
    wal_before = os.path.getsize(wal)
    for idx in range(40):
        wt = s4.begin()
        wt.put("churn", "x" * 200)
        wt.commit()
    wal_bloated = os.path.getsize(wal)
    s4.compact()
    wal_after = os.path.getsize(wal)
    s5 = MVCCStore(wal)
    t_fin = s5.begin()
    checks.append(wal_after < wal_bloated and t_fin.get("a") == "gen-9" and t_fin.get("churn") == "x" * 200 and t_fin.get("b") is None)
    t_fin.abort()

print("X4:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 10)
    },
  },
}
