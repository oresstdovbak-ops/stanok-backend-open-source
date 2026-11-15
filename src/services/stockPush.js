const prisma = require("../lib/prisma");
const { pushStockToProm, pushStockToPromByIds, classifyPromError } = require("./prom");
const { describePromItemError } = require("../lib/promBatchEdit");
const { pushStockToKasta, classifyKastaError } = require("./kasta");
const { pushStockToRozetka, classifyRozetkaError } = require("./rozetka");
const { pushStockToEpicentr, classifyEpicentrError } = require("./epicentr");
const { linkProductsByArticle } = require("./catalogSync");

// Пуш складу CRM → платформи. Спільний для кнопки «Синхронізувати склад» (routes/products.js
// POST /sync-stock) і для автопуша (крон у index.js) — щоб обидва шляхи поводились однаково.
//
// Підтримувані платформи:
//   prom    — товари, ЗВ'ЯЗАНІ з лістингом (externalIds.prom) — POST /products/edit по id Prom;
//             решта (offer id = наш Product.id, ще не зв'язані) — edit_by_external_id.
//   kasta   — лише зв'язані (externalIds.kasta): Kasta оновлює залишок тільки по своєму unique_sku_id.
//   rozetka — лише зв'язані (externalIds.rozetka = rz_item_id): PUT /items/mass-update.
//   epicentr — POST /v1/offers за АРТИКУЛОМ товару (Product.article = «Артикул» у кабінеті), без
//             окремого зв'язку. Кількості в Епіцентру нема — шлемо лише наявність: залишок > 0 →
//             "в наявності", 0 → "під замовлення"/"немає" (Business.stockZeroPresence, як у Prom).
//
// ПРИНЦИП (2026-09-27, пряма вимога власника): CRM НІКОЛИ сама не створює нові товари на жодній
// платформі — лише оновлює залишок уже зв'язаних. Раніше для Prom був виняток (import_url-фід,
// services/prom.js syncProductsToProm) — Prom сам читав фід і заводив нові лістинги для будь-якого
// невідомого йому offer id. На практиці фід віддавав УСІ товари бізнесу (routes/products.js GET
// /prom-feed), включно з уже зв'язаними за артикулом: Prom не впізнавав наш offer id як той самий
// товар, що вже є в його кабінеті під власним нативним id, і заводив ДРУГИЙ, дублікат-лістинг —
// живий інцидент у клієнта. Виняток прибрано повністю.
const STOCK_SYNC_SUPPORTED_TYPES = ["prom", "kasta", "rozetka", "epicentr"];

// Автопуш: товар, який Prom відхилив (напр. оптовий без «Мінімального замовлення»), не шлемо
// знову щохвилини з тим самим залишком — лише коли залишок зміниться або мине REJECT_RETRY_MS.
const REJECT_RETRY_MS = 6 * 60 * 60 * 1000;
const promAutoRejected = new Map(); // "integrationId:productId" -> { stock, at }

const NOT_CONNECTED = { prom: "Prom не підключено", kasta: "Kasta не підключено", rozetka: "Rozetka не підключено", epicentr: "Епіцентр не підключено" };

