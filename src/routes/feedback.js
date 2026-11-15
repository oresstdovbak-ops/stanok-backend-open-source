const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../lib/auth");

const router = asyncRouter();
router.use(requireAuth);

const VALID_TYPES = ["bug", "idea"];

// GET /api/feedback — список повідомлень власника (найновіші першими)
router.get("/", async (req, res) => {
  const feedback = await prisma.feedback.findMany({
    where: { businessId: req.businessId },
    orderBy: { createdAt: "desc" },
  });
  res.json(feedback);
});

// POST /api/feedback — { type: "bug"|"idea", text } з вкладки "Налаштування"
router.post("/", async (req, res) => {
  const { type, text } = req.body;
  if (!VALID_TYPES.includes(type)) {
    return res.status(400).json({ error: `type має бути одним з: ${VALID_TYPES.join(", ")}` });
  }
  if (!text || !text.trim()) {
    return res.status(400).json({ error: "Потрібне поле text" });
  }

  const entry = await prisma.feedback.create({
    data: { businessId: req.businessId, type, text: text.trim() },
  });
  res.status(201).json(entry);
});

module.exports = router;
