const axios = require("axios");
const prisma = require("../lib/prisma");
const { getOrCreatePlaceholderProduct } = require("../lib/placeholderProduct");
const { reserveStockForOrder } = require("../lib/productStockDeduction");

// Kasta HUB API (hub.kasta.ua/api-docs) — живий Swagger, перевірено напряму 2026-09-15, не
// вгадано. Авторизація — НЕ Bearer: токен передається напряму в Authorization header
// ("Authorization: <your-token-here>", підтверджено докою).
const KASTA_BASE = "https://hub.kasta.ua/api";

// "Бажаний розмір батчу 1000 SKU" (сама дока) — чанк по 500 з запасом, той самий обережний
// підхід, що вже є для Prom (services/prom.js STOCK_PUSH_CHUNK_SIZE), хоч тут ліміт і
// задокументований прямо, на відміну від Prom.
const STOCK_PUSH_CHUNK_SIZE = 500;

function classifyKastaError(err) {
  const status = err.response?.status;
  const data = err.response?.data;
  if (data && typeof data === "object") {
    if (typeof data.message === "string" && data.message.trim()) return data.message;
    if (typeof data.error === "string" && data.error.trim()) return data.error;
  }
  if (typeof data === "string" && data.trim()) return `Kasta API повернув неочікувану відповідь (HTTP ${status ?? "?"})`;
  return err.message;
}

// POST /api/products/update-stock/id — пряме REST-оновлення залишку по unique_sku_id (наш
// ВЛАСНИЙ ідентифікатор товару, встановлений при завантаженні на Kasta — те саме поле, що
// віддає GET /products/list, services/platformImport.js fetchKastaCandidates). Відповідь —
// {updated: [...], not_found: [...]} ОКРЕМО НА КОЖЕН товар, той самий принцип
// підтверджуваності, що вже є для Prom (services/prom.js pushStockToProm).
//
// ОБМЕЖЕННЯ (навмисне, не забутий кейс): products тут мають прийти ВЖЕ відфільтрованими на
// рівні виклику (routes/products.js POST /sync-stock) — лише ті, де на Product.externalIds
// реально є kasta-id (товар свідомо ЗВ'ЯЗАНО з конкретним лістингом на Kasta через модалку
// "Імпортувати з платформ" → зв'язати). Kasta REST API не має способу оновити залишок товару,
// про unique_sku_id якого вона не знає, — і, на відміну від Prom (де ми самі керуємо offer id
// через власний YML-фід), тут ми НЕ можемо просто "припустити", що наш Product.id збігається
// з чимось на Kasta: ці товари могли бути завантажені туди зовсім іншим шляхом задовго до
// підключення CRM.
async function pushStockToKasta(integration, products) {
  const token = integration.credentials?.token;
  if (!token) throw new Error("Kasta не підключено");

  const updated = [];
  const notFound = [];
  for (let i = 0; i < products.length; i += STOCK_PUSH_CHUNK_SIZE) {
    const chunk = products.slice(i, i + STOCK_PUSH_CHUNK_SIZE);
    const payload = {
      items: chunk.map((p) => ({ unique_sku_id: p.kastaId, stock: Math.max(0, p.stock || 0) })),
    };
    const { data } = await axios.post(`${KASTA_BASE}/products/update-stock/id`, payload, {
      headers: { Authorization: token, "Content-Type": "application/json" },
      timeout: 20000,
    });
    // Живий Swagger (hub.kasta.ua/api-docs) підтвердив реальну відповідь: ключ "not-found" (з
    // дефісом, не "not_found"), а елементи updated/not-found — ОБ'ЄКТИ {unique_sku_id}, не голі
    // рядки. Стара версія читала неіснуюче поле data.not_found — воно ЗАВЖДИ undefined, тож
    // "непушнуті" товари ніколи не потрапляли в notFound, а stockPush.js/App.jsx рахують товар
    // збійним лише коли notFound.length > 0 — 0 і 0 виглядає як повний успіх. Реальний живий
    // симптом (2026-09-27): власник тиснув "Синхронізувати склад", Kasta відповідала "все ок",
    // а товари, яких Kasta не знайшла за unique_sku_id, залишок на сайті не оновлювали — і
    // ніхто про це не дізнавався.
    if (Array.isArray(data?.updated)) updated.push(...data.updated.map((u) => u?.unique_sku_id ?? u));
    if (Array.isArray(data?.["not-found"])) notFound.push(...data["not-found"].map((u) => u?.unique_sku_id ?? u));
  }
  return { updated, notFound };
}

