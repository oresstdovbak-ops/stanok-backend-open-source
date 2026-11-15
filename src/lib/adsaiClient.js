// Повідомляє окремий продукт AdsAI (репозиторій ai-ads-saas — AI на ім'я Fable 5, що сам
// веде рекламу в Meta/TikTok/Google) про реально оплачене замовлення: виручка + собівартість.
// AdsAI сам документує в СВОЄМУ CLAUDE.md, що це його головний блокер — таблиця `sales`
// порожня без зовнішнього джерела, тож цикл рішень порівнює оголошення лише за кліками й
// показами, ніколи за грошима. Це і є те зовнішнє джерело.
//
// Викликається з ДВОХ місць (обидва — момент, коли гроші реально визнані):
//  - services/novaposhta.js, коли `shouldResolveNow` (накладений платіж підтверджено НП);
//  - routes/orders.js POST /:id/payment-status, коли LiqPay/Monobank повернули status "success".
//
// Best-effort, як lib/notifyImportant.js: відсутнє підключення чи недоступність AdsAI НІКОЛИ
// не повинні ламати чи сповільнювати відповідь власнику CRM. Ця функція свідомо НЕ ловить
// власні помилки в try/catch — виклик завжди супроводжується `.catch()` на боці caller'а,
// той самий підхід, що вже є для notifyImportant(...) у novaposhta.js.
const axios = require("axios");
const prisma = require("./prisma");

// Поки ADSAI_URL не заданий у .env цього оточення — інтеграція просто мовчить (не помилка,
// це нормальний стан для будь-якого оточення, де AdsAI ще не розгорнутий поруч).
const ADSAI_URL = process.env.ADSAI_URL;

async function notifyAdsaiConversion(businessId, { orderId, amount, productId, qty, extraItems, chatId }) {
  if (!ADSAI_URL) return;

  const integration = await prisma.integration.findUnique({
    where: { businessId_type_accountKey: { businessId, type: "adsai", accountKey: "default" } },
  });
  const apiKey = integration?.connected ? integration.credentials?.apiKey : null;
  if (!apiKey) return; // бізнес не підключив AdsAI — нормальний стан для більшості

  // Собівартість — точна (product.cost за кожну фактичну одиницю), той самий підхід, що вже
  // використовує services/detailedStats.js (mostProfitable): основний товар + додаткові товари
  // з тієї ж накладної (форма "Створити ТТН" → "+").
  const productIds = [productId, ...((extraItems || []).map((i) => i.productId).filter(Boolean))].filter(Boolean);
  const products = productIds.length
    ? await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, cost: true } })
    : [];
  const costById = new Map(products.map((p) => [p.id, p.cost]));
  let cost = (costById.get(productId) || 0) * Math.max(1, Number(qty) || 1);
  for (const item of extraItems || []) {
    cost += (costById.get(item.productId) || 0) * Math.max(1, Number(item.qty) || 1);
  }

  const chat = chatId ? await prisma.chat.findUnique({ where: { id: chatId }, select: { source: true } }) : null;

  await axios.post(
    `${ADSAI_URL}/webhooks/crm-conversion`,
    { apiKey, orderId, amount, cost, source: chat?.source || null, soldAt: new Date().toISOString() },
    {
      timeout: 15000,
      // Поки ADSAI_URL — тимчасовий ngrok-тунель (безкоштовний план): без цього заголовка
      // ngrok повертає HTML-сторінку попередження замість проксі до самого AdsAI. Реальному
      // задеплоєному серверу цей заголовок не заважає — просто ігнорується.
      headers: { "ngrok-skip-browser-warning": "true" },
    }
  );
}

module.exports = { notifyAdsaiConversion };
