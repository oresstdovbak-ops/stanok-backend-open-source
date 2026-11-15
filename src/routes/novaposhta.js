// Нова Пошта: синхронізація, посилки з кабінету, довідники адрес, створення ТТН і друк маркування.
// Шляхи в маршрутах повні (/api/...), тому роутер підключається в index.js без префікса.
const express = require("express");
const {
  syncNovaPoshtaStatuses,
  listShipments,
  dismissShipment,
  restoreShipment,
  searchCities,
  searchWarehouses,
  searchStreets,
  getShipmentInfo,
  cancelOrderShipment,
} = require("../services/novaposhta");
const { restoreStockOnDelete } = require("../lib/productStockDeduction");
const prismaClient = require("../lib/prisma");
const { requireAuth, requireOwner, requirePermission } = require("../lib/auth");
const { RequestError } = require("../lib/requestGuards");
const { labelUrlForOne, fetchLabelPdf, sendPdf } = require("../lib/npLabels");
const { createTtnForOrder } = require("../services/ttn");

const router = express.Router();

// Ручний запуск синхронізації статусів Нової Пошти (корисно на етапі розробки)
router.post("/api/novaposhta/sync", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const result = await syncNovaPoshtaStatuses(req.businessId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /api/novaposhta/shipments?days=7&archived=true — усі накладні прямо з кабінету Нової
// Пошти (не тільки ті, що є Order у нашій БД) — щоб бачити повну картину, включно з тим, що
// могли оформити напряму в кабінеті НП, минаючи CRM. archived=true повертає замість активних —
// ті, що прибрали кнопкою "✕" (архів, переважно вже отримані посилки).
router.get("/api/novaposhta/shipments", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const archived = req.query.archived === "true";
    const days = Number(req.query.days) || (archived ? 30 : 7);
    const result = await listShipments(req.businessId, { days, archived });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/novaposhta/shipments/:ttn — прибрати накладну зі списку. Якщо цю ЕН створили
// напряму через CRM (є Order з npDocRef) — реально скасовуємо її й на самій Новій Пошті та
// видаляємо замовлення (така ЕН і так більше не існує на НП, повертати нічого); інакше
// (оформлено десь-інде в кабінеті НП) — переносимо в архів (dismissShipment), звідки її можна
// повернути назад через POST .../restore.
router.delete("/api/novaposhta/shipments/:ttn", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const order = await prismaClient.order.findFirst({
      where: { businessId: req.businessId, ttn: req.params.ttn, npDocRef: { not: null } },
    });
    if (order) {
      await cancelOrderShipment(req.businessId, order); // best-effort — не блокує видалення
      await restoreStockOnDelete(order);
      await prismaClient.order.delete({ where: { id: order.id } });
    } else {
      await dismissShipment(req.businessId, req.params.ttn);
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// POST /api/novaposhta/shipments/:ttn/restore — повернути з архіву посилку кабінету НП
// (ту, що прибрали кнопкою "✕" і в нас нема відповідного Order — див. DELETE вище).
router.post("/api/novaposhta/shipments/:ttn/restore", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    await restoreShipment(req.businessId, req.params.ttn);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// GET /api/novaposhta/cities?q=... — пошук міста для форми "Створити ТТН"
router.get("/api/novaposhta/cities", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const integration = await prismaClient.integration.findFirst({
      where: { businessId: req.businessId, type: "novaposhta", connected: true },
    });
    if (!integration?.credentials?.apiKey) return res.status(400).json({ error: "Нова Пошта не підключена" });
    const cities = await searchCities(integration.credentials.apiKey, req.query.q);
    res.json(cities);
  } catch (err) {
    next(err);
  }
});

// GET /api/novaposhta/warehouses?cityRef=...&q=... — пошук відділень у місті
router.get("/api/novaposhta/warehouses", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const integration = await prismaClient.integration.findFirst({
      where: { businessId: req.businessId, type: "novaposhta", connected: true },
    });
    if (!integration?.credentials?.apiKey) return res.status(400).json({ error: "Нова Пошта не підключена" });
    const warehouses = await searchWarehouses(integration.credentials.apiKey, req.query.cityRef, req.query.q, req.query.cityName);
    res.json(warehouses);
  } catch (err) {
    next(err);
  }
});

// GET /api/novaposhta/streets?cityRef=...&q=... — пошук вулиць для адресної доставки
router.get("/api/novaposhta/streets", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const integration = await prismaClient.integration.findFirst({
      where: { businessId: req.businessId, type: "novaposhta", connected: true },
    });
    if (!integration?.credentials?.apiKey) return res.status(400).json({ error: "Нова Пошта не підключена" });
    const streets = await searchStreets(integration.credentials.apiKey, req.query.cityRef, req.query.q);
    res.json(streets);
  } catch (err) {
    next(err);
  }
});