// Тягне нові замовлення з Kasta (GET /api/orders/list, курсорна пагінація — живий запит на
// акаунті FOTONX підтвердив: жодного date-range фільтра дока не документує, лише cursor) і
// заводить Order+Chat — той самий принцип, що й services/prom.js/rozetka.js. Kasta повертає
// номер ЕН прямо в delivery_properties.declaration_number (підтверджено живим запитом) —
// одразу пишемо в Order.ttn, далі статус/тег/"Нова Пошта" підхоплюється тим самим генеричним
// механізмом, що вже працює для Prom.
//
// ОБМЕЖЕННЯ (свідоме, не забутий кейс): на відміну від Prom (дата створення є в кожному
// замовленні), Kasta не віддає окреме поле "дата створення замовлення" в цьому списку —
// найближчий проксі, задокументований у Swagger-прикладі, це подія типу "Created" у масиві
// statuses[]. Якщо її з якоїсь причини нема (напр. дуже старе замовлення без цього запису) —
// НЕ відкидаємо замовлення мовчки (як для Prom, де є надійна дата), а імпортуємо без фільтра
// "старше за підключення" — гірший випадок: один раз побачити вже закрите замовлення як
// "нове" (власник просто проігнорує/заархівує), а не тихо загубити живе.
async function importOrdersFromKasta(integration) {
  const token = integration.credentials?.token;
  if (!token) return { imported: 0 };
  const businessId = integration.businessId;

  const { data } = await axios.get(`${KASTA_BASE}/orders/list`, {
    headers: { Authorization: token },
    timeout: 20000,
  });

  const orders = data?.items || [];
  if (!orders.length) return { imported: 0 };

  const products = await prisma.product.findMany({ where: { businessId }, select: { id: true, externalIds: true, article: true } });
  const productByKastaSku = new Map(products.filter((p) => p.externalIds?.kasta).map((p) => [String(p.externalIds.kasta), p]));
  // supplier_code у позиції замовлення Kasta — артикул постачальника (той самий, що власник
  // міг уже вписати в Product.article вручну чи з іншої платформи) — другий, слабший спосіб
  // зматчити товар, коли unique_sku_id ще не зв'язано кнопкою "Зв'язати з Kasta".
  const productByArticle = new Map(products.filter((p) => p.article).map((p) => [p.article, p]));

  let imported = 0;
  let ttnBackfilled = 0;

  for (const o of orders) {
    const rawTtn = String(o.delivery_properties?.declaration_number || "").trim() || null;
    const ttn = rawTtn && !(await prisma.order.findFirst({ where: { ttn: rawTtn } })) ? rawTtn : null;

    const externalOrderId = integration.accountKey === "default" ? String(o.id) : `${integration.accountKey}:${o.id}`;
    const existing = await prisma.order.findFirst({
      where: { businessId, externalSource: "kasta", externalOrderId },
    });
    if (existing) {
      if (ttn && !existing.ttn) {
        await prisma.order.update({ where: { id: existing.id }, data: { ttn } });
        ttnBackfilled += 1;
      }
      continue;
    }

    const createdEvent = (o.statuses || []).find((s) => s.type === "Created");
    if (createdEvent?.created_at && new Date(createdEvent.created_at) < integration.connectedAt) continue;

    const items = (o.ordered_items || []).filter((it) => Number(it.quantity) > 0);
    if (items.length === 0) continue;

    const matches = items.map((it) => {
      if (it.unique_sku_id) {
        const byId = productByKastaSku.get(String(it.unique_sku_id));
        if (byId) return byId;
      }
      const supplierCode = String(it.supplier_code || "").trim();
      return supplierCode ? productByArticle.get(supplierCode) : null;
    });
    let mainIdx = matches.findIndex(Boolean);
    let mainProduct = mainIdx >= 0 ? matches[mainIdx] : null;

    // Жодна позиція не зматчилась — НЕ заводимо новий товар (до 2026-09-18 заводили, див.
    // коментар при імпорті в prom.js — той самий живий інцидент на FOTONX, той самий фікс).
    if (!mainProduct) {
      mainProduct = await getOrCreatePlaceholderProduct(businessId);
      mainIdx = 0;
    }
    // productId додаткових позицій — щоб зі складу списувались ВСІ товари замовлення, а не лише перший.
    const extraItems = items
      .map((it, idx) => ({ it, idx }))
      .filter(({ idx }) => idx !== mainIdx)
      .map(({ it, idx }) => ({ productId: matches[idx]?.id ?? null, name: it.kind || it.supplier_code || "Товар", qty: it.quantity || 1 }));

    const rawPhone = o.client?.phone || o.shipping_address?.phone || null;
    const rawChatExternalId = rawPhone || String(o.id);
    const chatExternalId =
      integration.accountKey === "default" ? rawChatExternalId : `${integration.accountKey}:${rawChatExternalId}`;
    const chatName =
      [o.client?.first_name, o.client?.last_name].filter(Boolean).join(" ") || `Kasta #${o.id}`;

    const chat = await prisma.chat.upsert({
      where: { businessId_source_externalId: { businessId, source: "kasta", externalId: chatExternalId } },
      update: {
        lastMessage: `Замовлення #${o.id}`,
        lastMessageAt: new Date(),
        archived: false,
        ...(rawPhone ? { phone: rawPhone } : {}),
      },
      create: {
        businessId,
        source: "kasta",
        externalId: chatExternalId,
        name: chatName,
        phone: rawPhone,
        tag: "Оформлено",
        lastMessage: `Замовлення #${o.id}`,
        lastMessageAt: new Date(),
        integrationId: integration.id,
      },
    });

    const amount = items.reduce((sum, it) => sum + (Number(it.new_price) || 0) * (Number(it.quantity) || 1), 0);

    const createdOrder = await prisma.order.create({
      data: {
        businessId,
        productId: mainProduct.id,
        qty: items[mainIdx]?.quantity || 1,
        extraItems: extraItems.length ? extraItems : null,
        chatId: chat.id,
        amount: Math.round(amount),
        status: "new",
        externalSource: "kasta",
        externalOrderId,
        ttn,
      },
    });
    // Склад: списуємо при створенні, не чекаючи "видано" (lib/productStockDeduction.js).
    await reserveStockForOrder(createdOrder).catch((err) => console.error("[kasta] reserveStock:", err.message));
    imported += 1;
  }

  return { imported, ...(ttnBackfilled ? { ttnBackfilled } : {}) };
}

async function syncKastaOrders(businessId) {
  const integrations = await prisma.integration.findMany({
    where: { type: "kasta", connected: true, ...(businessId ? { businessId } : {}) },
  });
  if (integrations.length === 0) return { skipped: true, reason: "Kasta не підключено" };

  let imported = 0;
  let ttnBackfilled = 0;
  const errors = [];
  for (const integration of integrations) {
    try {
      const result = await importOrdersFromKasta(integration);
      imported += result.imported;
      ttnBackfilled += result.ttnBackfilled || 0;
    } catch (err) {
      const message = classifyKastaError(err);
      console.error(`[kasta sync] business ${integration.businessId}:`, message);
      errors.push(message);
    }
  }
  return { imported, ...(ttnBackfilled ? { ttnBackfilled } : {}), ...(errors.length ? { errors: [...new Set(errors)] } : {}) };
}

module.exports = { pushStockToKasta, classifyKastaError, importOrdersFromKasta, syncKastaOrders };
