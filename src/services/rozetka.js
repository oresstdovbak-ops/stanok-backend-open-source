const axios = require("axios");
const prisma = require("../lib/prisma");
const { getOrCreatePlaceholderProduct } = require("../lib/placeholderProduct");
const { reserveStockForOrder } = require("../lib/productStockDeduction");

// Rozetka Маркетплейс API (api-seller.rozetka.com.ua/apidoc) — живий Swagger, перевірено
// напряму на реальному підключеному акаунті (FOTONX), не вгадано. Авторизація — Bearer
// token, підтверджено докою ("Допустимі значення: \"Bearer {token}\"").
const ROZETKA_API_URL = "https://api-seller.rozetka.com.ua";

const LINK_RETRY_MS = 30 * 60 * 1000;
const lastLinkAttempt = new Map();

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

function classifyRozetkaError(err) {
  const status = err.response?.status;
  const data = err.response?.data;
  if (data && typeof data === "object" && data.errors?.message) return String(data.errors.message);
  if (typeof data === "string" && data.trim()) return `Rozetka API повернув неочікувану відповідь (HTTP ${status ?? "?"})`;
  return err.message;
}

// Тягне нові замовлення з Rozetka (GET /orders/search) і заводить Order+Chat — той самий
// принцип, що й services/prom.js importOrdersFromProm: Rozetka вже повертає номер ЕН прямо
// в даних замовлення (поле "ttn", підтверджено живим запитом — заповнюється, щойно продавець
// (або сам продавець через модуль Нової Пошти в кабінеті Rozetka) оформив відправлення), тож
// одразу пишемо його в Order.ttn — далі підхоплюється тим самим генеричним механізмом
// (Нова Пошта таб, live-статус, тег чату), що вже працює для Prom.
async function importOrdersFromRozetka(integration) {
  const token = integration.credentials?.token;
  if (!token) return { imported: 0 };
  const businessId = integration.businessId;

  const createdFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { data } = await axios.get(`${ROZETKA_API_URL}/orders/search`, {
    headers: authHeaders(token),
    // expand=purchases — без нього Rozetka НЕ віддає кількість по кожній позиції (лише загальну
    // total_quantity всього замовлення): раніше основному товару ставилась ця загальна кількість
    // (замовлення на 3 позиції, 21 шт. разом, списувало 21 шт. першого товару), а решті позицій — 1.
    params: { page: 1, created_from: createdFrom, sort: "-id", expand: "purchases" },
    timeout: 20000,
  });

  if (data?.success === false) {
    const message = data?.errors?.message || "Rozetka API повернула помилку";
    console.error(`[rozetka import] business ${businessId}:`, message);
    return { imported: 0, error: message };
  }

  const orders = data?.content?.orders || [];
  if (!orders.length) return { imported: 0 };

  // Product.externalIds.rozetka === rz_item_id (services/platformImport.js
  // fetchRozetkaCandidates, кнопка "Зв'язати з Rozetka") — те саме поле, що приходить у
  // кожному замовленні як items_photos[].id (живий збіг перевірено напряму на акаунті
  // FOTONX). Без цього матчингу кожне замовлення заводило б НОВИЙ товар із собівартістю 0 —
  // чистий прибуток по таких замовленнях рахувався б неправильно (заради чого власник і
  // просив цю інтеграцію в першу чергу).
  const loadProductMap = async () => {
    const products = await prisma.product.findMany({ where: { businessId }, select: { id: true, externalIds: true } });
    return new Map(products.filter((p) => p.externalIds?.rozetka).map((p) => [String(p.externalIds.rozetka), p]));
  };
  let productByRozetkaId = await loadProductMap();

  // Позиції замовлень, які ще не зв'язані з нашими товарами, — пробуємо зв'язати за артикулом
  // (каталог Rozetka ↔ Product.article), не частіше ніж раз на 30 хв на бізнес: без зв'язку позиція
  // іде на "Невизначений товар" і не списується зі складу.
  const hasUnmatched = orders.some((o) => (o.items_photos || []).some((it) => it.id && !productByRozetkaId.has(String(it.id))));
  if (hasUnmatched && Date.now() - (lastLinkAttempt.get(businessId) || 0) > LINK_RETRY_MS) {
    lastLinkAttempt.set(businessId, Date.now());
    try {
      const { linkProductsByArticle } = require("./catalogSync"); // ліниво: catalogSync тягне багато залежностей
      await linkProductsByArticle(businessId, ["rozetka"]);
      productByRozetkaId = await loadProductMap();
    } catch (err) {
      console.error(`[rozetka import] зв'язування за артикулом не вдалось (business ${businessId}):`, err.message);
    }
  }

  let imported = 0;
  let ttnBackfilled = 0;

  for (const o of orders) {
    // Той самий захист, що вже є в prom.js — клієнт міг оформити кілька замовлень, відправлені
    // ОДНІЄЮ посилкою (спільний ttn), а Order.ttn @unique глобально (реальний фізичний номер
    // не може належати двом замовленням одразу).
    const rawTtn = String(o.ttn || "").trim() || null;
    const ttn = rawTtn && !(await prisma.order.findFirst({ where: { ttn: rawTtn } })) ? rawTtn : null;

    const externalOrderId =
      integration.accountKey === "default" ? String(o.id) : `${integration.accountKey}:${o.id}`;
    const existing = await prisma.order.findFirst({
      where: { businessId, externalSource: "rozetka", externalOrderId },
    });
    if (existing) {
      if (ttn && !existing.ttn) {
        await prisma.order.update({ where: { id: existing.id }, data: { ttn } });
        ttnBackfilled += 1;
      }
      continue; // вже імпортовано раніше — не дублюємо й не чіпаємо ручні правки власника
    }

    // Той самий принцип, що й у Prom-імпорті: не тягнемо як "нове" те, що старше за момент
    // підключення інтеграції (інакше перший синк одразу заводить місяці історії як "нові").
    if (o.created && new Date(o.created) < integration.connectedAt) continue;

    // Rozetka НЕ має власного "client_id" у відповіді списку замовлень (на відміну від Prom) —
    // телефон отримувача природний ключ для об'єднання кількох замовлень одного покупця в
    // один чат (той самий підхід, що вже для замовлень без чату — orders.js).
    const rawPhone = o.recipient_phone || o.user_phone || null;
    const rawChatExternalId = rawPhone || String(o.id);
    const chatExternalId =
      integration.accountKey === "default" ? rawChatExternalId : `${integration.accountKey}:${rawChatExternalId}`;
    const chatName = o.recipient_title?.full_name || o.user_title || `Rozetka #${o.id}`;

    const items = o.items_photos || [];
    if (items.length === 0) continue;

    // items_photos[].id — це rz_item_id (перевірено живим збігом), матчимо на той самий спосіб,
    // що вже є для Prom/Kasta: якщо товар зв'язаний ("Зв'язати з Rozetka") — беремо його з
    // реальною собівартістю. Артикулу Rozetka в даних ЗАМОВЛЕННЯ не віддає (лише в каталозі
    // goods/all) — матчинг по article сюди поки не додаємо, щоб не робити зайвий запит у
    // каталог на кожне замовлення; externalId-match вище й так точніший за артикул.
    const matches = items.map((it) => (it.id ? productByRozetkaId.get(String(it.id)) : null));
    let mainIdx = matches.findIndex(Boolean);
    let mainProduct = mainIdx >= 0 ? matches[mainIdx] : null;

    // Жодна позиція не зматчилась — НЕ заводимо новий товар (до 2026-09-18 заводили, живий
    // інцидент на FOTONX — див. коментар при імпорті в prom.js). Замовлення все одно
    // потрапляє в CRM на спільній заглушці "Невизначений товар".
    if (!mainProduct) {
      mainProduct = await getOrCreatePlaceholderProduct(businessId);
      mainIdx = 0;
    }
    // Кількість по кожній позиції — з purchases[] (див. expand вище). Якщо їх нема (Rozetka не віддала)
    // і позиція одна — це total_quantity; для кількох позицій без purchases кількість невідома → 1.
    const qtyByItem = new Map((o.purchases || []).map((p) => [String(p.item_id ?? p.item?.id), Number(p.quantity) || 1]));
    const qtyOf = (it) => qtyByItem.get(String(it.id)) ?? (items.length === 1 ? Number(o.total_quantity) || 1 : 1);
    // productId додаткових позицій — щоб зі складу списувались ВСІ товари замовлення, а не лише перший.
    const extraItems = items
      .map((it, idx) => ({ it, idx }))
      .filter(({ idx }) => idx !== mainIdx)
      .map(({ it, idx }) => ({ productId: matches[idx]?.id ?? null, name: it.item_name, qty: qtyOf(it) }));

    const chat = await prisma.chat.upsert({
      where: { businessId_source_externalId: { businessId, source: "rozetka", externalId: chatExternalId } },
      update: {
        lastMessage: `Замовлення #${o.id}`,
        lastMessageAt: new Date(),
        archived: false,
        ...(rawPhone ? { phone: rawPhone } : {}),
      },
      create: {
        businessId,
        source: "rozetka",
        externalId: chatExternalId,
        name: chatName,
        phone: rawPhone,
        tag: "Оформлено",
        lastMessage: `Замовлення #${o.id}`,
        lastMessageAt: new Date(),
        integrationId: integration.id,
      },
    });

    const createdOrder = await prisma.order.create({
      data: {
        businessId,
        productId: mainProduct.id,
        qty: qtyOf(items[mainIdx]),
        extraItems: extraItems.length ? extraItems : null,
        chatId: chat.id,
        amount: Math.round(Number(o.amount) || 0),
        status: "new",
        externalSource: "rozetka",
        externalOrderId,
        ttn,
      },
    });
    // Склад: списуємо при створенні, не чекаючи "видано" (lib/productStockDeduction.js).
    await reserveStockForOrder(createdOrder).catch((err) => console.error("[rozetka] reserveStock:", err.message));
    imported += 1;
  }

  return { imported, ...(ttnBackfilled ? { ttnBackfilled } : {}) };
}

