const crypto = require("crypto");
const asyncRouter = require("../lib/asyncRouter");
const bcrypt = require("bcryptjs");
const { authenticator } = require("otplib");
const prisma = require("../lib/prisma");
const { signToken, signMemberToken, signResetToken, verifyResetToken, requireAuth, requireOwner } = require("../lib/auth");
const { sendResetPasswordEmail } = require("../services/email");
const { rateLimit } = require("../lib/rateLimit");
const { classifyContact, contactWhere } = require("../lib/contact");
const platformAuthBot = require("../lib/platformAuthBot");

const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

const router = asyncRouter();

// Раніше жодного обмеження на ці роути не було — пароль можна було брутфорсити необмежену
// кількість разів поспіль. loginLimiter трохи щедріший (реальні власники інколи помиляються
// кілька разів поспіль), решта — жорсткіші, бо це або лист (спам), або створення акаунту.
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 15, message: "Забагато спроб входу. Спробуй ще раз за 15 хв." });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 8, message: "Забагато спроб реєстрації. Спробуй ще раз за годину." });
const emailLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: "Забагато запитів. Спробуй ще раз за годину." });
// Захищений requireAuth (уже залогінений власник), але все одно обмежуємо — щоб компрометована
// сесія не могла нескінченно бити по Telegram API, генеруючи нові коди прив'язки поспіль.
const telegramLinkLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: "Забагато спроб прив'язки. Спробуй ще раз за годину." });
// Щедріший за registerLimiter — це не свідома дія людини, а автоматичний виклик при
// КОЖНОМУ заході без токена (новий пристрій/приватне вікно/очищена localStorage), тож звичайний
// трафік (у тому числі спільний IP — мобільний оператор, офіс) не повинен впиратись у ліміт,
// розрахований на ручну форму реєстрації. Все ще обмежено — це публічний ендпоінт, що пише в БД.

// Термін дії telegramLinkCode — без нього код, якщо колись просочився б (лог, скріншот,
// історія браузера), лишався б робочим НАЗАВЖДИ: хтось інший міг би перехопити прив'язку
// Telegram чужого акаунту, натиснувши Start за чужим посиланням раніше за власника.
const TELEGRAM_LINK_TTL_MS = 30 * 60 * 1000;

// Публічні поля Business, які можна віддати на фронт (без passwordHash) — спільні
// для register/login/reset-password/profile, щоб не дублювати той самий список полів.
function publicBusiness(business) {
  return {
    id: business.id,
    name: business.name,
    email: business.email,
    phone: business.phone,
    telegramUsername: business.telegramUsername,
    telegramConfirmed: Boolean(business.telegramChatId),
    logoUrl: business.logoUrl,
    language: business.language,
    aiProvider: business.aiProvider,
    autoShipMessageEnabled: business.autoShipMessageEnabled,
    autoShipMessageTemplate: business.autoShipMessageTemplate,
    autoShipDropMessageEnabled: business.autoShipDropMessageEnabled,
    autoShipDropMessageTemplate: business.autoShipDropMessageTemplate,
    autoReportMode: business.autoReportMode,
    autoReportPath: business.autoReportPath,
    leadsReportEnabled: business.leadsReportEnabled,
    leadsReportMode: business.leadsReportMode,
    leadsReportPath: business.leadsReportPath,
    leadsReportPlatforms: business.leadsReportPlatforms,
    leadsReportPerPlatform: business.leadsReportPerPlatform,
    leadsReportDays: business.leadsReportDays,
    leadsReportDailyMode: business.leadsReportDailyMode,
    fopEnabled: business.fopEnabled,
    fopGroup: business.fopGroup,
    fopFixedTaxMonthly: business.fopFixedTaxMonthly,
    fopEsvMonthly: business.fopEsvMonthly,
    fopTaxRate: business.fopTaxRate,
    verified: business.verified,
    activityLogEnabled: business.activityLogEnabled,
    detailedStatsEnabled: business.detailedStatsEnabled,
    twoFaEnabled: business.twoFaEnabled,
    aiNudgeEnabled: business.aiNudgeEnabled,
    aiAutopilotSources: business.aiAutopilotSources,
    aiAutopilotDropSources: business.aiAutopilotDropSources,
    aiBusinessInfo: business.aiBusinessInfo,
    autoGreetEnabled: business.autoGreetEnabled,
    autoGreetPerPlatform: business.autoGreetPerPlatform,
    autoGreetTemplate: business.autoGreetTemplate,
    autoGreetPlatforms: business.autoGreetPlatforms,
    autoGreetTemplates: business.autoGreetTemplates,
    notifyImportantViaJarvis: business.notifyImportantViaJarvis,
    notifyImportantViaTelegram: business.notifyImportantViaTelegram,
    notifyIncomingChatsViaTelegram: business.notifyIncomingChatsViaTelegram,
    ownerTelegramLinked: Boolean(business.ownerTelegramChatId),
    reorderAnalysisEnabled: business.reorderAnalysisEnabled,
    reorderLeadDays: business.reorderLeadDays,
    reorderWindowDays: business.reorderWindowDays,
    serviceStuffEnabled: business.serviceStuffEnabled,
    supplyBindableCategories: business.supplyBindableCategories,
    supplyCategories: business.supplyCategories,
    isGuest: business.isGuest,
  };
}

