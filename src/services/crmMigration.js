const axios = require("axios");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// keyCRM: офіційний OpenAPI (https://docs.keycrm.app/) — Bearer-ключ, базовий сервер
// https://openapi.keycrm.app/v1, ліміт 20 запитів/хв на ключ. Схеми звірені напряму з
// сирим api.yaml (не вгадування): OrderWithIncludes (buyer.full_name/phone, grand_total,
// shipping.tracking_code/shipping_address_city, products[].name/quantity, ordered_at) і
// BuyerWithIncludes (full_name, phone — масив рядків, на відміну від buyer.phone у замовленні).
const KEYCRM_BASE = "https://openapi.keycrm.app/v1";
// Кап на кількість сторінок за один запуск (50 записів/сторінка) — власник із великою історією
// просто запускає імпорт ще раз, дедуп за ттн/телефоном (importCrm.js) робить повторний запуск
// безпечним, не дублює вже перенесене. Пауза між сторінками — з запасом під ліміт 20/хв.
const KEYCRM_MAX_PAGES = 10;
const KEYCRM_PAGE_SIZE = 50;

async function fetchKeyCrmRows(apiKey) {
  const headers = { Authorization: `Bearer ${apiKey}` };

  const orders = [];
  for (let page = 1; page <= KEYCRM_MAX_PAGES; page++) {
    const { data } = await axios.get(`${KEYCRM_BASE}/order`, {
      headers,
      params: { page, limit: KEYCRM_PAGE_SIZE, include: "buyer,products.offer,shipping", sort: "-id" },
      timeout: 20000,
    });
    const rows = data?.data || [];
    for (const o of rows) {
      orders.push({
        name: o.buyer?.full_name || null,
        phone: o.buyer?.phone || null,
        city: o.shipping?.shipping_address_city || null,
        product: o.products?.[0]?.name || null,
        qty: o.products?.[0]?.quantity || 1,
        amount: o.grand_total,
        ttn: o.shipping?.tracking_code || null,
        // Воронка статусів у keyCRM — довільна, налаштована власником у своєму кабінеті, і
        // надійно не мапиться на фіксований new/transit/delivered/refused без окремого запиту
        // списку статусів і ручного зіставлення (поза обсягом цього імпорту) — лишаємо
        // порожнім, normalizeStatus нижче безпечно впаде на "new".
        status: null,
        date: o.ordered_at || null,
      });
    }
    if (rows.length < KEYCRM_PAGE_SIZE) break;
    await sleep(400);
  }

  const clients = [];
  for (let page = 1; page <= KEYCRM_MAX_PAGES; page++) {
    const { data } = await axios.get(`${KEYCRM_BASE}/buyer`, {
      headers,
      params: { page, limit: KEYCRM_PAGE_SIZE },
      timeout: 20000,
    });
    const rows = data?.data || [];
    for (const b of rows) {
      clients.push({ name: b.full_name || null, phone: b.phone?.[0] || null, city: null });
    }
    if (rows.length < KEYCRM_PAGE_SIZE) break;
    await sleep(400);
  }

  return { clients, orders };
}

// SalesDrive: базовий URL — ВЛАСНИЙ піддомен акаунта (https://<домен>.salesdrive.me), не
// спільний хост, як у keyCRM — тому власник вводить і ключ, і сам піддомен (Установки →
// Загальні налаштування і інтеграції → Інші сервіси → API). Заголовок X-Api-Key (офіційна
// Swagger-сторінка api.salesdrive.me). Ліміт значно жорсткіший — 10 запитів/хв, 1000/добу —
// тому менший кап сторінок і повна пауза між запитами.
const SALESDRIVE_MAX_PAGES = 5;
const SALESDRIVE_PAGE_SIZE = 100;

// Домен вводиться власником вручну (плейсхолдер "магазин.salesdrive.me") — приймаємо як з
// протоколом, так і без, і зайвим слешем, щоб не падати на дрібниці формату.
//
// СУВОРО обмежено на *.salesdrive.me — це поле власник вводить сам, і без обмеження хоста цей
// сервер перетворився б на SSRF-проксі: будь-який автентифікований власник міг би підставити
// сюди довільний хост (внутрішній сервіс, cloud-metadata endpoint тощо) і отримати від бекенда
// запит туди з довільним заголовком X-Api-Key. Регулярка приймає лише валідний піддомен
// salesdrive.me, все інше — явна помилка, а не мовчазне "ну спробуємо".
const SALESDRIVE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.salesdrive\.me$/i;
function normalizeSalesDriveDomain(raw) {
  const host = String(raw || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
  return SALESDRIVE_HOST_RE.test(host) ? host : null;
}

async function fetchSalesDriveRows(apiKey, domain) {
  const host = normalizeSalesDriveDomain(domain);
  if (!host) {
    throw new Error("Домен акаунта SalesDrive має виглядати як «магазин.salesdrive.me» — без http:// і без зайвого шляху");
  }
  const base = `https://${host}/api`;
  const headers = { "X-Api-Key": apiKey };

  const orders = [];
  for (let page = 1; page <= SALESDRIVE_MAX_PAGES; page++) {
    const { data } = await axios.get(`${base}/order/list/`, {
      headers,
      params: { page, limit: SALESDRIVE_PAGE_SIZE },
      timeout: 20000,
    });
    const rows = data?.data || [];
    for (const o of rows) {
      const contact = o.primaryContact || {};
      const delivery = o.ord_delivery_data?.[0] || {};
      const product = o.products?.[0] || {};
      const nameParts = [contact.lName, contact.fName].filter(Boolean);
      orders.push({
        name: nameParts.join(" ") || null,
        phone: contact.phone?.[0] || null,
        city: delivery.cityName || null,
        product: product.text || product.documentName || null,
        qty: product.amount || 1,
        amount: o.paymentAmount,
        ttn: delivery.trackingNumber || null,
        // statusId у SalesDrive так само довільний на рівень акаунта (власна воронка) — та
        // сама причина, що для keyCRM вище: лишаємо порожнім, "new" безпечний дефолт.
        status: null,
        date: o.orderTime || null,
      });
    }
    if (rows.length < SALESDRIVE_PAGE_SIZE) break;
    await sleep(6500); // 10 запитів/хв — пауза з запасом, а не впритул до ліміту
  }

  // Окремого "список контактів" у цьому розділі API SalesDrive нема (лише заявки) — клієнти й
  // так витягуються з primaryContact кожного замовлення вище; findOrCreateChatForClient
  // (importCrm.js) сам дедублює за телефоном, тож повторів не буде.
  return { clients: [], orders };
}

module.exports = { fetchKeyCrmRows, fetchSalesDriveRows };
