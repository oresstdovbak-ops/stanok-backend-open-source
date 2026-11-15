const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { TRIAL_GRACE_MS } = require("../lib/auth");

const router = asyncRouter();

// Окрема авторизація — НЕ через requireAuth/бізнес-логін. Це свідомо: власник платформи
// хоче бачити лічильник юзерів і фідбек БЕЗ входу в жоден акаунт CRM (ні свій, ні чужий).
// Секрет ADMIN_PANEL_TOKEN (env, окремий від ADMIN_EMAIL у routes/admin.js) звіряється
// через заголовок x-admin-token. GET /platform-admin (index.js) — статична сторінка, що
// сама питає токен і шле його в кожному запиті сюди (зберігає в localStorage браузера).
function requirePlatformAdminToken(req, res, next) {
  const configured = process.env.ADMIN_PANEL_TOKEN;
  if (!configured) {
    return res.status(503).json({ error: "ADMIN_PANEL_TOKEN не налаштовано на сервері" });
  }
  const provided = req.headers["x-admin-token"];
  if (!provided || provided !== configured) {
    return res.status(401).json({ error: "Невірний токен адмін-панелі" });
  }
  next();
}
router.use(requirePlatformAdminToken);

// "Активний" = заходив у CRM (будь-хто з бізнесу — власник чи менеджер) за останні N днів.
// lastLoginAt пишеться в lib/auth.js requireAuth, throttled раз/годину.
const ACTIVE_WINDOW_DAYS = 3;