function memberPermissions(member) {
  return {
    chats: member.canChats,
    products: member.canProducts,
    novaposhta: member.canNovaPoshta,
    market: member.canMarket,
    finance: member.canFinance,
    jarvis: member.canJarvis,
  };
}

// POST /api/auth/register — реєстрація нового бізнесу (власника іншого CRM-акаунту)
// { name, contact, password } — contact: email, телефон або "@telegram_юзернейм"
// (lib/contact.js classifyContact визначає тип сам). Старе поле "email" і далі приймається
// напряму (req.body.email як фолбек) — сумісність зі старими клієнтами фронтенду.
router.post("/register", registerLimiter, async (req, res) => {
  const { name, password } = req.body;
  const contact = classifyContact(req.body.contact ?? req.body.email);
  if (!name || !password || !contact) {
    return res.status(400).json({
      error: !contact
        ? "Вкажи email, телефон або Telegram (@юзернейм) — не вдалось розпізнати формат"
        : "Потрібні поля: name, password",
    });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Пароль має бути не коротшим за 6 символів" });
  }

  const existing = await prisma.business.findFirst({ where: contactWhere(contact) });
  if (existing) return res.status(409).json({ error: "Бізнес з таким контактом вже зареєстровано" });

  const passwordHash = await bcrypt.hash(password, 10);
  const data = { name, passwordHash };
  if (contact.type === "email") data.email = contact.value;
  if (contact.type === "phone") data.phone = contact.value;
  // Telegram — юзернейм зберігаємо одразу (для показу в UI), але це ще НЕ підтвердження:
  // бот не може писати цьому акаунту, поки власник сам не натисне Start за посиланням
  // нижче (обмеження самого Telegram, не наше — див. коментар при Business.telegramChatId
  // у schema.prisma). linkCode — одноразовий, гаситься webhooks/telegram.js після підтвердження.
  if (contact.type === "telegram") {
    data.telegramUsername = contact.value;
    data.telegramLinkCode = crypto.randomBytes(16).toString("hex");
    data.telegramLinkCodeExpiresAt = new Date(Date.now() + TELEGRAM_LINK_TTL_MS);
  }

  const business = await prisma.business.create({ data });

  let telegramLinkUrl = null;
  if (contact.type === "telegram" && platformAuthBot.isConfigured()) {
    try {
      telegramLinkUrl = await platformAuthBot.buildLinkUrl(business.telegramLinkCode);
    } catch (err) {
      console.error("platformAuthBot.buildLinkUrl error:", err.message);
    }
  }

  const token = signToken(business);
  res.status(201).json({
    token,
    business: publicBusiness(business),
    member: null,
    telegramLinkUrl,
  });
});

