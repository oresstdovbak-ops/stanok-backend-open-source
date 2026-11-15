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
const { evaluateSignupRisk } = require("../lib/signupRisk");
const { fireLeadEvent, markSoftLeadOnce, markEngagedVisitOnce, LEAD_VALUE_UAH } = require("../lib/adConversions");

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
const guestLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, message: "Забагато спроб. Спробуй ще раз за годину або зареєструйся звичайною формою." });
const leaveContactLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: "Забагато спроб. Спробуй ще раз за годину." });
// Викликається мовчки фронтом (App.jsx, поріг за часом на сторінці), не людиною напряму —
// щедріший за leaveContactLimiter (той самий підхід, що й guestLimiter вище), guard на дедуп
// усе одно на adsEngagedVisitEventSentAt (лише один реальний виклик до Meta/TikTok на бізнес).
const engagedVisitLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, message: "Забагато спроб." });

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
    trialEndsAt: business.trialEndsAt,
    subscriptionActive: business.subscriptionActive,
    subscriptionRenewsAt: business.subscriptionRenewsAt,
    isGuest: business.isGuest,
    softContact: business.softContact,
  };
}

// Дата, до якої нова реєстрація безкоштовна. Рішення власника від 2026-09-05: 1 місяць (30
// днів) безкоштовно без картки, далі SUBSCRIPTION_PRICE_UAH/міс (routes/billing.js). Якщо
// заданий LAUNCH_FREE_UNTIL (.env) і він ще в майбутньому — це спільна дата для всієї
// "хайп"-когорти й переважає дефолтні 30 днів (для платформного промо на кшталт "усім, хто
// зареєструється до Х числа — довший безкоштовний період").
const TRIAL_DAYS = 30;
function computeTrialEndsAt() {
  const launchFreeUntil = process.env.LAUNCH_FREE_UNTIL ? new Date(process.env.LAUNCH_FREE_UNTIL) : null;
  if (launchFreeUntil && !isNaN(launchFreeUntil) && launchFreeUntil > new Date()) return launchFreeUntil;
  return new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
}

// Антифрод-перевірка після реєстрації — НЕ блокує й не затримує відповідь клієнту (fire-and-
// forget): рахує лише зіставлення з іншими бізнесами (lib/signupRisk.js), пише прапорці, які
// власник платформи бачить і сам вирішує на /platform-admin. Помилка тут ніколи не повинна
// зламати саму реєстрацію.
function checkSignupRiskInBackground(businessId) {
  evaluateSignupRisk(businessId).catch((err) => {
    console.error("evaluateSignupRisk error:", err.message);
  });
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
  const data = { name, passwordHash, trialEndsAt: computeTrialEndsAt() };
  if (contact.type === "email") data.email = contact.value;
  if (contact.type === "phone") data.phone = contact.value;
  // Атрибуція рекламних пікселів (lib/adConversions.js) — фронт передає fbp/fbc/ttclid, зловлені
  // на формі реєстрації (URL-параметри рекламного кліку + кукі, які самі поставили Meta/TikTok
  // pixel-скрипти, якщо вони підключені). Зберігаємо навіть якщо env-змінні Meta/TikTok ще не
  // задані на бекенді — щоб не втратити атрибуцію тих, хто зареєструвався ДО того, як власник
  // додав ключі.
  if (req.body.fbp) data.adsFbp = String(req.body.fbp).slice(0, 200);
  if (req.body.fbc) data.adsFbc = String(req.body.fbc).slice(0, 200);
  if (req.body.ttclid) data.adsTtclid = String(req.body.ttclid).slice(0, 200);
  if (req.ip) data.adsClickIp = req.ip;
  if (req.headers["user-agent"]) data.adsClickUserAgent = String(req.headers["user-agent"]).slice(0, 500);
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
  checkSignupRiskInBackground(business.id);

  // Lead-подія найнижчого рівня (10% ваги, рішення власника 2026-09-10) — eventId той самий,
  // що фронт віддає в pixelEventId і сам стріляє client-side fbq/ttq('track', ...) з ним: Meta й
  // TikTok дедуплікують дві копії тієї самої дії (client pixel + server CAPI/Events API) за цим
  // id, а не рахують реєстрацію двічі. Best-effort, не await'имо — не сповільнює реєстрацію.
  const pixelEventId = req.body.eventId || crypto.randomBytes(16).toString("hex");
  fireLeadEvent("registration", business, { value: LEAD_VALUE_UAH.registration, eventId: pixelEventId, eventSourceUrl: FRONTEND_URL });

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
    pixelEventId,
  });
});

