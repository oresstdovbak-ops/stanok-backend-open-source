const axios = require("axios");

// Checkbox (ПРРО) — офіційний REST API (wiki.checkbox.ua/uk/api, api.checkbox.ua/api/docs).
// Кожен бізнес підключає СВОЮ касу (license_key, виданий при реєстрації апарату в кабінеті
// Checkbox) і pin-код свого касира — нічого спільного з lib/liqpay.js (та оплата — за
// підписку CRM самого власника, ця — фіскалізація продажу ЙОГО клієнту).
const BASE = "https://api.checkbox.ua/api/v1";

// Токен сесії касира короткоживучий і навмисно НЕ кешується в Integration.credentials —
// логінимось наново при кожному чеку/перегляді. Одна зайва мережева поїздка на клік
// значно дешевша за клас багів "протермінований токен, ніхто не помітив, поки клієнт не
// поскаржився" (та сама причина, з якої ключ Anthropic (routes/integrations.js) перевіряється
// живим запитом одразу при підключенні, а не відкладено).
async function signIn(licenseKey, pinCode) {
  const { data } = await axios.post(
    `${BASE}/cashier/signinPinCode`,
    { pin_code: pinCode },
    { headers: { "X-License-Key": licenseKey }, timeout: 15000 }
  );
  return data.access_token;
}

async function getActiveShift(licenseKey, accessToken) {
  try {
    const { data } = await axios.get(`${BASE}/cashier/shift`, {
      headers: { Authorization: `Bearer ${accessToken}`, "X-License-Key": licenseKey },
      timeout: 15000,
    });
    return data;
  } catch (err) {
    if (err.response?.status === 404) return null;
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Відкриття зміни асинхронне на боці Checkbox (POST /shifts повертає 202, каса відкривається
// за лаштунками) — опитуємо статус, поки зміна фактично не стане OPENED, максимум ~10с.
async function ensureShiftOpen(licenseKey, accessToken) {
  const existing = await getActiveShift(licenseKey, accessToken);
  if (existing && existing.status === "OPENED") return existing;

  if (!existing || existing.status === "CLOSED") {
    await axios.post(
      `${BASE}/shifts`,
      {},
      { headers: { Authorization: `Bearer ${accessToken}`, "X-License-Key": licenseKey }, timeout: 15000 }
    );
  }

  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    const shift = await getActiveShift(licenseKey, accessToken);
    if (shift?.status === "OPENED") return shift;
  }
  throw new Error("Зміна не відкрилась за 10 секунд — спробуй ще раз через хвилину");
}

// Один агрегований рядок на все замовлення (сума = order.amount) — точний розподіл ціни
// між основним товаром і extraItems у нас не зберігається (Order.amount — це одна підсумкова
// сума), тож дроблення на кілька рядків з вигаданими цінами дало б хибну точність.
function buildGoodsLine(order, productName) {
  const title = order.extraItems?.length
    ? `${productName} та ще ${order.extraItems.length} товар(и)`
    : productName;
  return [
    {
      good: { code: order.id, name: title, price: Math.round(order.amount * 100) },
      quantity: 1000,
    },
  ];
}

// paymentType: "CASH" | "CARD" — обирає власник на кнопці "Створити чек" (CRM сама не знає,
// готівкою чи карткою клієнт фактично розрахувався).
async function createSaleReceipt({ licenseKey, pinCode, order, productName, paymentType = "CARD", deliveryEmail, deliveryPhone }) {
  const accessToken = await signIn(licenseKey, pinCode);
  await ensureShiftOpen(licenseKey, accessToken);

  const payload = {
    goods: buildGoodsLine(order, productName),
    payments: [{ type: paymentType === "CASH" ? "CASH" : "CARD", value: Math.round(order.amount * 100) }],
  };
  if (deliveryEmail || deliveryPhone) {
    payload.delivery = {
      ...(deliveryEmail ? { email: deliveryEmail } : {}),
      ...(deliveryPhone ? { phone: deliveryPhone } : {}),
    };
  }

  const { data: receipt } = await axios.post(`${BASE}/receipts/sell`, payload, {
    headers: { Authorization: `Bearer ${accessToken}`, "X-License-Key": licenseKey },
    timeout: 20000,
  });

  return { id: receipt.id, status: receipt.status };
}

// Готовий HTML самого чеку — для перегляду/друку власником (GET /:id/checkbox-receipt/html,
// routes/orders.js). Публічного лінка без авторизації Checkbox не видає, тож клієнту чек
// власник пересилає сам (посилання на цей роут, скріншот тощо), а не автоматично.
async function fetchReceiptHtml(licenseKey, pinCode, receiptId) {
  const accessToken = await signIn(licenseKey, pinCode);
  const { data } = await axios.get(`${BASE}/receipts/${receiptId}/html`, {
    headers: { Authorization: `Bearer ${accessToken}`, "X-License-Key": licenseKey },
    timeout: 15000,
  });
  return data;
}

module.exports = { signIn, createSaleReceipt, fetchReceiptHtml };