// POST /api/auth/complete-registration — { name, contact, password }, лише для вже
// автентифікованого гостьового бізнесу — "закріплює" його справжнім
// контактом+паролем, не створюючи новий businessId (усе, що гість встиг додати, лишається).
// Той самий валідатор контакту/пароля, що й /register.
router.post("/complete-registration", requireAuth, requireOwner, registerLimiter, async (req, res) => {
  const { name, password } = req.body;
  const contact = classifyContact(req.body.contact ?? req.body.email);
  if (!name || !password || !contact) {
    return res.status(400).json({
      error: !contact
        ? "Вкажи email, телефон або Telegram (@юзернейм) — не вдалось розпізнати формат"
        : "Потрібні поля: name, password",
    });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Пароль має бути не коротшим за 6 символів" });
  }

  const current = await prisma.business.findUnique({ where: { id: req.businessId } });
  if (!current) return res.status(404).json({ error: "Бізнес не знайдено" });
  if (!current.isGuest) return res.status(409).json({ error: "Цей акаунт уже зареєстровано" });

  const existing = await prisma.business.findFirst({ where: contactWhere(contact) });
  if (existing) return res.status(409).json({ error: "Бізнес з таким контактом вже зареєстровано" });

  const passwordHash = await bcrypt.hash(password, 10);
  const data = { name, passwordHash, isGuest: false, guestConvertedAt: new Date() };
  if (contact.type === "email") data.email = contact.value;
  if (contact.type === "phone") data.phone = contact.value;
  if (contact.type === "telegram") {
    data.telegramUsername = contact.value;
    data.telegramLinkCode = crypto.randomBytes(16).toString("hex");
    data.telegramLinkCodeExpiresAt = new Date(Date.now() + TELEGRAM_LINK_TTL_MS);
  }

  const business = await prisma.business.update({ where: { id: req.businessId }, data });

  let telegramLinkUrl = null;
  if (contact.type === "telegram" && platformAuthBot.isConfigured()) {
    try {
      telegramLinkUrl = await platformAuthBot.buildLinkUrl(business.telegramLinkCode);
    } catch (err) {
      console.error("platformAuthBot.buildLinkUrl error:", err.message);
    }
  }

  res.json({ business: publicBusiness(business), telegramLinkUrl });
});

// POST /api/auth/login — { contact, password }. Спочатку шукає власника (Business) за
// контактом будь-якого з трьох типів, потім менеджера (Member) — той і далі лише за поштою
// (Member не має власного multi-contact, лише власник бізнесу).
router.post("/login", loginLimiter, async (req, res) => {
  const { password, totpCode } = req.body;
  const contact = classifyContact(req.body.contact ?? req.body.email);
  if (!contact || !password) return res.status(400).json({ error: "Потрібні поля: contact, password" });

  const business = await prisma.business.findFirst({ where: contactWhere(contact) });
  if (business) {
    const valid = await bcrypt.compare(password, business.passwordHash);
    if (!valid) return res.status(401).json({ error: "Невірна пошта або пароль" });
    // 2FA (Налаштування → Безпека): пароль вірний, але потрібен ще код з автентифікатора —
    // фронт бачить twoFaRequired і повторно шле той самий запит із totpCode, замість
    // окремого роута/токена для "напів-залогінено".
    if (business.twoFaEnabled) {
      if (!totpCode) return res.json({ twoFaRequired: true });
      const ok = authenticator.check(String(totpCode).trim(), business.twoFaSecret);
      if (!ok) return res.status(401).json({ error: "Невірний код двофакторної автентифікації" });
    }
    const token = signToken(business);
    return res.json({ token, business: publicBusiness(business), member: null });
  }

  // Member і далі логіниться лише поштою (нема multi-contact для менеджерів) — пропускаємо
  // цей пошук узагалі, якщо власник ввів телефон чи Telegram, там шукати нема що.
  const member = contact.type === "email" ? await prisma.member.findUnique({ where: { email: contact.value } }) : null;
  if (member && member.status === "active" && member.passwordHash) {
    const valid = await bcrypt.compare(password, member.passwordHash);
    if (!valid) return res.status(401).json({ error: "Невірна пошта або пароль" });
    const memberBusiness = await prisma.business.findUnique({ where: { id: member.businessId } });
    const token = signMemberToken(member);
    return res.json({
      token,
      business: publicBusiness(memberBusiness),
      member: { id: member.id, name: member.name, email: member.email, permissions: memberPermissions(member) },
    });
  }

  return res.status(401).json({ error: "Невірна пошта або пароль" });
});

