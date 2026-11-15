// Вебхук Монобанк-еквайрингу (routes/billing.js checkout ПЕРШИЙ платіж, і index.js
// chargeMonobankRenewals ЩОМІСЯЧНІ списання зі збереженої картки — обидва шлють сюди той самий
// webHookUrl, тіло завжди має форму InvoiceStatusResponse). Публічний ендпоінт (монобанк не може
// пройти наш JWT) — довіра тримається на перевірці підпису (x-sign) нижче, не на businessId у
// URL; саме payload.walletData.walletId (== businessId, ми самі так завели в lib/monobank.js)
// визначає, якому бізнесу зарахувати — а не сам факт запиту.
const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { verifyWebhookSignature } = require("../lib/monobank");
const { fireLeadEvent } = require("../lib/adConversions");

const router = asyncRouter();

const SUCCESS_STATUSES = new Set(["success"]);
const FAILED_STATUSES = new Set(["failure", "reversed", "expired"]);
const SUBSCRIPTION_PRICE_UAH = Number(process.env.SUBSCRIPTION_PRICE_UAH) || 299;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

router.post("/invoice", async (req, res) => {
  // Монобанк чекає HTTP 200 незалежно від внутрішнього результату — інакше ретраїть той самий
  // колбек. Тому відповідаємо 200 одразу, а помилки лише логуються.
  res.status(200).send("OK");

  const signature = req.headers["x-sign"];
  const ok = await verifyWebhookSignature(req.rawBody, signature);
  if (!ok) {
    console.error("[monobank webhook] недійсний підпис — можлива підробка запиту");
    return;
  }

  const payload = req.body;
  const walletId = payload.walletData?.walletId;
  if (!walletId) {
    // Не мало б статись — saveCardData завжди передається (lib/monobank.js), і монобанк завжди
    // повертає walletData, коли він був заданий при створенні рахунку/списанні. Якщо все ж
    // немає — просто нема кого зарахувати, нічого не робимо.
    console.error("[monobank webhook] у payload немає walletData.walletId", payload.invoiceId);
    return;
  }

  const business = await prisma.business.findUnique({ where: { id: walletId } });
  if (!business) {
    console.error(`[monobank webhook] не знайдено бізнес за walletId ${walletId}`);
    return;
  }

  if (SUCCESS_STATUSES.has(payload.status)) {
    // Purchase-подія рекламних пікселів (lib/adConversions.js, 100% ваги ліда) — лише на
    // ПЕРШІЙ оплаті (business.lastPaymentAt ще null ДО апдейту нижче), не на щомісячних
    // поновленнях (той самий вебхук обслуговує й index.js chargeMonobankRenewals). Атрибуція
    // по кліку зазвичай НЕ переживає місяць тріалу (Meta — 7 днів, TikTok — до 28) — головна
    // користь цієї події не точний ROAS-звіт, а список реальних платників для
    // Lookalike/value-based оптимізації.
    const isFirstPayment = !business.lastPaymentAt;

    await prisma.business.update({
      where: { id: business.id },
      data: {
        subscriptionActive: true,
        subscriptionRenewsAt: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000),
        lastPaymentAt: new Date(),
        monobankCardToken: payload.walletData?.cardToken || business.monobankCardToken,
        subscriptionOrderId: payload.invoiceId,
      },
    });

    if (isFirstPayment) {
      fireLeadEvent("purchase", business, {
        value: SUBSCRIPTION_PRICE_UAH,
        eventId: require("crypto").randomUUID(),
        eventSourceUrl: FRONTEND_URL,
      });
    }
  } else if (FAILED_STATUSES.has(payload.status)) {
    // Не списалось (картка/баланс) — знімаємо subscriptionActive, гейт у lib/auth.js знову
    // спрацює за trialEndsAt (isPastDeadlineWithGrace). monobankCardToken НЕ чистимо — картка
    // могла просто тимчасово не мати коштів, наступний місяць кроном спробує знову з тим самим
    // токеном.
    await prisma.business.update({ where: { id: business.id }, data: { subscriptionActive: false } });
  }
  // "created"/"processing"/"hold" — платіж ще не завершився, чекаємо фінальний статус наступним
  // вебхуком, нічого не пишемо.
});

module.exports = router;
