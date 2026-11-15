// Вебхук + піксель-скрипт для інтеграції з сайтом партнера (Integration type "website").
// На відміну від Instagram/Telegram (Meta/Telegram шлють дані самі), тут ІНІЦІАТОР — код на
// чужому сайті: або підключений <script> (webhooks/website.js GET /pixel.js), або прямий
// POST на /webhooks/website/:publicKey/track з боку бекенду партнера (для тих, у кого нема
// доступу редагувати HTML сайту — просто API/вебхук за задокументованим форматом).
//
// publicKey НЕ секрет (аналог Google Analytics Measurement ID / Meta Pixel ID) — він і так
// видно будь-кому у вихідному коді сторінки партнера. Захист від спаму/зловживання —
// rateLimit нижче, а не секретність ключа.
const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { rateLimit } = require("../lib/rateLimit");
const { autoMergeByPhone } = require("../lib/chatMerge");
const { createNotification } = require("../lib/notifications");
const { reserveStockForOrder } = require("../lib/productStockDeduction");

const router = asyncRouter();

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:4000";

async function findWebsiteIntegration(publicKey) {
  const rows = await prisma.integration.findMany({ where: { type: "website", connected: true } });
  return rows.find((r) => r.credentials?.publicKey === publicKey) || null;
}

// GET /webhooks/website/pixel.js?id=<publicKey> — сам скрипт для вставки в <head> сайту
// партнера. Автоматично шле "pageview" при завантаженні й на кожну зміну SPA-маршруту
// (pushState/popstate), і виставляє window.stanokTrack(type, payload) для ручних викликів
// на checkout/формі заявки ("order" / "lead").
router.get("/pixel.js", (req, res) => {
  const publicKey = String(req.query.id || "");
  res.type("application/javascript");
  if (!publicKey) {
    return res.send("console.warn('Wardrobe CRM pixel: відсутній ?id=');");
  }
  res.send(`(function () {
  var PUBLIC_KEY = ${JSON.stringify(publicKey)};
  var TRACK_URL = ${JSON.stringify(`${BACKEND_URL}/webhooks/website/`)} + PUBLIC_KEY + "/track";
  var SID_KEY = "_wcrm_sid";
  var sid = null;
  try {
    sid = localStorage.getItem(SID_KEY);
    if (!sid) {
      sid = Date.now().toString(36) + Math.random().toString(36).slice(2);
      localStorage.setItem(SID_KEY, sid);
    }
  } catch (e) {}

  function send(type, payload) {
    var body = JSON.stringify(Object.assign({ type: type, sessionId: sid }, payload || {}));
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon(TRACK_URL, new Blob([body], { type: "application/json" }));
        return;
      }
    } catch (e) {}
    fetch(TRACK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: body, keepalive: true }).catch(function () {});
  }

  function pageview() {
    send("pageview", { url: location.href, referrer: document.referrer || null });
  }

  pageview();
  var pushState = history.pushState;
  history.pushState = function () {
    pushState.apply(history, arguments);
    pageview();
  };
  window.addEventListener("popstate", pageview);

  window.stanokTrack = send;
})();`);
});