async function syncRozetkaOrders(businessId) {
  const integrations = await prisma.integration.findMany({
    where: { type: "rozetka", connected: true, ...(businessId ? { businessId } : {}) },
  });
  if (integrations.length === 0) return { skipped: true, reason: "Rozetka не підключено" };

  let imported = 0;
  let ttnBackfilled = 0;
  const errors = [];
  for (const integration of integrations) {
    try {
      const result = await importOrdersFromRozetka(integration);
      imported += result.imported;
      ttnBackfilled += result.ttnBackfilled || 0;
      if (result.error) errors.push(result.error);
    } catch (err) {
      const message = classifyRozetkaError(err);
      console.error(`[rozetka sync] business ${integration.businessId}:`, message);
      errors.push(message);
    }
  }
  return { imported, ...(ttnBackfilled ? { ttnBackfilled } : {}), ...(errors.length ? { errors: [...new Set(errors)] } : {}) };
}

// PUT /items/mass-update (Rozetka Marketplace API, "4.0 Масова зміна ціни і наявності товарів") —
// оновлення залишку по rz_item_id (Product.externalIds.rozetka, ставиться імпортом каталогу /
// «Зв'язати з Rozetka»). Шлемо ТІЛЬКИ stock_quantity, ціну не чіпаємо. Відповідь при помилках
// валідації — success:false + errors по кожному item_rz_id окремо.
// products: [{ rozetkaId, stock }]. Повертає { updated: [rozetkaId], failed: { rozetkaId: reason } }.
const ROZETKA_PUSH_CHUNK_SIZE = 200;
async function pushStockToRozetka(integration, products) {
  const token = integration.credentials?.token;
  if (!token) throw new Error("Rozetka не підключено");

  const updated = [];
  const failed = {};
  for (let i = 0; i < products.length; i += ROZETKA_PUSH_CHUNK_SIZE) {
    const chunk = products.slice(i, i + ROZETKA_PUSH_CHUNK_SIZE);
    const { data } = await axios.put(
      `${ROZETKA_API_URL}/items/mass-update`,
      { items: chunk.map((p) => ({ item_rz_id: Number(p.rozetkaId), stock_quantity: Math.max(0, p.stock || 0) })) },
      { headers: { ...authHeaders(token), "Content-Type": "application/json" }, timeout: 20000 }
    );
    if (data?.success) {
      updated.push(...chunk.map((p) => String(p.rozetkaId)));
      continue;
    }
    const errs = data?.errors && typeof data.errors === "object" ? data.errors : {};
    const failedIds = new Set(Object.keys(errs).filter((k) => /^\d+$/.test(k)));
    if (failedIds.size === 0) {
      // Помилка без розбивки по товарах (напр. невірний токен) — вважаємо, що весь чанк не пройшов.
      const reason = errs.message || "Rozetka не прийняла оновлення";
      for (const p of chunk) failed[String(p.rozetkaId)] = reason;
      continue;
    }
    for (const p of chunk) {
      const id = String(p.rozetkaId);
      if (failedIds.has(id)) failed[id] = JSON.stringify(errs[id]?.reason || errs[id]).slice(0, 200);
      else updated.push(id);
    }
  }
  return { updated, failed };
}

module.exports = { importOrdersFromRozetka, syncRozetkaOrders, classifyRozetkaError, pushStockToRozetka };
