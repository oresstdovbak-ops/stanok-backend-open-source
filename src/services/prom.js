const axios = require("axios");
const prisma = require("../lib/prisma");
const { getOrCreatePlaceholderProduct } = require("../lib/placeholderProduct");
const { reserveStockForOrder } = require("../lib/productStockDeduction");
const { autoMergeByPhone } = require("../lib/chatMerge");
const { editInBatches } = require("../lib/promBatchEdit");

const PROM_API_URL = "https://my.prom.ua/api/v1";

function authHeaders(apiKey) {
  return { Authorization: `Bearer ${apiKey}` };
}

function xmlEscape(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
}

// Розпізнає причину невдалого виклику Prom API в людське повідомлення — головний практичний
// випадок: тариф магазину не включає доступ до API взагалі. Тоді Prom повертає НЕ JSON, а
// звичайну HTML-сторінку "403 Forbidden" з текстом "Api is not available for free premium
// service" — жоден інший наш код це не очікує (парситься як `data?.error`, який тут просто
// відсутній), тож без цієї перевірки в логах і в UI осідав сирий шматок HTML замість
// зрозумілої причини. Той самий виклик ламає й services/promChat.js (чат) — розпізнавання
// спільне для обох.
function classifyPromError(err) {
  const status = err.response?.status;
  const data = err.response?.data;
  if (status === 403 && typeof data === "string" && /api is not available/i.test(data)) {
    return "Тариф Prom не включає доступ до API — онови тариф на my.prom.ua (Prom вимагає платний тариф для роботи через API), інакше синхронізація не запрацює.";
  }
  if (data && typeof data === "object" && data.error) {
    // Живий запит підтвердив: на 401 (невалідний/протермінований apiKey) Prom віддає error
    // НЕ рядком, а вкладеним об'єктом — {"error": {"status": 401, "message": "Unauthorized"}}.
    // Наївний String(data.error) раніше давав буквально "[object Object]" замість
    // "Unauthorized" — саме цю гілку код тут ніколи не бив живим запитом (лише 403-тариф
    // випадок вище), тож дірка лишалась непоміченою.
    if (typeof data.error === "string") return data.error;
    if (typeof data.error === "object" && data.error.message) return String(data.error.message);
    return `Prom API повернув неочікувану відповідь (HTTP ${status ?? "?"})`;
  }
  if (typeof data === "string" && data.trim()) return `Prom API повернув неочікувану відповідь (HTTP ${status ?? "?"})`;
  // Тіло без поля `error` (напр. валідаційна помилка {"errors": {...}} на 400) раніше губилось —
  // лишалось голе "Request failed with status code 400", з якого не зрозуміти причину. Додаємо
  // обрізаний JSON тіла, щоб і власник у UI, і ми в логах бачили, що саме відхилив Prom.
  if (data && typeof data === "object") return `${err.message}: ${JSON.stringify(data).slice(0, 300)}`;
  return err.message;
}