// onlyChanged — лише товари, чий склад змінився з часу останнього успішного пуша
// (Product.stockPushedValue) — так працює автопуш, щоб не слати весь каталог щоразу.
// resolveLinks — перед пушем знайти для товарів оголошення на платформах за АРТИКУЛОМ (Kasta — через
// Prom) і зберегти зв'язок (catalogSync.linkProductsByArticle): власнику не треба вручну зв'язувати
// кожен товар — достатньо, щоб артикули збігались.
// productIds — звузити пуш до конкретних товарів (кнопка "пушнути один товар" у вкладці
// «Товари», routes/products.js POST /:id/push-stock) замість усього каталогу разом: та сама
// логіка (лінки, prom/kasta/rozetka), просто на меншому наборі товарів — менший ризик
// ненавмисно зачепити щось інше, ніж великий пуш усього складу.
async function pushStock(businessId, requestedPlatforms, { onlyChanged = false, resolveLinks = false, productIds = null } = {}) {
  const platforms = (requestedPlatforms || []).filter((p) => STOCK_SYNC_SUPPORTED_TYPES.includes(p));

  let linked = {};
  let linkErrors = {};
  if (resolveLinks) {
    try {
      ({ linked, errors: linkErrors } = await linkProductsByArticle(businessId, platforms));
    } catch (err) {
      linkErrors = { all: err.message };
    }
  }

  // sourceListingId:null — не дроп-товар з Ринку (його наявність — чужа); isPlaceholder:false —
  // "Невизначений товар" не йде в жоден пуш/фід (lib/placeholderProduct.js).
  let products = await prisma.product.findMany({
    where: { businessId, sourceListingId: null, isPlaceholder: false, ...(productIds ? { id: { in: productIds } } : {}) },
    select: { id: true, name: true, stock: true, article: true, externalIds: true, stockPushedValue: true },
  });
  if (onlyChanged) products = products.filter((p) => p.stockPushedValue == null || p.stockPushedValue !== p.stock);

  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { stockZeroPresence: true } });
  const zeroPresence = biz?.stockZeroPresence === "order" ? "order" : "not_available";

  const results = {};
  const succeeded = new Set(); // productId, які хоч на одну платформу пушнулись успішно

  for (const type of platforms) {
    const integrations = await prisma.integration.findMany({ where: { businessId, type, connected: true } });
    if (integrations.length === 0) {
      results[type] = { ok: false, error: NOT_CONNECTED[type] };
      continue;
    }

    if (type === "prom") {
      // Зв'язок = реальний id оголошення Prom (рядок/число). Старий баг клав туди `true` —
      // такі товари вважаємо незв'язаними, інакше пуш піде на неіснуючий id 1.
      const promLinked = (p) => typeof p.externalIds?.prom === "string" || typeof p.externalIds?.prom === "number";
      const linked = products.filter(promLinked);
      // Автопуш: незв'язані товари, які ще ЖОДНОГО РАЗУ не пушились успішно (stockPushedValue
      // null), пропускаємо — це товари, яких на Prom нема під нашим offer id; інакше кожен цикл
      // крону даремно слав би їх усі знову. Перший пуш таких — кнопкою вручну.
      const unlinked = products.filter((p) => !promLinked(p) && (!onlyChanged || p.stockPushedValue != null));
      const accounts = [];
      // Мультиакаунт: той самий каталог іде у КОЖЕН підключений Prom-магазин окремо.
      for (const integration of integrations) {
        const label = integration.label || integration.accountKey || "Prom";
        try {
          let updated = 0; // синхронізовано: змінено + уже збігалось
          let changed = 0; // з них Prom реально змінив число
          let failed = 0;
          const errors = {};
          // Які саме товари Prom не прийняв і чому — щоб власник бачив артикули, а не лише число.
          const failedProducts = [];
          const rejectKey = (p) => `${integration.id}:${p.id}`;
          const toSend = onlyChanged
            ? linked.filter((p) => {
                const rej = promAutoRejected.get(rejectKey(p));
                return !(rej && rej.stock === p.stock && Date.now() - rej.at < REJECT_RETRY_MS);
              })
            : linked;

          if (toSend.length) {
            const r = await pushStockToPromByIds(
              integration,
              toSend.map((p) => ({ promId: p.externalIds.prom, stock: p.stock })),
              { zeroPresence }
            );
            // Успіх = Prom змінив число (processedIds) АБО воно там уже таке саме (unchangedIds):
            // про товари без змін Prom у відповіді мовчить — див. lib/promBatchEdit.js.
            const ok = new Set([...r.processedIds, ...r.unchangedIds]);
            for (const p of toSend) {
              const promId = String(p.externalIds.prom);
              if (ok.has(promId)) {
                succeeded.add(p.id);
                promAutoRejected.delete(rejectKey(p));
              } else if (promId in r.errors) {
                failedProducts.push({ article: p.article || null, name: p.name, reason: describePromItemError(r.errors[promId]) });
                promAutoRejected.set(rejectKey(p), { stock: p.stock, at: Date.now() });
              }
            }
            updated += ok.size;
            changed += r.processedIds.length;
            failed += Object.keys(r.errors).length;
            Object.assign(errors, r.errors);
          }
          if (unlinked.length) {
            const r = await pushStockToProm(integration, unlinked, { zeroPresence });
            const ok = new Set([...r.processedIds, ...r.unchangedIds]);
            for (const p of unlinked) if (ok.has(p.id)) succeeded.add(p.id);
            updated += ok.size;
            changed += r.processedIds.length;
            // У режимі автопуша не рахуємо як збій товари, яких на Prom просто нема — вони не
            // зв'язані й не заведені через фід, це не помилка пуша.
            if (!onlyChanged) {
              failed += Object.keys(r.errors).length;
              Object.assign(errors, r.errors);
            }
          }
          // syncProductsToProm (import_url-фід) СВІДОМО більше НЕ викликаємо тут (до 2026-09-27
          // викликався як "best-effort, щоб нові товари теж завелись"). Живий інцидент: фід
          // (routes/products.js GET /prom-feed) віддає УСІ товари бізнесу, включно з уже
          // зв'язаними за артикулом (externalIds.prom), під offer id = наш Product.id — Prom не
          // впізнає цей offer id як той самий товар, що вже є в його кабінеті під власним
          // нативним id, і заводить ДРУГИЙ, дублікат-лістинг. Власник прямо попросив: CRM НІКОЛИ
          // не створює нові товари на жодній платформі сама — лише оновлює залишок уже зв'язаних.
          // Для геть нових товарів (яких на Prom ще нема під жодним виглядом) власник заводить їх
          // на Prom вручну/фідом самого Prom — CRM після цього зв'яже їх за артикулом і пушитиме
          // далі точково через pushStockToProm/pushStockToPromByIds вище.
          if (failed > 0) console.warn(`[stockPush] prom "${label}" business=${businessId}: ${failed} товар(ів) відхилено:`, JSON.stringify(errors).slice(0, 500));
          accounts.push({ label, ok: true, updated, changed, failed, errors, failedProducts });
        } catch (err) {
          const message = classifyPromError(err);
          console.error(`[stockPush] prom "${label}" business=${businessId} впав: ${message}`);
          accounts.push({ label, ok: false, error: message });
        }
      }
      results.prom = { accounts };
    }

    if (type === "kasta") {
      const linked = products.filter((p) => p.externalIds?.kasta).map((p) => ({ id: p.id, kastaId: p.externalIds.kasta, stock: p.stock }));
      const skipped = products.length - linked.length;
      if (linked.length === 0) {
        results.kasta = {
          ok: false,
          error: onlyChanged ? "Немає змінених товарів, зв'язаних з Kasta" : "Жоден товар не вдалось зв'язати з Kasta: у неї нема артикулів, тож зв'язок іде через Prom — підключи Prom і заповни артикули товарів (вкладка «Імпорт з платформ»)",
        };
        continue;
      }
      const accounts = [];
      for (const integration of integrations) {
        const label = integration.label || integration.accountKey || "Kasta";
        try {
          const { updated, notFound } = await pushStockToKasta(integration, linked);
          const ok = new Set(updated.map(String));
          for (const p of linked) if (ok.has(String(p.kastaId))) succeeded.add(p.id);
          accounts.push({ label, ok: true, updated: updated.length, failed: notFound.length, skipped });
        } catch (err) {
          accounts.push({ label, ok: false, error: classifyKastaError(err) });
        }
      }
      results.kasta = { accounts };
    }

    if (type === "rozetka") {
      const linked = products.filter((p) => p.externalIds?.rozetka).map((p) => ({ id: p.id, rozetkaId: p.externalIds.rozetka, stock: p.stock }));
      const skipped = products.length - linked.length;
      if (linked.length === 0) {
        results.rozetka = {
          ok: false,
          error: onlyChanged ? "Немає змінених товарів, зв'язаних з Rozetka" : "Жоден товар не вдалось зв'язати з Rozetka: заповни артикули товарів так, як вони вказані на Rozetka (вкладка «Імпорт з платформ»)",
        };
        continue;
      }
      const accounts = [];
      for (const integration of integrations) {
        const label = integration.label || integration.accountKey || "Rozetka";
        try {
          const { updated, failed } = await pushStockToRozetka(integration, linked);
          const ok = new Set(updated.map(String));
          for (const p of linked) if (ok.has(String(p.rozetkaId))) succeeded.add(p.id);
          accounts.push({ label, ok: true, updated: updated.length, failed: Object.keys(failed).length, errors: failed, skipped });
        } catch (err) {
          accounts.push({ label, ok: false, error: classifyRozetkaError(err) });
        }
      }
      results.rozetka = { accounts };
    }

    if (type === "epicentr") {
      // Товар на Епіцентрі шукається за артикулом — без артикула в CRM пушити нема чим.
      const linked = products
        .map((p) => ({ id: p.id, sku: String(p.article || "").trim(), stock: p.stock }))
        .filter((p) => p.sku);
      const skipped = products.length - linked.length;
      if (linked.length === 0) {
        results.epicentr = {
          ok: false,
          error: onlyChanged ? "Немає змінених товарів з артикулом для Епіцентру" : "У товарів не заповнений артикул: Епіцентр оновлює наявність за артикулом — він має збігатися з полем «Артикул» у кабінеті Епіцентру",
        };
        continue;
      }
      const accounts = [];
      for (const integration of integrations) {
        const label = integration.label || integration.accountKey || "Епіцентр";
        try {
          const { updated, failed } = await pushStockToEpicentr(integration, linked, { zeroPresence });
          for (const id of updated) succeeded.add(id);
          const failedCount = Object.keys(failed).length;
          if (failedCount > 0) console.warn(`[stockPush] epicentr "${label}" business=${businessId}: ${failedCount} товар(ів) відхилено:`, JSON.stringify(failed).slice(0, 500));
          accounts.push({ label, ok: true, updated: updated.length, failed: failedCount, errors: failed, skipped });
        } catch (err) {
          const message = classifyEpicentrError(err);
          console.error(`[stockPush] epicentr "${label}" business=${businessId} впав: ${message}`);
          accounts.push({ label, ok: false, error: message });
        }
      }
      results.epicentr = { accounts };
    }
  }

  // Запам'ятовуємо, що саме пушнули — автопуш надалі шле лише зміни.
  const stockById = new Map(products.map((p) => [p.id, p.stock]));
  for (const id of succeeded) {
    await prisma.product.update({ where: { id }, data: { stockPushedValue: stockById.get(id) } });
  }

  return { results, pushedProducts: succeeded.size, linked, linkErrors };
}

// Автопуш для одного бізнесу (викликається кроном) — лише якщо власник його ввімкнув. Зв'язки за
// артикулом оновлюємо раз на годину (це читання каталогів платформ), не щоразу.
const LINK_REFRESH_MS = 60 * 60 * 1000;
const lastLinkRefresh = new Map();
async function runAutoPush(business) {
  if (!business.stockAutoPush) return null;
  const platforms = Array.isArray(business.stockAutoPushPlatforms) ? business.stockAutoPushPlatforms : [];
  if (platforms.length === 0) return null;
  const due = Date.now() - (lastLinkRefresh.get(business.id) || 0) > LINK_REFRESH_MS;
  if (due) lastLinkRefresh.set(business.id, Date.now());
  return pushStock(business.id, platforms, { onlyChanged: true, resolveLinks: due });
}

module.exports = { pushStock, runAutoPush, STOCK_SYNC_SUPPORTED_TYPES };
