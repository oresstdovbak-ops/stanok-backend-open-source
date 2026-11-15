// GET /pay/:orderId — публічне посилання на оплату замовлення, яке власник копіює і кидає
// клієнту (кнопка "Оплата" на замовленні, routes/orders.js POST /:id/payment-link). Публічний
// роут (клієнт не має JWT цієї CRM) — довіра тримається на тому, що вгадати чужий orderId
// (cuid) astronomically малоймовірно, той самий підхід, що вже є для website pixel publicKey
// і prom feedToken (routes/integrations.js, routes/products.js).
//
// Для Monobank order.onlinePayment.payUrl вже містить справжнє посилання Mono (сторінка
// створюється одразу при генерації рахунку) — просто редіректимо. Для LiqPay готового
// шаред-посилання не існує в принципі (LiqPay приймає лише POST-форму), тож перебудовуємо
// data/signature наживо і віддаємо сторінку, що сама себе сабмітить — той самий трюк, що
// App.jsx робить для оплати підписки, тільки тут це має бути URL, яким можна поділитись, а не
// форма, яку сабмітить сам власник у своєму браузері.
const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { buildPayCheckout } = require("../lib/liqpay");

const router = asyncRouter();
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

function errorPage(message) {
  return `<!doctype html>
<html lang="uk">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Оплата недоступна</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;padding:0 20px;text-align:center;color:#1a1a1a;line-height:1.6}</style>
</head>
<body><h1>⚠️ Оплата недоступна</h1><p>${message}</p></body>
</html>`;
}

router.get("/:orderId", async (req, res) => {
  const order = await prisma.order.findUnique({ where: { id: req.params.orderId } });
  if (!order?.onlinePayment?.provider) {
    return res.status(404).type("html").send(errorPage("Посилання на оплату недійсне або застаріле."));
  }

  if (order.onlinePayment.provider === "monobank") {
    if (!order.onlinePayment.payUrl) {
      return res.status(404).type("html").send(errorPage("Посилання застаріле — попроси продавця виставити рахунок ще раз."));
    }
    return res.redirect(order.onlinePayment.payUrl);
  }

  // liqpay
  const integration = await prisma.integration.findFirst({
    where: { businessId: order.businessId, type: "liqpay", connected: true },
  });
  const { publicKey, privateKey } = integration?.credentials || {};
  if (!publicKey || !privateKey) {
    return res.status(404).type("html").send(errorPage("Продавець вимкнув оплату онлайн для цього замовлення."));
  }

  const { data, signature, checkoutUrl } = buildPayCheckout({
    publicKey,
    privateKey,
    amount: order.amount,
    description: `Замовлення #${order.id.slice(-6)}`,
    orderId: order.onlinePayment.externalId,
    resultUrl: `${FRONTEND_URL}/?payment=success`,
  });

  res.type("html").send(`<!doctype html>
<html lang="uk">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Оплата замовлення</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;padding:0 20px;text-align:center;color:#1a1a1a;line-height:1.6}</style>
</head>
<body>
<p>Переходимо до оплати…</p>
<form id="f" method="POST" action="${checkoutUrl}">
<input type="hidden" name="data" value="${data}" />
<input type="hidden" name="signature" value="${signature}" />
</form>
<script>document.getElementById("f").submit();</script>
</body>
</html>`);
});

module.exports = router;