// POST /api/auth/guest — без тіла запиту (крім опційних fbp/fbc/ttclid/eventId атрибуції
// кліку — той самий getAdsClickData(), що й /register). Заводить ПОРОЖНІЙ, повністю
// автономний бізнес без email/phone/telegram і з непридатним для входу випадковим паролем —
// власник 2026-09-13: форма логіну відсіювала майже весь трафік з реклами (ще ніхто не бачив
// продукт, а їй уже пропонують "Увійти"). Токен одразу пускає у СПРАВЖНІЙ робочий CRM
// (isGuest:true в publicBusiness — фронт сам показує попап "закріпи акаунт"); дані, які
// людина встигне ввести (товари/клієнти/замовлення), лишаються на цьому ж businessId і після
// POST /complete-registration нижче.
router.post("/guest", guestLimiter, async (req, res) => {
  const passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10);
  const data = {
    name: "Новий бізнес",
    passwordHash,
    isGuest: true,
    trialEndsAt: computeTrialEndsAt(),
  };
  if (req.body.fbp) data.adsFbp = String(req.body.fbp).slice(0, 200);
  if (req.body.fbc) data.adsFbc = String(req.body.fbc).slice(0, 200);
  if (req.body.ttclid) data.adsTtclid = String(req.body.ttclid).slice(0, 200);
  if (req.ip) data.adsClickIp = req.ip;
  if (req.headers["user-agent"]) data.adsClickUserAgent = String(req.headers["user-agent"]).slice(0, 500);

  const business = await prisma.business.create({ data });
  // Антифрод-перевірку (evaluateSignupRisk) свідомо НЕ запускаємо тут — гостьовий бізнес сам
  // по собі нічого не "здобуває" (немає власного логіну, 14-денний cron прибере, якщо
  // покинутий), тож немає сенсу зіставляти його з іншими бізнесами на предмет trial-abuse.
  // Реальна перевірка — на POST /complete-registration нижче, коли контакт+пароль реальні.

  // Жодної Lead-події тут НЕ стріляємо (власник 2026-09-14, скасовує рішення 2026-09-13, що
  // було тут раніше) — цей ендпоінт викликається МОВЧКИ при кожному заході без токена в
  // localStorage: рахувати сам факт завантаження сторінки як CompleteRegistration в Meta/
  // TikTok означає оптимізувати рекламу на подію без жодної усвідомленої дії людини (власник
  // побачив у Ads Manager десятки "реєстрацій" поспіль з фейковими номерами телефону).
  // fbp/fbc/ttclid/IP/UA все одно зберігаються вище на business — атрибуція НЕ втрачається,
  // просто чекає РЕАЛЬНОЇ дії нижче: POST /complete-registration ("registration"),
  // POST /leave-contact ("softLead"), перший товар/замовлення ("activation").
  const token = signToken(business);
  res.status(201).json({ token, business: publicBusiness(business), member: null });
});

