const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth, requireOwner, isPastDeadlineWithGrace } = require("../lib/auth");
const { createInvoiceWithCardSave } = require("../lib/monobank");

const router = asyncRouter();
router.use(requireAuth);

const SUBSCRIPTION_PRICE_UAH = Number(process.env.SUBSCRIPTION_PRICE_UAH) || 299;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:4000";

// GET /api/billing/status — дані для каскаду попереджень (30/14/5/останній день, App.jsx)
// і екрана "Підписка". requireAuth (lib/auth.js) навмисно НЕ гейтить /api/billing/* — інакше
// побачити цей самий статус і оплатити стало б неможливим після завершення тріалу.
router.get("/status", async (req, res) => {
  const business = await prisma.business.findUnique({
    where: { id: req.businessId },
    select: { trialEndsAt: true, subscriptionActive: true, subscriptionRenewsAt: true, lastPaymentAt: true },
  });
  // daysLeft рахуємо від НАЙБЛИЖЧОГО реального дедлайну: поки не оплачено — від кінця тріалу
  // (trialEndsAt), після оплати — від наступного щомісячного списання (subscriptionRenewsAt),
  // щоб той самий каскад попереджень (App.jsx) працював і для нагадувань перед черговою
  // оплатою, не лише для першого переходу з тріалу на підписку.
  const deadlineAt = business.subscriptionActive ? business.subscriptionRenewsAt : business.trialEndsAt;
  const daysLeft = deadlineAt
    ? Math.ceil((deadlineAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
    : null;
  res.json({
    trialEndsAt: business.trialEndsAt,
    subscriptionActive: business.subscriptionActive,
    subscriptionRenewsAt: business.subscriptionRenewsAt,
    lastPaymentAt: business.lastPaymentAt,
    daysLeft,
    // isPastDeadlineWithGrace (lib/auth.js) — ТА САМА функція, що реально гейтить 402 на всіх
    // інших роутах. День закінчення тріалу лишається доступним (з попередженням "останній
    // день"), блок настає лише через повну добу грейс-періоду. Рахуємо від trialEndsAt (не від
    // deadlineAt/subscriptionRenewsAt вище) — саме це поле звіряє гейт; після оплати
    // subscriptionActive=true і так вимикає блок незалежно від дати наступного списання.
    blocked: !business.subscriptionActive && isPastDeadlineWithGrace(business.trialEndsAt),
    priceUah: SUBSCRIPTION_PRICE_UAH,
  });
});

// POST /api/billing/checkout — Монобанк-еквайринг, ПЕРШИЙ платіж (2026-09-05, замінює LiqPay —
// ФОП власника вже в монобанку, нижча комісія). Рахунок створюється зі saveCardData — картка
// власника токенізується під час цієї оплати, а ВСІ наступні щомісячні списання далі йдуть
// кроном (index.js chargeMonobankRenewals), без повторного заходу на сторінку оплати — модель
// монобанку виявилась не "вони самі спишуть за розкладом" (як для LiqPay), а "ми самі просимо
// списати зі збереженої картки", з'ясовано живою перевіркою 2026-09-06 (lib/monobank.js).
router.post("/checkout", requireOwner, async (req, res) => {
  if (!process.env.MONOBANK_MERCHANT_TOKEN) {
    return res.status(503).json({ error: "Оплата ще не налаштована на сервері (MONOBANK_MERCHANT_TOKEN)" });
  }

  // walletId — навмисно businessId: вебхук (webhooks/monobank.js) зіставляє платіж із бізнесом
  // саме через це поле, без окремої таблиці відповідностей.
  const { invoiceId, pageUrl } = await createInvoiceWithCardSave({
    amountUah: SUBSCRIPTION_PRICE_UAH,
    walletId: req.businessId,
    redirectUrl: `${FRONTEND_URL}/?billing=success`,
    webHookUrl: `${BACKEND_URL}/webhooks/monobank/invoice`,
  });

  // Довідково (адмін-панель/дебаг) — саме зарахування оплати вебхук робить за walletId, не за
  // цим полем.
  await prisma.business.update({ where: { id: req.businessId }, data: { subscriptionOrderId: invoiceId } });

  res.json({ checkoutUrl: pageUrl });
});

module.exports = router;