// GET /api/platform-admin/stats — лічильник рахує лише isTest=false І isGuest=false, щоб ні
// власні тестові реєстрації розробника, ні бізнес-гості (зайшли-поклацали-пішли, ще навіть не
// реєструвались) не роздували "скільки реально зареєструвалось клієнтів" (власник 2026-09-16:
// гості змішувались з реальними в цих двох картках так само, як раніше змішувались в таблиці).
router.get("/stats", async (req, res) => {
  const activeSince = new Date(Date.now() - ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const realWhere = { isTest: false, isGuest: false };
  const [totalUsers, activeUsers, testUsersCount, newFeedbackCount] = await Promise.all([
    prisma.business.count({ where: realWhere }),
    prisma.business.count({ where: { ...realWhere, lastLoginAt: { gte: activeSince } } }),
    prisma.business.count({ where: { isTest: true, isGuest: false } }),
    prisma.feedback.count({ where: { status: "new" } }),
  ]);
  res.json({ totalUsers, activeUsers, activeWindowDays: ACTIVE_WINDOW_DAYS, testUsersCount, newFeedbackCount });
});

// GET /api/platform-admin/businesses — повний список для контексту (хто зареєстрований,
// коли, коли востаннє заходив, чи позначений тестовим). Фронт сам фільтрує isTest за
// перемикачем "Приховати тестові" — усі дані повертаються завжди, нічого не ховаємо на бекенді.
// phone/telegramUsername — реєстрація приймає email АБО телефон АБО Telegram-юзернейм
// (lib/contact.js), тож email може бути порожнім для акаунтів, зареєстрованих іншим
// контактом — без цих двох полів такі акаунти в таблиці виглядали б як рядок без жодного
// способу зв'язатись (2026-09-02).
router.get("/businesses", async (req, res) => {
  const businesses = await prisma.business.findMany({
    select: {
      id: true, name: true, email: true, phone: true, telegramUsername: true, createdAt: true, lastLoginAt: true,
      subscriptionActive: true, trialEndsAt: true, isTest: true,
      // winbackStage/winbackLastSentAt — щоб у таблиці було видно, кому й коли вже пішло
      // win-back-нагадування (services/winback.js), без окремого запиту.
      winbackStage: true, winbackLastSentAt: true,
      // isGuest + лічильники (гостьовий вхід для реклами, 2026-09-13, routes/auth.js POST
      // /guest) — у таблиці й "Новий бізнес" з контактом, і порожній гість виглядали
      // однаково "пробний", без жодного способу відрізнити людину, яка РЕАЛЬНО щось уже
      // додала (товар/замовлення/чат), від тієї, що просто відкрила сайт і пішла. Власник
      // сам це підмітив 2026-09-13 — мало не видалили разом із тестовими даними реальних лідів.
      isGuest: true,
      // Коли (якщо) цей гість закріпив акаунт контактом+паролем — null, поки лишається
      // гостем. Дозволяє фронту показувати "реальних користувачів" (isGuest:false) так само,
      // якщо вони прийшли з гостьового входу, як і тих, хто зареєструвався напряму.
      guestConvertedAt: true,
      // Контакт, який гість сам лишив для РУЧНОГО зв'язку, не захотівши реєструватись
      // (POST /api/auth/leave-contact, 2026-09-13) — тільки для показу тут, ніде більше
      // не використовується (не логін, не унікальний).
      softContact: true,
      // Коли власник платформи позначив цей лід "вже зв'язався" (кнопка в /platform-admin) —
      // null означає новий, ще непрочитаний контакт (жовта позначка на фронті), не-null —
      // фіолетова, щоб не сплутати з новим при наступному візиті сторінки.
      softContactContactedAt: true,
      adsFbp: true, adsFbc: true, adsTtclid: true,
      _count: { select: { products: true, orders: true, chats: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  res.json(businesses);
});

// GET /api/platform-admin/ads-funnel?days=30 — реальна лійка реєстрація→активація→оплата за
// період (обговорено з власником 2026-09-10, для порівняння з розрахунковим CAC при плануванні
// реклами Meta/TikTok, замість гадати наосліп). isTest=false, як і /stats.
// withAdsClick — adsFbc/adsTtclid not null (lib/adConversions.js) — приблизний proxy "прийшов
// з рекламного кліку", не ідеальний (органічний реєстрант теж може мати ці поля, якщо колись
// давно клікнув стару рекламу), але єдиний сигнал, який у нас є без окремого атрибуційного сервісу.
// paidRate рахуємо ВІД eligibleForDecision (ті, чий тріал УЖЕ завершився), а не від
// totalRegistered — інакше свіжа когорта (зареєструвались учора) штучно занижує % оплати, бо
// просто ще не дійшла до моменту рішення (30 днів тріалу).
router.get("/ads-funnel", async (req, res) => {
  const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const now = new Date();
  const baseWhere = { isTest: false, createdAt: { gte: since } };

  const [totalRegistered, withAdsClick, activated, paidNow, eligibleForDecision] = await Promise.all([
    prisma.business.count({ where: baseWhere }),
    prisma.business.count({ where: { ...baseWhere, OR: [{ adsFbc: { not: null } }, { adsTtclid: { not: null } }] } }),
    prisma.business.count({ where: { ...baseWhere, adsActivationEventSentAt: { not: null } } }),
    prisma.business.count({ where: { ...baseWhere, subscriptionActive: true } }),
    prisma.business.count({ where: { ...baseWhere, trialEndsAt: { lte: now } } }),
  ]);

  res.json({
    days,
    totalRegistered,
    withAdsClick,
    activated,
    paidNow,
    // Ті, чий тріал уже завершився (не обов'язково оплатили) — чесний знаменник для paidRate,
    // молодша когорта (зареєструвались нещодавно) ще не дійшла до моменту рішення.
    eligibleForDecision,
    activationRate: totalRegistered ? activated / totalRegistered : null,
    paidRate: eligibleForDecision ? paidNow / eligibleForDecision : null,
  });
});

// GET /api/platform-admin/guest-funnel?days=30 — окрема лійка для "бізнес-гостей" (гостьовий
// вхід без реєстрації, POST /api/auth/guest — реклама самої CRM чи прямий заход на сайт), щоб
// НЕ змішувати їх зі "справжніми зареєстрованими" на /platform-admin (власник 2026-09-16: гість,
// який просто поклацав і пішов, у списку "Зареєстровані користувачі" виглядає як реальний
// користувач, хоча реєстрації не було взагалі). baseWhere ловить "коли-небудь був гостем" —
// або досі гість (isGuest:true), або вже конвертувався в цьому періоді (guestConvertedAt в
// діапазоні) — інакше конвертований у реального клієнта гість випав би з обох періодів
// (не потрапляє під isGuest:true, а createdAt міг бути задовго до периода).
router.get("/guest-funnel", async (req, res) => {
  const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const baseWhere = {
    isTest: false,
    OR: [
      { isGuest: true, createdAt: { gte: since } },
      { guestConvertedAt: { gte: since } },
    ],
  };

  const [totalGuests, leftContact, activated, converted] = await Promise.all([
    prisma.business.count({ where: baseWhere }),
    prisma.business.count({ where: { ...baseWhere, softContact: { not: null } } }),
    prisma.business.count({ where: { ...baseWhere, adsActivationEventSentAt: { not: null } } }),
    prisma.business.count({ where: { ...baseWhere, guestConvertedAt: { not: null } } }),
  ]);

  res.json({
    days,
    totalGuests,
    leftContact,
    activated,
    converted,
    leftContactRate: totalGuests ? leftContact / totalGuests : null,
    activationRate: totalGuests ? activated / totalGuests : null,
    conversionRate: totalGuests ? converted / totalGuests : null,
  });
});

// --- Win-back нагадування неактивним клієнтам (services/winback.js) -------------------

// GET /api/platform-admin/winback-flags?resolved=false — за замовчуванням лише відкриті:
// клієнти без email і без підключеного Telegram, кому автоматика не може написати сама,
// тож власник платформи дзвонить сам і закриває позначку.
router.get("/winback-flags", async (req, res) => {
  const { resolved } = req.query;
  const where = resolved === "true" ? { resolvedAt: { not: null } } : resolved === "all" ? {} : { resolvedAt: null };
  const flags = await prisma.winbackFlag.findMany({
    where,
    include: { business: { select: { name: true, email: true, phone: true, telegramUsername: true } } },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  res.json(flags);
});

// POST /api/platform-admin/winback-flags/:id/resolve — власник подзвонив, закрити позначку.
router.post("/winback-flags/:id/resolve", async (req, res) => {
  const flag = await prisma.winbackFlag.update({ where: { id: req.params.id }, data: { resolvedAt: new Date() } });
  res.json(flag);
});

// PATCH /api/platform-admin/businesses/:id/test — { isTest: true|false }. Ручна позначка,
// власник платформи вирішує сам за кожним акаунтом (див. коментар при полі в schema.prisma).
router.patch("/businesses/:id/test", async (req, res) => {
  const business = await prisma.business.update({
    where: { id: req.params.id },
    data: { isTest: Boolean(req.body.isTest) },
    select: { id: true, isTest: true },
  });
  res.json(business);
});

// PATCH /api/platform-admin/businesses/:id/contacted — { contacted: true|false }. Власник
// платформи сам позначає лід "вже зв'язався" (тел./email/Telegram — softContact вільний текст,
// без прив'язки до конкретного каналу) — щоб на /platform-admin новий непрочитаний контакт
// (жовтий) не губився серед уже опрацьованих (фіолетовий) при повторному відкритті сторінки.
router.patch("/businesses/:id/contacted", async (req, res) => {
  const business = await prisma.business.update({
    where: { id: req.params.id },
    data: { softContactContactedAt: req.body.contacted ? new Date() : null },
    select: { id: true, softContactContactedAt: true },
  });
  res.json(business);
});

// GET /api/platform-admin/feedback?status=new — фідбек (баг/ідея) з УСІХ бізнесів
// (routes/feedback.js віддає лише "свій", тут — все, з даними бізнесу-автора).
router.get("/feedback", async (req, res) => {
  const { status } = req.query;
  const feedback = await prisma.feedback.findMany({
    where: status ? { status } : undefined,
    orderBy: { createdAt: "desc" },
    take: 300,
    include: { business: { select: { name: true, email: true } } },
  });
  res.json(feedback);
});

// PATCH /api/platform-admin/feedback/:id — { status: "new"|"seen"|"done" }
router.patch("/feedback/:id", async (req, res) => {
  const { status } = req.body;
  if (!["new", "seen", "done"].includes(status)) {
    return res.status(400).json({ error: "status має бути new|seen|done" });
  }
  const entry = await prisma.feedback.update({ where: { id: req.params.id }, data: { status } });
  res.json(entry);
});

// --- OLX outreach tracking (браузерне розширення на сторінках olx.ua) -----------------
// Той самий x-admin-token, що й уся ця панель — розширення власник налаштовує собою,
// нічого спільного з бізнес-акаунтами CRM. sellerId — унікальний ID з URL профілю
// продавця (/uk/list/user/<sellerId>/), НЕ нік (ніки повторюються).

// GET /api/platform-admin/olx-outreach/:sellerId — чи вже писали цьому продавцю.
// 200 з contact=null, якщо ще не писали (не 404 — це очікуваний "порожній" стан, а не помилка).
router.get("/olx-outreach/:sellerId", async (req, res) => {
  const contact = await prisma.olxOutreachContact.findUnique({ where: { sellerId: req.params.sellerId } });
  res.json({ contact });
});

// POST /api/platform-admin/olx-outreach — { sellerId, sellerUrl, nickname?, note? }
// Позначити продавця як "написано". Upsert — повторний клік після повторного написання
// оновлює дату й нік (нік продавець міг змінити), а не плодить дублі по sellerId.
// Свій try/catch (а не загальний errorHandler в index.js) — цей роут і так за токеном,
// тож безпечно повернути реальний текст помилки замість загального "спробуйте пізніше",
// поки діагностуємо конкретний збій розширення (2026-08-14, ще не знайдено причину).
router.post("/olx-outreach", async (req, res) => {
  const { sellerId, sellerUrl, nickname, note } = req.body;
  if (!sellerId || !sellerUrl) {
    return res.status(400).json({ error: "sellerId і sellerUrl обов'язкові" });
  }
  try {
    const contact = await prisma.olxOutreachContact.upsert({
      where: { sellerId },
      create: { sellerId, sellerUrl, nickname: nickname || null, note: note || null },
      update: { sellerUrl, nickname: nickname || null, contactedAt: new Date(), ...(note ? { note } : {}) },
    });
    res.json(contact);
  } catch (err) {
    console.error("olx-outreach POST failed:", { sellerId, sellerUrl, nickname, note, err: err.message, code: err.code });
    res.status(500).json({ error: "olx-outreach POST: " + err.message, code: err.code || null });
  }
});

// DELETE /api/platform-admin/olx-outreach/:sellerId — зняти позначку (написав помилково
// або хоче написати ще раз "з нуля" і щоб дата оновилась при наступному POST).
router.delete("/olx-outreach/:sellerId", async (req, res) => {
  await prisma.olxOutreachContact.delete({ where: { sellerId: req.params.sellerId } }).catch(() => null);
  res.status(204).end();
});

// GET /api/platform-admin/olx-outreach — повний список для таблиці в адмін-панелі.
router.get("/olx-outreach", async (req, res) => {
  const contacts = await prisma.olxOutreachContact.findMany({ orderBy: { contactedAt: "desc" }, take: 500 });
  res.json(contacts);
});

// --- OLX lead queue (автоматичний фоновий пошук) ---------------------------------------
// Пише сюди фонова задача пошуку (Claude, окрема crontask) — тільки чернетки, ніколи не
// відправляє сама. Читає й переводить у approved/rejected людина (панель /platform-admin
// або Claude в живому чаті, підтверджуючи кожен лід окремо перед реальною відправкою).

// GET /api/platform-admin/olx-leads?status=pending — черга для перегляду.
router.get("/olx-leads", async (req, res) => {
  const { status } = req.query;
  const leads = await prisma.olxLead.findMany({
    where: status ? { status } : undefined,
    orderBy: { foundAt: "desc" },
    take: 300,
  });
  res.json(leads);
});

// POST /api/platform-admin/olx-leads — { sellerId, sellerUrl, nickname?, adTitle?, category?, draftMessage }
// Додає нового ліда в чергу. Дедуп: якщо sellerId вже є в OlxOutreachContact (вже писали
// раніше вручну) — не додаємо, повертаємо skipped:true, щоб фонова задача не пропонувала
// повторно того, кому вже писали. Якщо sellerId вже в самій черзі — upsert (оновлює
// чернетку/назву оголошення, статус НЕ чіпаємо — щоб повторний прохід пошуку не скидав
// approved/rejected назад у pending).
router.post("/olx-leads", async (req, res) => {
  const { sellerId, sellerUrl, nickname, adTitle, category, draftMessage } = req.body;
  if (!sellerId || !sellerUrl || !draftMessage) {
    return res.status(400).json({ error: "sellerId, sellerUrl і draftMessage обов'язкові" });
  }
  const alreadyContacted = await prisma.olxOutreachContact.findUnique({ where: { sellerId } });
  if (alreadyContacted) {
    return res.json({ skipped: true, reason: "already_contacted" });
  }
  const existing = await prisma.olxLead.findUnique({ where: { sellerId } });
  if (existing) {
    const lead = await prisma.olxLead.update({
      where: { sellerId },
      data: { sellerUrl, nickname: nickname || null, adTitle: adTitle || null, category: category || null, draftMessage },
    });
    return res.json({ skipped: false, lead });
  }
  const lead = await prisma.olxLead.create({
    data: { sellerId, sellerUrl, nickname: nickname || null, adTitle: adTitle || null, category: category || null, draftMessage },
  });
  res.json({ skipped: false, lead });
});

// PATCH /api/platform-admin/olx-leads/:id — { status?: "pending"|"approved"|"rejected"|"sent", draftMessage?: string }
// draftMessage — власник (або ШІ в Wardrobe Agents за його кнопкою) переписує чернетку
// під конкретного продавця ДО схвалення; send-бот надсилає саме збережений текст. Змінювати
// текст уже надісланого ліда нема сенсу — 409, щоб історія відповідала тому, що реально пішло.
router.patch("/olx-leads/:id", async (req, res) => {
  const { status, draftMessage } = req.body;
  const data = {};
  if (status !== undefined) {
    if (!["pending", "approved", "rejected", "sent"].includes(status)) {
      return res.status(400).json({ error: "status має бути pending|approved|rejected|sent" });
    }
    data.status = status;
  }
  if (draftMessage !== undefined) {
    const text = typeof draftMessage === "string" ? draftMessage.trim() : "";
    if (!text || text.length > 1000) {
      return res.status(400).json({ error: "draftMessage — непорожній текст до 1000 символів" });
    }
    const current = await prisma.olxLead.findUnique({ where: { id: req.params.id }, select: { status: true } });
    if (!current) return res.status(404).json({ error: "Лід не знайдено" });
    if (current.status === "sent") return res.status(409).json({ error: "Лід уже надіслано — текст змінити не можна" });
    data.draftMessage = text;
  }
  if (!Object.keys(data).length) {
    return res.status(400).json({ error: "Потрібне поле status або draftMessage" });
  }
  const lead = await prisma.olxLead.update({ where: { id: req.params.id }, data });
  res.json(lead);
});

// DELETE /api/platform-admin/olx-leads/:id — прибрати ліда з черги остаточно.
router.delete("/olx-leads/:id", async (req, res) => {
  await prisma.olxLead.delete({ where: { id: req.params.id } }).catch(() => null);
  res.status(204).end();
});

// GET /api/platform-admin/flagged-signups — бізнеси зі збігами (lib/signupRisk.js), які ще
// не оплачені й ще не переглянуті (або переглянуті, але з'явився НОВИЙ, вищий score відтоді —
// signupRiskScore > signupReviewIgnoredScore). Прапорці (signupRiskFlags) уже містять готовий
// текст і назву бізнесу, з яким збіг, — без додаткового join.
router.get("/flagged-signups", async (req, res) => {
  const rows = await prisma.business.findMany({
    where: {
      isTest: false,
      isGuest: false,
      subscriptionActive: false,
      signupRiskScore: { gt: 0 },
    },
    select: {
      id: true, name: true, email: true, phone: true, telegramUsername: true,
      createdAt: true, trialEndsAt: true, signupRiskScore: true, signupRiskFlags: true,
      signupRiskCheckedAt: true, signupReviewIgnored: true, signupReviewIgnoredScore: true,
    },
    orderBy: { signupRiskScore: "desc" },
    take: 500,
  });
  const flagged = rows.filter((b) => !b.signupReviewIgnored || b.signupRiskScore > b.signupReviewIgnoredScore);
  res.json(flagged);
});

// POST /api/platform-admin/flagged-signups/:id/shorten-trial — власник подивився збіги й
// вирішив, що це справді той самий продавець — завершує тріал ПРЯМО ЗАРАЗ, гейт у lib/auth.js
// спрацює вже на наступний запит цього бізнесу. trialEndsAt ставимо в МИНУЛЕ на TRIAL_GRACE_MS
// (не просто "now") — isPastDeadlineWithGrace (lib/auth.js) звичайним підозрюваним лишає добу
// грейс-періоду (щоб не ламати легального власника прямо в день кінця тріалу), але тут власник
// платформи свідомо хоче заблокувати ЗАРАЗ, а не почекати ще добу.
router.post("/flagged-signups/:id/shorten-trial", async (req, res) => {
  const business = await prisma.business.update({
    where: { id: req.params.id },
    data: { trialEndsAt: new Date(Date.now() - TRIAL_GRACE_MS) },
    select: { id: true, trialEndsAt: true },
  });
  res.json(business);
});

// POST /api/platform-admin/flagged-signups/:id/dismiss — це не порушення, приховати з
// перевірки, ПОКИ score не виросте ще вище (новий, ще не переглянутий збіг).
router.post("/flagged-signups/:id/dismiss", async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.params.id }, select: { signupRiskScore: true } });
  const updated = await prisma.business.update({
    where: { id: req.params.id },
    data: { signupReviewIgnored: true, signupReviewIgnoredScore: business?.signupRiskScore || 0 },
    select: { id: true, signupReviewIgnored: true, signupReviewIgnoredScore: true },
  });
  res.json(updated);
});

module.exports = router;