// GET /api/novaposhta/ttn-info?ttn=... — дані реальної накладної за номером (сума, місто,
// отримувач) — щоб автозаповнити форму "Нове замовлення", коли власник просто вписує вже
// існуючий ТТН замість створення нового. null, якщо накладну не знайдено.
router.get("/api/novaposhta/ttn-info", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const integration = await prismaClient.integration.findFirst({
      where: { businessId: req.businessId, type: "novaposhta", connected: true },
    });
    if (!integration?.credentials?.apiKey) return res.status(400).json({ error: "Нова Пошта не підключена" });
    const info = await getShipmentInfo(integration.credentials.apiKey, req.query.ttn);
    res.json(info);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/novaposhta/sender-address — одноразове налаштування відділення відправки
// { cityRef, cityName, warehouseRef, warehouseDescription }
router.patch("/api/novaposhta/sender-address", requireAuth, requireOwner, async (req, res, next) => {
  try {
    const { cityRef, cityName, warehouseRef, warehouseDescription } = req.body;
    if (!cityRef || !warehouseRef) return res.status(400).json({ error: "Потрібні cityRef і warehouseRef" });
    const integration = await prismaClient.integration.findFirst({
      where: { businessId: req.businessId, type: "novaposhta", connected: true },
    });
    if (!integration) return res.status(400).json({ error: "Нова Пошта не підключена" });
    await prismaClient.integration.update({
      where: { id: integration.id },
      data: {
        credentials: {
          ...integration.credentials,
          senderCityRef: cityRef,
          senderCityName: cityName,
          senderWarehouseRef: warehouseRef,
          senderWarehouseDescription: warehouseDescription,
        },
      },
    });
    res.json({ senderCityName: cityName, senderWarehouseDescription: warehouseDescription });
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/:id/create-ttn — створити ЕН напряму через API Нової Пошти (не на відділенні)
// Відділення/поштомат: { firstName, lastName, phone, cityRef, warehouseRef, weight, cost, description, codAmount }
// Адресна доставка:    { ..., streetRef, buildingNumber, flat } замість warehouseRef
// Уся логіка (перевірки, замок від подвійного створення, запис у замовлення, списання складу й
// матеріалів, збереження отримувача) — у lib/ttnCreation.js, спільна з create_ttn у Jarvis.
router.post("/api/orders/:id/create-ttn", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    const {
      firstName, lastName, phone, cityRef, cityName, warehouseRef, warehouseDescription, streetRef, buildingNumber, flat,
      weight, cost, description, codAmount, supplyPick, hasPrepay,
    } = req.body;
    res.json(
      await createTtnForOrder({
        businessId: req.businessId,
        orderId: req.params.id,
        recipient: { firstName, lastName, phone, cityRef, cityName, warehouseRef, warehouseDescription, streetRef, buildingNumber, flat },
        shipment: { weight, cost, description, codAmount },
        supplyPick,
        hasPrepay,
      })
    );
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/:id/print-label — посилання на друк маркування ЕН (офіційний формат
// Нової Пошти: my.novaposhta.ua/orders/printDocument/...). Апі-ключ навмисно ніколи не
// віддається на фронт окремо (див. integrations.js) — тут він лише вшитий у готове
// посилання для цієї конкретної накладної, яке власник сам відкриє одноразово.
async function oneLabelUrl(req) {
  const order = await prismaClient.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!order) throw new RequestError(404, "Замовлення не знайдено");
  if (!order.npDocRef) {
    throw new RequestError(400, "У замовлення нема реальної ЕН (створеної через API) — друк доступний лише для таких");
  }
  const integration = await prismaClient.integration.findFirst({
    where: { businessId: req.businessId, type: "novaposhta", connected: true },
  });
  const apiKey = integration?.credentials?.apiKey;
  if (!apiKey) throw new RequestError(400, "Нова Пошта не підключена");
  return labelUrlForOne(order.npDocRef, apiKey);
}

// PDF однієї накладної — файл віддає бекенд, посилання з ключем у браузер не йде (lib/npLabels.js).
router.get("/api/orders/:id/print-label.pdf", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    sendPdf(res, await fetchLabelPdf(await oneLabelUrl(req)), "nova-poshta-label.pdf");
  } catch (err) {
    next(err);
  }
});

// Посилання з ключем — лише власнику (його власний ключ); менеджеру ключ власника не показуємо.
router.get("/api/orders/:id/print-label", requireAuth, requirePermission("novaposhta"), async (req, res, next) => {
  try {
    if (req.memberId) return res.status(403).json({ error: "Онови сторінку CRM — друк накладних тепер відкривається файлом" });
    res.json({ url: await oneLabelUrl(req) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