// Prom не має ендпоінта "створити один товар" через REST — нові товари заводяться масовим
// імпортом фіда (YML — стандартний формат Yandex/Prom-каталогу), а /products/edit_by_external_id
// лише РЕДАГУЄ вже існуючі. Тому синхронізація завжди йде через фід: Prom сам періодично ходить
// за посиланням нижче й і створює нові товари, і оновлює вже існуючі, ключуючись на атрибут
// offer id — навмисно рівно наш Product.id, щоб не тримати окрему таблицю відповідностей.
function buildYmlFeed(business, products) {
  const now = new Date().toISOString().slice(0, 16).replace("T", " ");
  const offers = products
    .map(
      (p) => `    <offer id="${xmlEscape(p.id)}" available="${p.stock > 0 ? "true" : "false"}">
      <price>${p.price}</price>
      <currencyId>UAH</currencyId>
      <categoryId>1</categoryId>
      <name>${xmlEscape(p.name)}</name>
      <quantity_in_stock>${Math.max(0, p.stock || 0)}</quantity_in_stock>
    </offer>`
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<yml_catalog date="${now}">
  <shop>
    <name>${xmlEscape(business?.name || "CRM")}</name>
    <company>${xmlEscape(business?.name || "CRM")}</company>
    <currencies><currency id="UAH" rate="1"/></currencies>
    <categories><category id="1">Товари</category></categories>
    <offers>
${offers}
    </offers>
  </shop>
</yml_catalog>`;
}

// syncProductsToProm (POST /products/import_url на YML-фід нижче) ВИДАЛЕНО 2026-09-27: саме
// цей виклик змушував Prom самостійно ЗАВОДИТИ нові товари з фіда — а фід (routes/products.js
// GET /prom-feed) віддає УСІ товари бізнесу, включно з уже зв'язаними за артикулом на Prom під
// СВОЇМ нативним id. Prom не впізнавав offer id з нашого фіда (=Product.id) як той самий товар і
// заводив ДРУГИЙ, дублікат-лістинг — живий інцидент у клієнта. Власник прямо заборонив CRM
// створювати нові товари на будь-якій платформі; buildYmlFeed/маршрут /prom-feed лишились (не
// шкодять самі по собі — Prom нічого не читає, доки ми не скажемо import_url), але більше нема
// коду, який каже Prom їх прочитати.

// Ліміт розміру одного масиву в тілі /products/edit_by_external_id ніде публічно не
// задокументовано (Swagger my.prom.ua/api/v1 мовчить про це) — обережний чанк по 100 (той
// самий розмір сторінки, що вже й так використовує products/list в іншому місці цього
// файлу), щоб не впертись у невідомий ліміт одним величезним запитом на весь каталог разом.
const STOCK_PUSH_CHUNK_SIZE = 100;

// Що ставити в "наявність" товару на Prom за залишком CRM. Залишок > 0 — "в наявності". Нуль —
// на вибір власника (Business.stockZeroPresence): "not_available" (немає в наявності, за
// замовчуванням) або "order" (під замовлення — товар лишається доступним для покупки). Обидва
// значення — з enum `presence` у публічному API Prom (available | not_available | order).
// presence_sure БІЛЬШЕ НЕ ШЛЕМО (2026-09-27): попри те, що живий Swagger колись показував це
// поле в схемі, реальний запит на POST /products/edit почав повертати
// {"presence_sure":["Unknown field."]} — і Prom при цьому відхиляє ВЕСЬ товар з payload, а не
// просто ігнорує зайве поле, тож пуш залишку валився повністю через один необов'язковий прапорець
// "ми точно знаємо це значення". presence саме по собі й так несе реальну наявність — presence_sure
// був лише підказкою, без якої Prom і так все коректно приймає.
function presenceFields(stock, zeroPresence) {
  if (stock > 0) return { presence: "available" };
  if (zeroPresence === "order") return { presence: "order" };
  return { presence: "not_available" };
}

// Живий Swagger-запит (my.prom.ua/api/v1/products/edit_by_external_id) підтвердив реальну
// схему: масив {id, quantity_in_stock, presence, ...}, id тут — саме external_id (у нас це
// offer id = Product.id, той самий, що заводить YML-фід у buildYmlFeed вище), а відповідь —
// {processed_ids: [...], errors: {id: "причина"}} ОКРЕМО НА КОЖЕН ТОВАР.
//
// ОБМЕЖЕННЯ (навмисне, не забутий кейс): edit_by_external_id лише РЕДАГУЄ вже існуючі на
// Prom товари — REST API не має ендпоінта "створити один товар". Геть нові товари, яких на
// Prom ще нема, цей виклик не заведе — Prom просто поверне їх id в errors. Це навмисно: CRM
// більше НЕ заводить нові товари на жодній платформі сама (див. коментар над
// STOCK_SYNC_SUPPORTED_TYPES у stockPush.js) — власник додає їх на Prom сам, а CRM після цього
// зв'яже за артикулом і продовжить пушити залишок точково.
async function pushStockToProm(integration, products, { zeroPresence } = {}) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) throw new Error("Prom не підключено");

  const payload = products.map((p) => ({
    id: p.id,
    quantity_in_stock: Math.max(0, p.stock || 0),
    ...presenceFields(p.stock, zeroPresence),
  }));
  // Відповідь: { processedIds (змінено), unchangedIds (на Prom уже те саме число), errors }.
  return editInBatches(payload, (items) => postPromEdit("edit_by_external_id", items, apiKey), { chunkSize: STOCK_PUSH_CHUNK_SIZE });
}

async function postPromEdit(endpoint, items, apiKey) {
  const { data } = await axios.post(`${PROM_API_URL}/products/${endpoint}`, items, {
    headers: authHeaders(apiKey),
    timeout: 20000,
  });
  return data;
}

// Те саме, що pushStockToProm, але для товарів, ЗВ'ЯЗАНИХ з лістингом Prom (Product.externalIds.prom
// = id товару на Prom, ставиться імпортом каталогу): POST /products/edit по id самого Prom, а не
// по нашому external_id — бо товари, заведені на Prom напряму в кабінеті, не мають external_id
// (edit_by_external_id для них нічого не знаходить).
// products: [{ promId, stock }]. Повертає { processedIds, unchangedIds (id Prom), errors } —
// див. lib/promBatchEdit.js, чому «без змін» — теж успіх.
async function pushStockToPromByIds(integration, products, { zeroPresence } = {}) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) throw new Error("Prom не підключено");

  const payload = products.map((p) => ({
    id: Number(p.promId),
    quantity_in_stock: Math.max(0, p.stock || 0),
    ...presenceFields(p.stock, zeroPresence),
  }));
  return editInBatches(payload, (items) => postPromEdit("edit", items, apiKey), { chunkSize: STOCK_PUSH_CHUNK_SIZE });
}

// Тягне нові замовлення з Prom (products[].external_id від Prom — це напряму наш Product.id,
// бо саме так ми заповнюємо offer id у фіді вище) і заводить Order+Chat, як звичайне
// замовлення CRM — далі власник веде його по тій самій воронці (Нова Пошта тощо), що й
// замовлення з Instagram/Telegram/Viber чатів.
async function importOrdersFromProm(integration) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) return { imported: 0 };
  const businessId = integration.businessId;

  // Prom.ua API НЕ приймає ISO 8601 ("...T...Z") — живий запит підтвердив: з toISOString()
  // напряму API мовчки повертає HTTP 200 з тілом {"error":"Incorrect datetime format"} замість
  // помилкового статусу, тож axios ніколи не кидав виняток, і замовлення "успішно" імпортувались
  // у кількості 0 щоразу, весь час, відколи інтеграцію підключили — жодного разу не спрацювало.
  // Формат, який Prom реально приймає ("YYYY-MM-DD HH:MM:SS", пробіл замість "T", без "Z") —
  // той самий, що вже використовує buildYmlFeed вище для атрибута date фіда.
  const dateFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
  const { data } = await axios.get(`${PROM_API_URL}/orders/list`, {
    headers: authHeaders(apiKey),
    params: { date_from: dateFrom, limit: 100 },
    timeout: 20000,
  });

  // Той самий "тихий" збій API (200 + {error: ...} замість статусу помилки) може статись і
  // з інших причин (протермінований токен тощо) — якщо він повториться, лишати про це слід у
  // логах, а не мовчки трактувати як "замовлень немає".
  if (data?.error) {
    console.error(`[prom import] business ${businessId}: Prom API повернув помилку замість списку замовлень:`, data.error);
    return { imported: 0, error: String(data.error) };
  }

  const orders = data?.orders || [];
  let imported = 0;
  let ttnBackfilled = 0;

  for (const o of orders) {
    // "Безпечна оплата" (і будь-яке замовлення, де доставку оформлено через Нову Пошту
    // прямо в Prom) — Prom сам повертає номер створеної ЕН тут-таки, в тому самому
    // /orders/list, яке ми й так опитуємо. Раніше це поле ніде не читалось: замовлення й
    // чат заводились, а ТТН — ні, хоча вона вже фізично існувала. Пусте значення "" (ще не
    // створена) свідомо НЕ пишемо в Order.ttn — поле @unique, і кілька замовлень з "" одразу
    // зіткнулись би на unique-обмеженні; null натомість не конфліктує сам із собою в Postgres.
    const rawDeclarationNumber = String(o.delivery_provider_data?.declaration_number || "").trim() || null;
    // Клієнт міг оформити КІЛЬКА окремих замовлень, які продавець відправив ОДНІЄЮ посилкою —
    // тоді Prom віддає той самий declaration_number для кожного з них, а Order.ttn @unique
    // (глобально, номер ЕН — реальний фізичний номер, одна посилка не може належати двом
    // замовленням одразу). Перевіряємо, чи цей номер уже зайнятий ІНШИМ замовленням — якщо
    // так, лишаємо тут null замість падіння всього цього циклу синхронізації на unique-
    // конфлікті (перше замовлення з посилки й так уже несе цей ТТН).
    const declarationNumber =
      rawDeclarationNumber && !(await prisma.order.findFirst({ where: { ttn: rawDeclarationNumber } }))
        ? rawDeclarationNumber
        : null;
    // o.id — внутрішній номер Prom, унікальний лише В МЕЖАХ ОДНОГО магазину Prom (як і
    // client_id нижче) — для "default"-акаунту лишаємо голим (нуль змін для одномагазинних
    // бізнесів), для будь-якого ДОДАТКОВОГО акаунту префіксуємо accountKey, інакше замовлення
    // з однаковим номером у двох різних Prom-магазинах мовчки "злипались" б в один Order
    // через @@unique([businessId, externalSource, externalOrderId]) — друге просто пропускалось
    // би нижче як нібито вже імпортоване.
    const rawExternalOrderId = String(o.id);
    const externalOrderId = integration.accountKey === "default" ? rawExternalOrderId : `${integration.accountKey}:${rawExternalOrderId}`;
    const existing = await prisma.order.findFirst({
      where: { businessId, externalSource: "prom", externalOrderId },
    });
    if (existing) {
      // Замовлення вже в CRM, але ТТН на момент першого імпорту ще не було (продавець
      // оформив відправлення в Prom пізніше) — довантажуємо номер, коли він з'явився. Лише
      // коли в нас САМЕ null: якщо там уже щось є (напр. власник вписав/створив ТТН
      // вручну), не чіпаємо — той самий принцип, що й "не дублюємо" нижче.
      if (declarationNumber && !existing.ttn) {
        await prisma.order.update({ where: { id: existing.id }, data: { ttn: declarationNumber } });
        ttnBackfilled += 1;
      }
      continue; // вже імпортовано раніше — не дублюємо й не чіпаємо ручні правки власника
    }

    // Замовлення СТАРШЕ за момент підключення інтеграції — не тягнемо його в CRM як "нове".
    // dateFrom вище (30 днів) — це лише межа, скільки просити в Prom API за раз (щоб не тягти
    // роками історії), а НЕ означає "усе за 30 днів — нове". Живий баг, знайдений власником на
    // клієнті FOTONX: підключив Prom сьогодні, і CRM миттю завела 24 "нових" замовлення —
    // насправді то були реальні замовлення за попередній місяць, уже давно "Виконано" на
    // самому Prom, просто вперше побачені НАШОЮ системою. Власник фізично не міг обробити те,
    // що сталось до підключення, тож показувати це як "нове" (статус "new", потребує ТТН) —
    // оманливо. Перший синк після підключення просто повністю мовчить про минуле; усе, що
    // прийде з Prom ПІСЛЯ connectedAt, і далі імпортується як завжди.
    if (new Date(o.date_created) < integration.connectedAt) continue;

    const items = o.products || [];
    if (items.length === 0) continue;

    // Два способи зматчити позицію замовлення з нашим каталогом: (1) external_id — Prom
    // повертає його рівно тим самим, яким ми самі підписали offer id у своєму YML-фіді
    // (=Product.id), найточніший спосіб для товарів, заведених через наш фід; (2) sku —
    // артикул, який Prom повертає в даних замовлення НЕЗАЛЕЖНО від того, звідки товар узявся
    // на Prom (фід, ручне додавання в кабінеті) — звіряємо з Product.article.
    const matches = await Promise.all(
      items.map(async (it) => {
        if (it.external_id) {
          const byId = await prisma.product.findFirst({ where: { businessId, id: String(it.external_id) } });
          if (byId) return byId;
        }
        const sku = String(it.sku || "").trim();
        if (sku) return prisma.product.findFirst({ where: { businessId, article: sku } });
        return null;
      })
    );
    let mainIdx = matches.findIndex(Boolean);
    let mainProduct = mainIdx >= 0 ? matches[mainIdx] : null;

    // Жодна позиція не зматчилась на наш каталог (товар видалили в CRM, чи замовлення
    // оформлене напряму в кабінеті Prom без нашого фіда, чи артикул ще не заповнено) —
    // НЕ заводимо новий товар (до 2026-09-18 заводили — і ці товари потрапляли в YML-фід,
    // Prom сам вичитує його й СТВОРЮЄ як нові товари на реальному кабінеті клієнта, живий
    // інцидент на FOTONX). Замовлення все одно потрапляє в CRM — на спільній заглушці
    // "Невизначений товар" (lib/placeholderProduct.js), яка НІКОЛИ не йде в жоден пуш/фід.
    if (!mainProduct) {
      mainProduct = await getOrCreatePlaceholderProduct(businessId);
      mainIdx = 0;
    }

    // productId додаткових позицій (за external_id/sku, як і для основної) — щоб зі складу
    // списувались ВСІ товари замовлення, а не лише перший. Раніше тут було null, і решта позицій
    // ніколи не списувалась.
    const extraItems = items
      .map((it, idx) => ({ it, idx }))
      .filter(({ idx }) => idx !== mainIdx)
      .map(({ it, idx }) => ({ productId: matches[idx]?.id ?? null, name: it.name, qty: it.quantity || 1 }));

    // client_id — внутрішній ідентифікатор Prom, унікальний лише В МЕЖАХ ОДНОГО магазину
    // Prom, не глобально. Для "default"-акаунту лишаємо голим (нуль змін для одномагазинних
    // бізнесів), для будь-якого ДОДАТКОВОГО акаунту префіксуємо accountKey — інакше клієнт з
    // однаковим client_id у двох різних Prom-магазинах того самого бізнесу мовчки злипся б
    // в один Chat-рядок (той самий ризик, що scopedExternalId у webhooks/telegram.js).
    const rawChatExternalId = String(o.client_id || rawExternalOrderId);
    const chatExternalId = integration.accountKey === "default" ? rawChatExternalId : `${integration.accountKey}:${rawChatExternalId}`;
    const chatName = [o.client_first_name, o.client_last_name].filter(Boolean).join(" ") || `Prom #${rawExternalOrderId}`;
    const chat = await prisma.chat.upsert({
      where: { businessId_source_externalId: { businessId, source: "prom", externalId: chatExternalId } },
      update: {
        lastMessage: `Замовлення #${rawExternalOrderId}`,
        lastMessageAt: new Date(),
        archived: false,
        ...(o.phone ? { phone: o.phone } : {}),
      },
      create: {
        businessId,
        source: "prom",
        externalId: chatExternalId,
        name: chatName,
        phone: o.phone || null,
        tag: "Оформлено",
        lastMessage: `Замовлення #${rawExternalOrderId}`,
        lastMessageAt: new Date(),
        // Прив'язка до КОНКРЕТНОГО Prom-магазину (мультиакаунт) — те саме, що OLX/Instagram/
        // Telegram вище: без цього немає як знати, який з N акаунтів завів це замовлення.
        integrationId: integration.id,
      },
    });
    // Без цього виклику клієнт, який уже мав чат в іншому каналі (Instagram/Telegram) з тим
    // самим номером телефону, отримував ДРУГИЙ окремий чат-картку для замовлення з Prom —
    // так само, як телефон у telegram.js/website.js/orders.js мерджить дублікати за
    // номером (autoMergeByField у lib/chatMerge.js), а тут цього виклику просто не було.
    if (o.phone) await autoMergeByPhone(businessId, chat.id, o.phone);

    const createdOrder = await prisma.order.create({
      data: {
        businessId,
        productId: mainProduct.id,
        qty: items[mainIdx]?.quantity || 1,
        extraItems: extraItems.length ? extraItems : null,
        chatId: chat.id,
        amount: Math.round(Number(o.price) || 0),
        status: "new",
        externalSource: "prom",
        externalOrderId,
        ttn: declarationNumber,
      },
    });
    // Склад: списуємо при створенні, не чекаючи "видано" (lib/productStockDeduction.js).
    await reserveStockForOrder(createdOrder).catch((err) => console.error("[prom] reserveStock:", err.message));
    imported += 1;
  }

  return { imported, ...(ttnBackfilled ? { ttnBackfilled } : {}) };
}

// Опитує Prom за нові замовлення для всіх бізнесів з підключеним Prom — виклик з cron
// (index.js, той самий 15-хв інтервал, що й Нова Пошта) або вручну з businessId для
// одного конкретного бізнеса (кнопка в UI).
async function syncPromOrders(businessId) {
  const integrations = await prisma.integration.findMany({
    where: { type: "prom", connected: true, ...(businessId ? { businessId } : {}) },
  });
  if (integrations.length === 0) return { skipped: true, reason: "Prom не підключено" };

  let imported = 0;
  let ttnBackfilled = 0;
  const errors = [];
  for (const integration of integrations) {
    try {
      const result = await importOrdersFromProm(integration);
      imported += result.imported;
      ttnBackfilled += result.ttnBackfilled || 0;
      if (result.error) errors.push(result.error);
    } catch (err) {
      const message = classifyPromError(err);
      console.error(`[prom sync] business ${integration.businessId}:`, message);
      errors.push(message);
    }
  }
  return { imported, ...(ttnBackfilled ? { ttnBackfilled } : {}), ...(errors.length ? { errors: [...new Set(errors)] } : {}) };
}

module.exports = { buildYmlFeed, pushStockToProm, pushStockToPromByIds, syncPromOrders, classifyPromError };
