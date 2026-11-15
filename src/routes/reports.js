const asyncRouter = require("../lib/asyncRouter");
const XLSX = require("xlsx");
const { requireAuth, requireOwner } = require("../lib/auth");
const { buildReportWorkbook, writeReportToDisk } = require("../services/reportExport");
const { writeReportToGoogleSheet } = require("../services/googleSheets");
const {
  PLATFORMS,
  buildLeadsReportData,
  buildLeadsWorkbook,
  writeLeadsReportToDisk,
} = require("../services/leadsReport");
const { writeLeadsReportToGoogleSheet } = require("../services/googleSheets");

const router = asyncRouter();
router.use(requireAuth);

// Пресети періоду для ручного завантаження — "all" (без обрізки, повна історія) або
// кількість місяців назад від сьогодні.
const PERIOD_MONTHS = { all: null, "3m": 3, "6m": 6, "12m": 12 };

// GET /api/reports/export?period=all|3m|6m|12m — завантажити звіт (усі замовлення, фінанси,
// статистика по місяцях) як .xlsx-файл, необов'язково обрізаний по періоду. Працює завжди,
// незалежно від autoReportMode — це ручний спосіб отримати звіт "тут і зараз".
router.get("/export", async (req, res) => {
  const months = PERIOD_MONTHS[req.query.period];
  const since = months ? new Date(new Date().setMonth(new Date().getMonth() - months)) : undefined;
  const workbook = await buildReportWorkbook(req.businessId, { since });
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="wardrobe-crm-zvit.xlsx"');
  res.send(buffer);
});

// POST /api/reports/save-now — примусово перезаписати локальний файл негайно (не чекаючи
// найближчого запуску за розкладом) — для кнопки "Оновити зараз" у Налаштуваннях.
router.post("/save-now", requireOwner, async (req, res) => {
  const result = await writeReportToDisk(req.businessId);
  if (result.skipped) {
    return res.status(400).json({ error: "Автозвіт у локальний файл не увімкнено або не обрано папку" });
  }
  res.json(result);
});

// POST /api/reports/sync-sheets-now — те саме, але для Google Sheets (кнопка "Оновити зараз"
// у Налаштуваннях, коли autoReportMode === "sheets").
router.post("/sync-sheets-now", requireOwner, async (req, res) => {
  const result = await writeReportToGoogleSheet(req.businessId);
  if (result.skipped) {
    return res.status(400).json({ error: "Google Sheets не підключено" });
  }
  res.json(result);
});

// GET /api/reports/leads/export?platforms=instagram,telegram — завантажити звіт по лідах
// (скільки написали й скільки купили по кожній платформі) як .xlsx. platforms необов'язковий:
// без нього беруться збережені в налаштуваннях leadsReportPlatforms. AI-аналіз покупок
// виконується на льоту, тож запит може зайняти кілька секунд на великих базах.
router.get("/leads/export", async (req, res) => {
  const platforms = req.query.platforms
    ? String(req.query.platforms)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => PLATFORMS.includes(s))
    : undefined;
  const days = req.query.days !== undefined ? Number(req.query.days) : undefined;
  const data = await buildLeadsReportData(req.businessId, { platforms, days });
  const workbook = buildLeadsWorkbook(data);
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="wardrobe-crm-lidy.xlsx"');
  res.send(buffer);
});

// POST /api/reports/leads/save-now — перезаписати локальний файл звіту по лідах негайно
// (кнопка "Оновити зараз" у Налаштуваннях, коли leadsReportMode === "local").
router.post("/leads/save-now", requireOwner, async (req, res) => {
  const result = await writeLeadsReportToDisk(req.businessId);
  if (result.skipped) {
    return res.status(400).json({ error: "Автозвіт по лідах у локальний файл не увімкнено або не обрано папку" });
  }
  res.json(result);
});

// POST /api/reports/leads/sync-sheets-now — те саме для Google Sheets (лист "Ліди" у тій самій
// таблиці, коли leadsReportMode === "sheets").
router.post("/leads/sync-sheets-now", requireOwner, async (req, res) => {
  const data = await buildLeadsReportData(req.businessId);
  const result = await writeLeadsReportToGoogleSheet(req.businessId, data);
  if (result.skipped) {
    return res.status(400).json({ error: "Google Sheets не підключено або звіт по лідах вимкнено" });
  }
  res.json(result);
});

module.exports = router;