// POST /api/auth/complete-registration — { name, contact, password }, лише для вже
// автентифікованого ГОСТЬОВОГО бізнесу (POST /guest вище) — "закріплює" його справжнім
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
  checkSignupRiskInBackground(business.id);

  // Lead-подія рівня "реальна реєстрація" (той самий tier, що й прямий /register вище) —
  // власник 2026-09-14: "реальна реєстрація" і "перший товар/замовлення" — РІЗНІ сигнали якості
  // (закінчив форму ≠ почав користуватись), тому більше не діляться одним tier — "activation"
  // тепер виключно для першого товару/замовлення (products.js/orders.js). eventId — той самий,
  // що фронт віддає в pixelEventId і сам стріляє client-side fbq/ttq (дедуплікація client
  // pixel + server CAPI/Events API, той самий підхід, що й /register).
  const pixelEventId = req.body.eventId || crypto.randomBytes(16).toString("hex");
  fireLeadEvent("registration", business, { value: LEAD_VALUE_UAH.registration, eventId: pixelEventId, eventSourceUrl: FRONTEND_URL });

  let telegramLinkUrl = null;
  if (contact.type === "telegram" && platformAuthBot.isConfigured()) {
    try {
      telegramLinkUrl = await platformAuthBot.buildLinkUrl(business.telegramLinkCode);
    } catch (err) {
      console.error("platformAuthBot.buildLinkUrl error:", err.message);
    }
  }

  res.json({ business: publicBusiness(business), telegramLinkUrl, pixelEventId });
});

// POST /api/auth/leave-contact — { contact } — для гостя, який не готовий реєструватись
// (пароль/повна форма), але погоджується лишити контакт для РУЧНОГО зв'язку власником
// (2026-09-13, власник: "просто втрачати їх — теж таке собі"). Навмисно БЕЗ classifyContact/
// перевірки унікальності — це не логін-контакт, а вільний текст для дзвінка/повідомлення;
// уникнення унікальності важливе саме тому, що інакше один вкрадений номер назавжди
// заблокував би реальну реєстрацію ним будь-ким (lib/contact.js contactWhere тут навмисно
// не використовується). Працює для БУДЬ-якого автентифікованого бізнесу, не лише гостя —
// власник теж може захотіти лишити альтернативний контакт, шкоди нема.
router.post("/leave-contact", requireAuth, leaveContactLimiter, async (req, res) => {
  const contact = String(req.body.contact || "").trim();
  if (!contact) return res.status(400).json({ error: "Вкажи телефон, email або Telegram" });
  if (contact.length > 200) return res.status(400).json({ error: "Це занадто довгий контакт" });

  const business = await prisma.business.update({
    where: { id: req.businessId },
    data: { softContact: contact },
  });

  // Середній рівень ліда (Lead, стандартна подія — не потребує налаштування Custom
  // Conversion власником на відміну від Activation) — гість, що лишив контакт, це сильніший
  // сигнал, ніж просто зайшов, markSoftLeadOnce гарантує рівно один раз на бізнес.
  markSoftLeadOnce(business.id, FRONTEND_URL, req.ip, req.headers["user-agent"]);

  res.json({ business: publicBusiness(business) });
});

// POST /api/auth/engaged-visit — без тіла запиту. Найслабший рівень ліда (LEAD_VALUE_UAH.
// engagedVisit) — фронт (App.jsx) викликає це РІВНО раз за сесію, коли гість провів на сторінці
// поріг часу з відкритою вкладкою (не миттєвий відскок бота) — не сам факт заходу (той уже
// НЕ рахується подією, POST /guest вище, рішення власника 2026-09-14). Мета — об'єм даних для
// Value Optimization кампанії в Meta/TikTok, поки назбираються дорожчі events (registration/
// softLead/activation). requireAuth, а не guestLimiter-без-токена — цей ендпоінт викликається
// вже ПІСЛЯ POST /guest, коли токен гостя вже є.
router.post("/engaged-visit", requireAuth, engagedVisitLimiter, async (req, res) => {
  markEngagedVisitOnce(req.businessId, FRONTEND_URL, req.ip, req.headers["user-agent"]);
  res.json({ ok: true });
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
  const data = { name, passwordHash, ownerGroupId, trialEndsAt: computeTrialEndsAt() };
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
