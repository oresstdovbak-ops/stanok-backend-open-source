const asyncRouter = require("../lib/asyncRouter");
const { requireAuth } = require("../lib/auth");
const { VALID_PERIODS, buildDetailedStats } = require("../services/detailedStats");

const router = asyncRouter();
router.use(requireAuth);

// GET /api/stats/detailed?period=3m|6m|12m|all — дані для вкладки "Детальна статистика"
// (топ товарів, помісячний тренд, ліди по платформах). Без requirePermission — так само,
// як /api/orders/stats: це лише читання зведених цифр, окремого дозволу менеджера немає.
router.get("/detailed", async (req, res) => {
  const period = VALID_PERIODS.includes(req.query.period) ? req.query.period : "6m";
  const data = await buildDetailedStats(req.businessId, { period });
  res.json(data);
});

module.exports = router;
