const crypto = require("crypto");
const axios = require("axios");

// LiqPay: signature = base64(sha1(private_key + data + private_key)), де data — це
// base64(JSON.stringify(params)). Офіційна формула (liqpay.ua/documentation/en/data_signature) —
// той самий підпис підтверджує і checkout-форму (від нас до LiqPay), і вебхук (від LiqPay
// до нас), просто в різні боки.
function buildData(params) {
  return Buffer.from(JSON.stringify(params)).toString("base64");
}

function buildSignature(data, privateKey) {
  return crypto.createHash("sha1").update(privateKey + data + privateKey).digest("base64");
}

// Checkout-форма для разових оплат (action:"pay") — фронт сам збирає прихований
// <form method="POST"> на CHECKOUT_URL із цими двома полями — LiqPay не приймає GET-редірект
// із такою кількістю параметрів.
const CHECKOUT_URL = "https://www.liqpay.ua/api/3/checkout";

// Разова оплата замовлення клієнтом (action:"pay") — publicKey/privateKey тут ЗАВЖДИ ключі
// конкретного бізнесу з Integration.credentials (routes/orders.js) — власна оплата підписки
// CRM (routes/billing.js) з 2026-09-05 йде через монобанк-еквайринг (lib/monobank.js), не тут.
// Без server_url — статус оплати перевіряємо активним запитом (checkStatus нижче), а не чекаємо
// вебхук: приватний ключ тут належить бізнесу, а не платформі, і заводити для кожного бізнеса
// свій публічний server_url — зайва складність, якої MVP не потребує.
function buildPayCheckout({ publicKey, privateKey, amount, currency = "UAH", description, orderId, resultUrl }) {
  const params = {
    version: 3,
    public_key: publicKey,
    action: "pay",
    amount,
    currency,
    description,
    order_id: orderId,
    result_url: resultUrl,
  };
  const data = buildData(params);
  const signature = buildSignature(data, privateKey);
  return { data, signature, checkoutUrl: CHECKOUT_URL };
}

const STATUS_URL = "https://www.liqpay.ua/api/request";

// Живий запит статусу оплати (LiqPay API "status") — використовується замість вебхука для
// разових оплат замовлень (webhooks/pay.js/routes/orders.js), де приватний ключ бізнесу, а не
// платформи, і публічний server_url заводити нема сенсу.
async function checkStatus({ publicKey, privateKey, orderId }) {
  const params = { version: 3, public_key: publicKey, action: "status", order_id: orderId };
  const data = buildData(params);
  const signature = buildSignature(data, privateKey);
  const { data: result } = await axios.post(STATUS_URL, { data, signature }, { timeout: 15000 });
  return result; // { status: "success" | "failure" | "wait_accept" | ... }
}

module.exports = {
  buildPayCheckout,
  checkStatus,
  CHECKOUT_URL,
};
