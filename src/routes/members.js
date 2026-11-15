const asyncRouter = require("../lib/asyncRouter");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const prisma = require("../lib/prisma");
const { requireAuth, requireOwner, signMemberToken } = require("../lib/auth");
const { sendMemberInviteEmail } = require("../services/email");
const { rateLimit } = require("../lib/rateLimit");
const { logActivity } = require("../lib/activityLog");

const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

const router = asyncRouter();
const acceptInviteLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 15, message: "Забагато спроб. Спробуй ще раз за годину." });

const PERMISSION_KEYS = ["canChats", "canProducts", "canNovaPoshta", "canMarket", "canFinance", "canJarvis"];

function publicMember(member) {
  return {
    id: member.id,
    email: member.email,
    name: member.name,
    status: member.status,
    canChats: member.canChats,
    canProducts: member.canProducts,
    canNovaPoshta: member.canNovaPoshta,
    canMarket: member.canMarket,
    canFinance: member.canFinance,
    canJarvis: member.canJarvis,
    createdAt: member.createdAt,
  };
}

function permissionsFromBody(body) {
  const data = {};
  for (const key of PERMISSION_KEYS) {
    if (body[key] !== undefined) data[key] = Boolean(body[key]);
  }
  return data;
}

// GET /api/members — список менеджерів команди (лише власник)
router.get("/", requireAuth, requireOwner, async (req, res) => {
  const members = await prisma.member.findMany({
    where: { businessId: req.businessId },
    orderBy: { createdAt: "asc" },
  });
  res.json(members.map(publicMember));
});

// POST /api/members/invite — { email, canChats?, canProducts?, canNovaPoshta?, canMarket?,
// canFinance?, canJarvis? } — запрошує нового менеджера листом (лише власник).
router.post("/invite", requireAuth, requireOwner, async (req, res) => {
  const { email } = req.body;
  if (!email || !email.trim()) return res.status(400).json({ error: "Потрібне поле email" });
  const trimmedEmail = email.trim();

  const existingBusiness = await prisma.business.findUnique({ where: { email: trimmedEmail } });
  if (existingBusiness) return res.status(409).json({ error: "Цю пошту вже використовує акаунт власника бізнесу" });
  const existingMember = await prisma.member.findUnique({ where: { email: trimmedEmail } });
  if (existingMember) return res.status(409).json({ error: "Цю пошту вже запрошено" });

  const inviteToken = crypto.randomBytes(24).toString("hex");
  const member = await prisma.member.create({
    data: {
      businessId: req.businessId,
      email: trimmedEmail,
      inviteToken,
      ...permissionsFromBody(req.body),
    },
  });

  const business = await prisma.business.findUnique({ where: { id: req.businessId } });
  const inviteUrl = `${FRONTEND_URL}/?inviteToken=${inviteToken}`;
  try {
    await sendMemberInviteEmail(trimmedEmail, business.name, inviteUrl);
  } catch (err) {
    console.error("sendMemberInviteEmail error:", err.message);
  }

  await logActivity(req, "member.invite", { email: trimmedEmail, permissions: permissionsFromBody(req.body) });
  res.status(201).json(publicMember(member));
});

// PATCH /api/members/:id — оновити дозволи менеджера (лише власник)
router.patch("/:id", requireAuth, requireOwner, async (req, res) => {
  const existing = await prisma.member.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Менеджера не знайдено" });

  const member = await prisma.member.update({
    where: { id: req.params.id },
    data: permissionsFromBody(req.body),
  });
  await logActivity(req, "member.permissions_changed", { memberId: existing.id, email: existing.email, permissions: permissionsFromBody(req.body) });
  res.json(publicMember(member));
});

// DELETE /api/members/:id — прибрати менеджера (лише власник)
router.delete("/:id", requireAuth, requireOwner, async (req, res) => {
  const existing = await prisma.member.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Менеджера не знайдено" });
  await prisma.member.delete({ where: { id: req.params.id } });
  await logActivity(req, "member.remove", { memberId: existing.id, email: existing.email });
  res.status(204).end();
});

// POST /api/members/accept-invite — { token, name, password } — публічний роут (менеджер
// ще не залогінений): встановлює пароль і активує акаунт, повертає токен сесії.
router.post("/accept-invite", acceptInviteLimiter, async (req, res) => {
  const { token, name, password } = req.body;
  if (!token || !name || !password) {
    return res.status(400).json({ error: "Потрібні поля: token, name, password" });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Пароль має бути не коротшим за 6 символів" });
  }

  const member = await prisma.member.findUnique({ where: { inviteToken: token } });
  if (!member) return res.status(400).json({ error: "Запрошення недійсне або вже використане" });

  const passwordHash = await bcrypt.hash(password, 10);
  const updated = await prisma.member.update({
    where: { id: member.id },
    data: { name: name.trim(), passwordHash, status: "active", inviteToken: null },
  });

  const business = await prisma.business.findUnique({ where: { id: updated.businessId } });
  const authToken = signMemberToken(updated);
  res.json({
    token: authToken,
    business: {
      id: business.id,
      name: business.name,
      email: business.email,
      language: business.language,
      aiProvider: business.aiProvider,
      autoShipMessageEnabled: business.autoShipMessageEnabled,
      autoShipMessageTemplate: business.autoShipMessageTemplate,
      autoShipDropMessageEnabled: business.autoShipDropMessageEnabled,
      autoShipDropMessageTemplate: business.autoShipDropMessageTemplate,
    },
    member: {
      id: updated.id,
      name: updated.name,
      email: updated.email,
      permissions: {
        chats: updated.canChats,
        products: updated.canProducts,
        novaposhta: updated.canNovaPoshta,
        market: updated.canMarket,
        finance: updated.canFinance,
        jarvis: updated.canJarvis,
      },
    },
  });
});

// PATCH /api/members/me/password — { currentPassword, newPassword } — менеджер сам собі
// міняє пароль (не власник — той має окремий PATCH /api/auth/password).
router.patch("/me/password", requireAuth, async (req, res) => {
  if (!req.memberId) return res.status(403).json({ error: "Цей роут лише для менеджерів" });
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: "Потрібні поля: currentPassword, newPassword" });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: "Новий пароль має бути не коротшим за 6 символів" });
  }

  const member = await prisma.member.findUnique({ where: { id: req.memberId } });
  const valid = await bcrypt.compare(currentPassword, member.passwordHash);
  if (!valid) return res.status(400).json({ error: "Поточний пароль невірний" });

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await prisma.member.update({ where: { id: member.id }, data: { passwordHash } });
  res.json({ ok: true });
});

module.exports = router;
