const axios = require("axios");

// Monobank Merchant (еквайринг) API — офіційна документація api.monobank.ua/docs/acquiring.html.
// Кожен бізнес підключає СВІЙ мерчант-токен (X-Token з кабінету Mono for Business), окремо
// від будь-яких платформних ключів.
const BASE = "https://api.monobank.ua/api/merchant";

// amountUah — сума в гривнях (як Order.amount), Mono приймає копійки цілим числом.
async function createInvoice(token, { amountUah, orderId, description, redirectUrl }) {
  const { data } = await axios.post(
    `${BASE}/invoice/create`,
    {
      amount: Math.round(amountUah * 100),
      ccy: 980,
      merchantPaymInfo: { reference: orderId, destination: description },
      redirectUrl,
      validity: 24 * 60 * 60, // рахунок дійсний добу — досить для "оплати при видачі"
    },
    { headers: { "X-Token": token }, timeout: 15000 }
  );
  return data; // { invoiceId, pageUrl }
}

async function checkInvoiceStatus(token, invoiceId) {
  const { data } = await axios.get(`${BASE}/invoice/status`, {
    headers: { "X-Token": token },
    params: { invoiceId },
    timeout: 15000,
  });
  return data; // { status: "created" | "processing" | "success" | "failure" | "expired" | ... }
}

module.exports = { createInvoice, checkInvoiceStatus };