// POST /api/auth/forgot-password — { contact } — email, телефон або @telegram_юзернейм.
// Завжди відповідає однаково (успіх), незалежно від того, чи існує такий контакт і чи
// вдалось щось надіслати — щоб не можна було через цю форму дізнатись, які контакти
// зареєстровані.
router.post("/forgot-password", emailLimiter, async (req, res) => {
  const contact = classifyContact(req.body.contact ?? req.body.email);
  if (!contact) return res.status(400).json({ error: "Вкажи email, телефон або Telegram (@юзернейм)" });

  const business = await prisma.business.findFirst({ where: contactWhere(contact) });
  if (business) {
    const resetToken = signResetToken(business);
    const resetUrl = `${FRONTEND_URL}/?resetToken=${resetToken}`;
    // Куди фактично доставити код — залежить від того, що РЕАЛЬНО підключено, а не від
    // того, яким контактом власник щойно логінився: підтверджений Telegram (telegramChatId,
    // не сам лише typed юзернейм — той бот писати не може) пріоритетніший за email, бо саме
    // з ним і починали цю фічу (email — низька відкриваність в Україні, обговорено з
    // власником 2026-08-24). Якщо нема ні того, ні того (лише телефон, Telegram не
    // підтверджений) — надіслати нічим, мовчки нічого не робимо.
    try {
      if (business.telegramChatId) {
        await platformAuthBot.sendMessage(
          business.telegramChatId,
          `Відновлення пароля Wardrobe CRM:\n${resetUrl}\n\nЯкщо це не ти — просто ігноруй це повідомлення.`
        );
      } else if (business.email) {
        await sendResetPasswordEmail(business.email, resetUrl);
      }
    } catch (err) {
      console.error("forgot-password delivery error:", err.message);
    }
  }

  res.json({ ok: true, message: "Якщо цей контакт зареєстрований, на нього надіслано посилання для відновлення." });
});

// POST /api/auth/reset-password — { token, password }
router.post("/reset-password", registerLimiter, async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: "Потрібні поля: token, password" });
  if (password.length < 6) {
    return res.status(400).json({ error: "Пароль має бути не коротшим за 6 символів" });
  }

  let payload;
  try {
    payload = verifyResetToken(token);
  } catch (err) {
    return res.status(400).json({ error: "Посилання недійсне або прострочене. Запроси нове." });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const business = await prisma.business.update({
    where: { id: payload.businessId },
    data: { passwordHash },
  });

  const authToken = signToken(business);
  res.json({
    token: authToken,
    business: publicBusiness(business),
    member: null,
  });
});

// POST /api/auth/telegram-link — для вже залогіненого власника (Налаштування → Профіль),
// який хоче додатково прив'язати Telegram (незалежно від того, чим спершу реєструвався) —
// щоб мати канал відновлення пароля, надійніший за email в Україні. Той самий механізм
// (linkCode + t.me/<бот>?start=<код>), що й при реєстрації через Telegram.
router.post("/telegram-link", requireAuth, requireOwner, telegramLinkLimiter, async (req, res) => {
  if (!platformAuthBot.isConfigured()) {
    return res.status(503).json({ error: "Бот платформи не налаштовано" });
  }
  const linkCode = crypto.randomBytes(16).toString("hex");
  await prisma.business.update({
    where: { id: req.businessId },
    data: { telegramLinkCode: linkCode, telegramLinkCodeExpiresAt: new Date(Date.now() + TELEGRAM_LINK_TTL_MS) },
  });
  const telegramLinkUrl = await platformAuthBot.buildLinkUrl(linkCode);
  res.json({ telegramLinkUrl });
});

// GET /api/auth/linked-businesses — список "сусідніх" бізнесів того самого реального
// власника (Business.ownerGroupId), для перемикача в Налаштуваннях. Лише неконфіденційні
// поля — це не повноцінний business-об'єкт, лише щоб показати список і дати клікнути.
router.get("/linked-businesses", requireAuth, requireOwner, async (req, res) => {
  const current = await prisma.business.findUnique({ where: { id: req.businessId }, select: { ownerGroupId: true } });
  if (!current?.ownerGroupId) return res.json([]);
  const siblings = await prisma.business.findMany({
    where: { ownerGroupId: current.ownerGroupId, id: { not: req.businessId } },
    select: { id: true, name: true, logoUrl: true },
    orderBy: { name: "asc" },
  });
  res.json(siblings);
});

