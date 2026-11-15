// Ручний запуск синхронізацій із платформами (кнопки в Інтеграціях).
// Шляхи в маршрутах повні (/api/...), тому роутер підключається в index.js без префікса.
const express = require("express");
const instagramWebhook = require("../webhooks/instagram");
const { syncConversations } = instagramWebhook;
const { syncPromOrders } = require("../services/prom");
const { syncRozetkaOrders } = require("../services/rozetka");
const { syncKastaOrders } = require("../services/kasta");
const { importPromChatMessages } = require("../services/promChat");
const { importOlxMessages } = require("../services/olx");
const { requireAuth, requireOwner } = require("../lib/auth");

const router = express.Router();

// POST /api/instagram/sync-history — підтягнути повну історію переписок з Instagram
// (усе, що було до підключення CRM, і відповіді, надіслані з телефона). Ідемпотентно.
router.post("/api/instagram/sync-history", requireAuth, requireOwner, async (req, res, next) => {
  try {
    res.json(await syncConversations(req.businessId));
  } catch (err) {
    next(err);
  }
});

// POST /api/prom/sync-orders — вручну підтягнути нові замовлення з Prom одразу (не чекаючи
// наступного 15-хв циклу cron нижче). Ідемпотентно — Order.externalSource/externalOrderId
// боронить від дублів при повторному натисканні.
router.post("/api/prom/sync-orders", requireAuth, requireOwner, async (req, res, next) => {
  try {
    res.json(await syncPromOrders(req.businessId));
  } catch (err) {
    next(err);
  }
});

// POST /api/rozetka/sync-orders, /api/kasta/sync-orders — та сама ручна кнопка "зараз", що й
// вище для Prom, на випадок якщо власник не хоче чекати наступного 2-хв циклу cron.
router.post("/api/rozetka/sync-orders", requireAuth, requireOwner, async (req, res, next) => {
  try {
    res.json(await syncRozetkaOrders(req.businessId));
  } catch (err) {
    next(err);
  }
});

router.post("/api/kasta/sync-orders", requireAuth, requireOwner, async (req, res, next) => {
  try {
    res.json(await syncKastaOrders(req.businessId));
  } catch (err) {
    next(err);
  }
});

// POST /api/olx/sync-messages — вручну підтягнути нові повідомлення з тредів OLX одразу.
// Ідемпотентно — Message.externalMessageId боронить від дублів.
router.post("/api/olx/sync-messages", requireAuth, requireOwner, async (req, res, next) => {
  try {
    res.json(await importOlxMessages(req.businessId));
  } catch (err) {
    next(err);
  }
});

// POST /api/prom/sync-messages — вручну підтягнути нові повідомлення з чату Prom одразу
// (той самий сенс, що /api/olx/sync-messages вище — Prom-чат теж без вебхука, лише опитування).
router.post("/api/prom/sync-messages", requireAuth, requireOwner, async (req, res, next) => {
  try {
    res.json(await importPromChatMessages(req.businessId));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
