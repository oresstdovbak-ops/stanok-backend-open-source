const { randomBytes } = require("node:crypto");
const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth, requireOwner } = require("../lib/auth");

const router = asyncRouter();
const managementPath = "/api/stock-page";

function escapeHtml(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value).replace(/[&<>"']/g, (character) => entities[character]);
}

async function sendLink(req, res) {
  const page = await prisma.stockPage.findUnique({
    where: { businessId: req.businessId },
    select: { token: true },
  });
  const base = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 4000}`;
  const url = page ? new URL(`/stock/${page.token}`, base).href : null;
  res.set("Cache-Control", "no-store").json({ url });
}

router.get(managementPath, requireAuth, requireOwner, sendLink);

router.put(managementPath, requireAuth, requireOwner, async (req, res) => {
  await prisma.stockPage.createMany({
    data: { businessId: req.businessId, token: randomBytes(24).toString("hex") },
    skipDuplicates: true,
  });
  await sendLink(req, res);
});

router.delete(managementPath, requireAuth, requireOwner, async (req, res) => {
  await prisma.stockPage.deleteMany({
    where: { businessId: req.businessId },
  });
  res.sendStatus(204);
});

router.get("/stock/:token", async (req, res) => {
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  });
  const { token } = req.params;
  const page = /^[a-f0-9]{48}$/.test(token) && await prisma.stockPage.findUnique({
    where: { token },
    select: { business: { select: { id: true, name: true } } },
  });
  const business = page?.business;
  if (!business) {
    return res.status(404).type("text").send("Посилання на наявність недоступне.");
  }

  const products = await prisma.product.findMany({
    where: { businessId: business.id, isPlaceholder: false, sourceListingId: null, stock: { gt: 0 } },
    select: { name: true, article: true, stock: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const rows = products.map(({ name, article, stock }) =>
    `<tr><th scope="row">${escapeHtml(name)}${article ? `<small>Артикул ${escapeHtml(article)}</small>` : ""}</th><td>${stock} шт.</td></tr>`
  ).join("");
  res.type("html").send(`<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Наявність товарів · ${escapeHtml(business.name)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #f6f5f1; color: #17291f; font: 1rem/1.5 system-ui, sans-serif; }
    main { width: min(100% - 2rem, 46rem); margin: clamp(2rem, 8vw, 5rem) auto; }
    h1 { font-size: clamp(2rem, 6vw, 3.25rem); line-height: 1.1; margin: .25rem 0 1.5rem; }
    header p { color: #4e6055; margin: 0; }
    table { width: 100%; border-collapse: collapse; background: #fff; }
    th, td { text-align: left; padding: .85rem 1rem; border-bottom: 1px solid #e2e8e0; overflow-wrap: anywhere; }
    thead { background: #e4eee4; }
    td:last-child, thead th:last-child { text-align: right; white-space: nowrap; }
    small { display: block; color: #4e6055; font-weight: normal; }
  </style>
</head>
<body>
  <main>
    <header><p>${escapeHtml(business.name)}</p><h1>Наявність товарів</h1></header>
    ${rows ? `<table aria-label="Товари в наявності"><thead><tr><th scope="col">Товар</th><th scope="col">Залишок</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>Зараз немає товарів у наявності.</p>"}
  </main>
</body>
</html>`);
});

module.exports = router;