// POST /api/auth/link-business — { name, contact, password } — заводить ЩЕ ОДИН, повністю
// автономний бізнес (свій каталог/чати/інтеграції — нічого спільного, крім самого факту
// "та сама людина керує обома") і зв'язує його з поточним через ownerGroupId, щоб потім
// можна було перемикатись між ними з Налаштувань без релогіну (POST /switch-business
// нижче). Новий бізнес отримує ВЛАСНИЙ логін (contact+password) — не залежить від того, чи
// ownerGroupId колись загубиться, і в нього все одно можна зайти напряму.
router.post("/link-business", requireAuth, requireOwner, registerLimiter, async (req, res) => {
  const { name, password } = req.body;
  const contact = classifyContact(req.body.contact);
  if (!name || !password || !contact) {
    return res.status(400).json({
      error: !contact
        ? "Вкажи email, телефон або Telegram (@юзернейм) для нового бізнесу — не вдалось розпізнати формат"
        : "Потрібні поля: name, password",
    });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Пароль має бути не коротшим за 6 символів" });
  }

  const existing = await prisma.business.findFirst({ where: contactWhere(contact) });
  if (existing) return res.status(409).json({ error: "Бізнес з таким контактом вже зареєстровано" });

  const current = await prisma.business.findUnique({ where: { id: req.businessId }, select: { ownerGroupId: true } });
  // Якщо поточний бізнес ще ні з ким не зв'язаний — заводимо групу зараз, одним і тим самим
  // кроком (перше зв'язування завжди створює group id, а не чекає окремого виклику).
  const ownerGroupId = current?.ownerGroupId || crypto.randomBytes(12).toString("hex");

  const passwordHash = await bcrypt.hash(password, 10);
  const data = { name, passwordHash, ownerGroupId };
  if (contact.type === "email") data.email = contact.value;
  if (contact.type === "phone") data.phone = contact.value;
  if (contact.type === "telegram") {
    data.telegramUsername = contact.value;
    data.telegramLinkCode = crypto.randomBytes(16).toString("hex");
    data.telegramLinkCodeExpiresAt = new Date(Date.now() + TELEGRAM_LINK_TTL_MS);
  }

  const newBusiness = await prisma.business.create({ data });
  checkSignupRiskInBackground(newBusiness.id);
  if (!current?.ownerGroupId) {
    await prisma.business.update({ where: { id: req.businessId }, data: { ownerGroupId } });
  }

  let telegramLinkUrl = null;
  if (contact.type === "telegram" && platformAuthBot.isConfigured()) {
    try {
      telegramLinkUrl = await platformAuthBot.buildLinkUrl(newBusiness.telegramLinkCode);
    } catch (err) {
      console.error("platformAuthBot.buildLinkUrl error:", err.message);
    }
  }

  res.status(201).json({ business: { id: newBusiness.id, name: newBusiness.name }, telegramLinkUrl });
});

// POST /api/auth/switch-business — { businessId } — перемикає сесію на "сусідній" бізнес
// (той самий ownerGroupId, що й поточний) без повторного вводу пароля: те, що поточний
// токен уже довів "я справді власник businessId=A", і A зв'язаний з B через ownerGroupId,
// разом і є доказом права на B — так само, як вхід через уже підтверджений email/телефон/
// Telegram. Видає ЗВИЧАЙНИЙ токен B (signToken), фронт (finishAuth) підмінює сесію на нього.
router.post("/switch-business", requireAuth, requireOwner, async (req, res) => {
  const { businessId } = req.body;
  if (!businessId) return res.status(400).json({ error: "Потрібне поле businessId" });

  const current = await prisma.business.findUnique({ where: { id: req.businessId }, select: { ownerGroupId: true } });
  if (!current?.ownerGroupId) return res.status(403).json({ error: "Немає зв'язаних бізнесів" });

  const target = await prisma.business.findUnique({ where: { id: businessId } });
  // Звіряємо ownerGroupId САМЕ ТУТ, а не довіряємо клієнту — інакше будь-хто зі своїм валідним
  // токеном міг би підставити ЧУЖИЙ businessId і отримати токен на нього.
  if (!target || target.ownerGroupId !== current.ownerGroupId) {
    return res.status(403).json({ error: "Цей бізнес не зв'язаний з твоїм акаунтом" });
  }

  const token = signToken(target);
  res.json({ token, business: publicBusiness(target), member: null });
});

