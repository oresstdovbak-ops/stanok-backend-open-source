// Монобанк-еквайринг — оплата підписки Wardrobe CRM (routes/billing.js). Замінює LiqPay
// (2026-09-05, рішення власника: ФОП уже в монобанку, нижча комісія — 1.3% проти 2.2%).
// Офіційна специфікація: https://monobank.ua/api-docs/acquiring.
//
// Модель роботи (з'ясовано живою перевіркою 2026-09-06 — "Регулярні платежі"/subscription/create
// повертає "h2h not allowed", монобанк для власника активував саме "гаманець"/wallet): монобанк
// НЕ списує щомісяця сам. Натомість: 1) перший платіж — рахунок зі saveCardData (картка власника
// токенізується під час оплати), 2) кожен наступний місяць — САМА CRM (кроном, index.js) явно
// просить монобанк списати з уже збереженого токена картки (initiationKind:"merchant" — без
// участі власника). Одна модель вебхука на обидва випадки: тіло завжди має форму
// InvoiceStatusResponse, і коли задіяний гаманець — з полем walletData.walletId, яким ми й
// зіставляємо вебхук із конкретним бізнесом (webhooks/monobank.js).
const axios = require("axios");
const crypto = require("crypto");

const API_BASE = "https://api.monobank.ua";

// Токен продавця з особистого кабінету web.monobank.ua (розділ "Еквайринг" → "API") —
// НЕ токен особистого рахунку, окремий, видається після підключення прийому оплат.
function getToken() {
  const token = process.env.MONOBANK_MERCHANT_TOKEN;
  if (!token) throw new Error("MONOBANK_MERCHANT_TOKEN не налаштовано на сервері");
  return token;
}

// POST /api/merchant/invoice/create з saveCardData — ПЕРШИЙ платіж, під час якого картка
// власника токенізується в "гаманець" (walletId — навмисно businessId, щоб пізніше зіставляти
// вебхуки без окремої таблиці). → { invoiceId, pageUrl }, pageUrl — готова сторінка монобанку,
// де власник вводить картку.
async function createInvoiceWithCardSave({ amountUah, walletId, redirectUrl, webHookUrl }) {
  const { data } = await axios.post(
    `${API_BASE}/api/merchant/invoice/create`,
    {
      amount: Math.round(amountUah * 100), // монобанк рахує в копійках, не гривнях
      ccy: 980, // ISO 4217 код гривні
      redirectUrl,
      webHookUrl,
      saveCardData: { saveCard: true, walletId },
    },
    { headers: { "X-Token": getToken() }, timeout: 15000 }
  );
  return data; // { invoiceId, pageUrl }
}

// POST /api/merchant/wallet/payment — ЩОМІСЯЧНЕ повторне списання з уже збереженої (з першого
// платежу) картки. initiationKind:"merchant" означає "з ініціативи продавця" (регулярний
// платіж) — власник ніяк не бере участі й нічого не підтверджує, на відміну від "client"
// (коли клієнт сам щоразу тисне "оплатити збереженою карткою").
async function chargeWalletCard({ cardToken, amountUah, webHookUrl }) {
  const { data } = await axios.post(
    `${API_BASE}/api/merchant/wallet/payment`,
    {
      cardToken,
      amount: Math.round(amountUah * 100),
      ccy: 980,
      initiationKind: "merchant",
      webHookUrl,
    },
    { headers: { "X-Token": getToken() }, timeout: 15000 }
  );
  return data; // { invoiceId, status, ... } — фінальний статус усе одно підтверджує вебхук
}

// Публічний ключ для перевірки підпису вебхуків (GET /api/merchant/pubkey) — сам ключ рідко
// змінюється, тож кешуємо в пам'яті процесу (переживає лише до рестарту сервера — прийнятно,
// бо запит дешевий і монобанк сам каже "не треба питати щоразу", а не "заборонено питати часто").
let cachedPubkeyPem = null;
async function getPubkeyPem() {
  if (cachedPubkeyPem) return cachedPubkeyPem;
  const { data } = await axios.get(`${API_BASE}/api/merchant/pubkey`, {
    headers: { "X-Token": getToken() },
    timeout: 15000,
  });
  // Ключ приходить base64-закодований, а всередині — вже готовий PEM-текст
  // ("-----BEGIN PUBLIC KEY-----..."), Node розуміє такий рядок напряму.
  cachedPubkeyPem = Buffer.from(data.key, "base64").toString("utf8");
  return cachedPubkeyPem;
}

// Перевіряє підпис вебхука (заголовок x-sign, ECDSA/SHA256 за стандартом монобанку — той
// самий підхід, що й у їхньому особистому/статементному API). rawBody — САМЕ байти оригінального
// тіла запиту (express.json({verify}) у index.js кладе їх у req.rawBody), не JSON.stringify
// назад розпарсеного об'єкта — це дало б інші байти (інший порядок ключів/пробіли) і підпис
// ніколи б не збігався.
async function verifyWebhookSignature(rawBody, signatureBase64) {
  if (!rawBody || !signatureBase64) return false;
  const pubkeyPem = await getPubkeyPem();
  try {
    return crypto.verify("sha256", rawBody, pubkeyPem, Buffer.from(signatureBase64, "base64"));
  } catch (err) {
    console.error("[monobank] помилка перевірки підпису:", err.message);
    return false;
  }
}

// На випадок якщо кешований ключ застарів (монобанк його рідко, але міняє) — скидає кеш,
// щоб наступний виклик verifyWebhookSignature перезапитав свіжий.
function invalidatePubkeyCache() {
  cachedPubkeyPem = null;
}

module.exports = {
  createInvoiceWithCardSave,
  chargeWalletCard,
  verifyWebhookSignature,
  invalidatePubkeyCache,
};