// POST /webhooks/website/:publicKey/track — { type: "pageview" | "lead" | "order", ...payload }
router.post(
  "/:publicKey/track",
  rateLimit({ windowMs: 60 * 1000, max: 240, message: "Забагато подій — трохи зачекай." }),
  async (req, res) => {
    const integration = await findWebsiteIntegration(req.params.publicKey);
    if (!integration) return res.status(404).json({ error: "Невідомий publicKey" });

    const businessId = integration.businessId;
    const settings = integration.credentials || {};
    const { type } = req.body || {};

    if (type === "pageview") {
      if (!settings.captureAnalytics) return res.sendStatus(204);
      const url = String(req.body.url || "").slice(0, 2000);
      if (!url) return res.status(400).json({ error: "Потрібне поле url" });
      await prisma.websiteEvent.create({
        data: {
          businessId,
          type: "pageview",
          url,
          referrer: req.body.referrer ? String(req.body.referrer).slice(0, 2000) : null,
          sessionId: req.body.sessionId ? String(req.body.sessionId).slice(0, 100) : null,
        },
      });
      return res.sendStatus(204);
    }

    if (type === "lead") {
      if (!settings.captureChats) return res.sendStatus(204);
      const sessionId = String(req.body.sessionId || "").slice(0, 100);
      const name = String(req.body.name || "").slice(0, 200) || "Заявка з сайту";
      const phone = req.body.phone ? String(req.body.phone).slice(0, 40) : null;
      const message = req.body.message ? String(req.body.message).slice(0, 4000) : null;
      const externalId = phone || sessionId;
      if (!externalId) return res.status(400).json({ error: "Потрібен sessionId або phone" });

      const lastMessage = message || `Заявка з сайту: ${name}`;
      const chat = await prisma.chat.upsert({
        where: { businessId_source_externalId: { businessId, source: "website", externalId } },
        update: { lastMessage, lastMessageAt: new Date(), archived: false, ...(phone ? { phone } : {}) },
        create: {
          businessId,
          source: "website",
          externalId,
          name,
          phone,
          tag: "Нове",
          lastMessage,
          lastMessageAt: new Date(),
        },
      });

      let isNew = true;
      try {
        await prisma.message.create({ data: { chatId: chat.id, direction: "in", text: lastMessage } });
      } catch (err) {
        if (err.code !== "P2002") throw err;
        isNew = false;
      }

      if (phone) await autoMergeByPhone(businessId, chat.id, phone);

      if (isNew) {
        createNotification(businessId, {
          type: "website_lead",
          title: `🌐 Нова заявка з сайту — «${name}»`,
          body: message || undefined,
          meta: { chatId: chat.id },
        }).catch(() => {});
      }

      return res.sendStatus(204);
    }

    if (type === "order") {
      if (!settings.captureOrders) return res.sendStatus(204);
      const externalOrderId = req.body.orderId ? String(req.body.orderId).slice(0, 200) : null;
      const amount = Math.round(Number(req.body.amount) || 0);
      const productName = String(req.body.productName || req.body.product?.name || "").slice(0, 200);
      const sku = req.body.sku || req.body.product?.sku ? String(req.body.sku || req.body.product.sku).slice(0, 200) : null;
      if (!externalOrderId || !amount || !productName) {
        return res.status(400).json({ error: "Потрібні поля: orderId, amount, productName (або product.name)" });
      }

      const existing = await prisma.order.findFirst({
        where: { businessId, externalSource: "website", externalOrderId },
      });
      if (existing) return res.sendStatus(204); // вже імпортовано — не дублюємо

      // Матчимо на наш каталог за externalIds.website (sku), інакше — за назвою (без
      // урахування регістру); якщо нічого не збіглось — заводимо товар "з нуля" за назвою
      // з сайту, щоб замовлення все одно потрапило в CRM (той самий підхід, що services/prom.js).
      let product = null;
      if (sku) {
        const candidates = await prisma.product.findMany({ where: { businessId } });
        product = candidates.find((p) => p.externalIds?.website === sku) || null;
      }
      if (!product) {
        const candidates = await prisma.product.findMany({ where: { businessId } });
        product = candidates.find((p) => p.name.toLowerCase() === productName.toLowerCase()) || null;
      }
      if (!product) {
        product = await prisma.product.create({
          data: {
            businessId,
            name: productName,
            price: amount,
            cost: 0,
            ...(sku ? { externalIds: { website: sku } } : {}),
          },
        });
      }

      const sessionId = String(req.body.sessionId || "").slice(0, 100);
      const phone = req.body.phone ? String(req.body.phone).slice(0, 40) : null;
      const buyerName = String(req.body.buyerName || req.body.name || "").slice(0, 200) || `Сайт #${externalOrderId}`;
      const chatExternalId = phone || sessionId || externalOrderId;

      const chat = await prisma.chat.upsert({
        where: { businessId_source_externalId: { businessId, source: "website", externalId: chatExternalId } },
        update: {
          lastMessage: `Замовлення #${externalOrderId}`,
          lastMessageAt: new Date(),
          archived: false,
          tag: "Оформлено",
          ...(phone ? { phone } : {}),
        },
        create: {
          businessId,
          source: "website",
          externalId: chatExternalId,
          name: buyerName,
          phone,
          tag: "Оформлено",
          lastMessage: `Замовлення #${externalOrderId}`,
          lastMessageAt: new Date(),
        },
      });

      if (phone) await autoMergeByPhone(businessId, chat.id, phone);

      const order = await prisma.order.create({
        data: {
          businessId,
          productId: product.id,
          qty: Number(req.body.qty) || 1,
          chatId: chat.id,
          city: req.body.city ? String(req.body.city).slice(0, 200) : null,
          amount,
          status: "new",
          externalSource: "website",
          externalOrderId,
        },
      });

      // Склад: списуємо при створенні (lib/productStockDeduction.js).
      await reserveStockForOrder(order).catch((err) => console.error("[website] reserveStock:", err.message));

      createNotification(businessId, {
        type: "website_order",
        title: `🌐 Нове замовлення із сайту — «${buyerName}»`,
        body: `${productName} · ${amount} ₴`,
        meta: { chatId: chat.id, orderId: order.id },
      }).catch(() => {});

      return res.sendStatus(204);
    }

    return res.status(400).json({ error: "Невідомий type — очікується pageview | lead | order" });
  }
);

module.exports = router;