// GET /api/auth/telegram-link-status — фронт опитує цей роут, поки чекає на підтвердження
// (власник ще не натиснув Start у боті) — раз telegramChatId проставиться (webhooks/telegram.js
// isTelegramLinkStart), confirmed:true, і фронт перестає опитувати.
router.get("/telegram-link-status", requireAuth, requireOwner, async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.businessId }, select: { telegramChatId: true, telegramUsername: true } });
  res.json({ confirmed: Boolean(business?.telegramChatId), telegramUsername: business?.telegramUsername || null });
});

// PATCH /api/auth/profile — { name?, email?, phone?, logoUrl? } — зміна назви бізнесу,
// пошти/телефону для входу і/або аватарки (logoUrl: null прибирає аватарку). Лише власник:
// змінює сам обліковий запис бізнесу, а не дані менеджера. Telegram-юзернейм тут НЕ
// змінюється напряму — лише через POST /telegram-link (треба живе підтвердження ботом,
// не просто текстове поле).
router.patch("/profile", requireAuth, requireOwner, async (req, res) => {
  const { name, email, phone, logoUrl } = req.body;
  if (!name && !email && !phone && logoUrl === undefined) {
    return res.status(400).json({ error: "Потрібне хоча б одне з полів: name, email, phone, logoUrl" });
  }
  if (name != null && !name.trim()) return res.status(400).json({ error: "Назва не може бути порожньою" });
  if (email != null && !email.trim()) return res.status(400).json({ error: "Пошта не може бути порожньою" });
  if (phone != null && !phone.trim()) return res.status(400).json({ error: "Телефон не може бути порожнім" });

  if (email) {
    const existing = await prisma.business.findUnique({ where: { email: email.trim().toLowerCase() } });
    if (existing && existing.id !== req.businessId) {
      return res.status(409).json({ error: "Цю пошту вже використовує інший бізнес" });
    }
  }
  let normalizedPhone;
  if (phone) {
    const parsed = classifyContact(phone);
    if (parsed?.type !== "phone") return res.status(400).json({ error: "Це не схоже на телефон" });
    normalizedPhone = parsed.value;
    const existing = await prisma.business.findUnique({ where: { phone: normalizedPhone } });
    if (existing && existing.id !== req.businessId) {
      return res.status(409).json({ error: "Цей телефон вже використовує інший бізнес" });
    }
  }

  const business = await prisma.business.update({
    where: { id: req.businessId },
    data: {
      ...(name ? { name: name.trim() } : {}),
      ...(email ? { email: email.trim().toLowerCase() } : {}),
      ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      ...(logoUrl !== undefined ? { logoUrl } : {}),
    },
  });
  res.json(publicBusiness(business));
});

// PATCH /api/auth/password — { currentPassword, newPassword } — зміна пароля з підтвердженням поточного.
// Лише власник — пароль менеджера міняється окремо (PATCH /api/members/me/password).
router.patch("/password", requireAuth, requireOwner, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: "Потрібні поля: currentPassword, newPassword" });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: "Новий пароль має бути не коротшим за 6 символів" });
  }

  const business = await prisma.business.findUnique({ where: { id: req.businessId } });
  const valid = await bcrypt.compare(currentPassword, business.passwordHash);
  // 400, а не 401 — той код у фронтенді (api()) глобально трактує 401 як "сесія
  // закінчилась" і разлогінює власника, а тут просто невірно введений старий пароль.
  if (!valid) return res.status(400).json({ error: "Поточний пароль невірний" });

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await prisma.business.update({ where: { id: req.businessId }, data: { passwordHash } });
  res.json({ ok: true });
});

module.exports = router;
