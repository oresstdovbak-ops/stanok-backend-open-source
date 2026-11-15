const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { analyzeChat, detectDuplicateChats, extractRecipientInfo, confirmProductCorrection } = require("../services/aiInsights");
const { requireAuth, requirePermission } = require("../lib/auth");
const { mergeChats } = require("../lib/chatMerge");
const { sendChatMessage } = require("../services/chatMessaging");

const router = asyncRouter();
router.use(requireAuth);
router.use(requirePermission("chats"));

// Клієнтські чати тегуються за стадією продажу; партнерські (дропери) — за станом
// замовлення, бо там важливо не пропустити момент виплати.
const CLIENT_TAGS = ["Нове", "В переписці", "Зарезервовано", "Оформлено", "Відправлено", "У відділенні", "Оплачено", "Відмова"];
const PARTNER_TAGS = ["Без замовлення", "Не відправлено", "Відправлено", "Очікує виплати", "Виплачено"];
const VALID_CATEGORIES = ["client", "partner"];

function tagsFor(category) {
  return category === "partner" ? PARTNER_TAGS : CLIENT_TAGS;
}

// GET /api/chats?category=client|partner&days=7 — активні чати з IG+TG в одній стрічці.
// Показуємо лише ті, де було листування за останні `days` днів (старе не засмічує), крім
// прибраних вручну. Сортування: спершу непрочитані, далі за свіжістю — щоб клієнт, який
// написав знову, опинявся вгорі.
router.get("/", async (req, res) => {
  const { category } = req.query;
  const days = Number(req.query.days) || 7;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const chats = await prisma.chat.findMany({
    where: {
      businessId: req.businessId,
      archived: false,
      blocked: false,
      lastMessageAt: { gte: cutoff },
      ...(category ? { category } : {}),
    },
    include: {
      _count: { select: { messages: { where: { direction: "in", read: false } } } },
      // Лише для мультиакаунтних джерел (зараз — OLX) чат прив'язаний до конкретного
      // Integration.id (Chat.integrationId) — фронт дописує label в дужках біля назви чату,
      // щоб було видно, з якого САМЕ з N підключених акаунтів прийшло повідомлення.
      integration: { select: { label: true } },
    },
    orderBy: { lastMessageAt: "desc" },
  });

  const withUnread = chats.map(({ _count, integration, ...c }) => ({
    ...c,
    unreadCount: _count.messages,
    integrationLabel: integration?.label || null,
  }));
  withUnread.sort((a, b) => {
    if ((b.unreadCount > 0) !== (a.unreadCount > 0)) return b.unreadCount > 0 ? 1 : -1;
    return new Date(b.lastMessageAt) - new Date(a.lastMessageAt);
  });
  res.json(withUnread);
});

// POST /api/chats/clear-stale-ai-notes — прибрати ВСІ ШІ-підказки (aiNote/aiMismatch) цього
// бізнесу. AI-підказки під чатами — сесійна річ: показують результат останньої перевірки,
// поки CRM відкрита, а не постійний вирок. Раніше це чистилось лише при СТАРТІ БЕКЕНД-ПРОЦЕСУ
// (index.js) — коректно працювало для desktop (Electron сам перезапускає бекенд-процес разом
// із застосунком), але геть НІЧОГО не робило для встановленого PWA/сайту: там бекенд — окремий
// довгоживучий процес на Render, який власник НЕ перезапускає, відкриваючи/закриваючи сам
// застосунок на телефоні чи в браузері. Наслідок, перевірений живим запитом: клієнтські
// підказки все одно "здавались" чистими, бо клієнтські теги природно часто змінюються через
// реальний трекінг Нової Пошти (кожна зміна тегу сама чистить aiNote, novaposhta.js) — а
// партнерські (дроп) теги застрягають на одній стадії довше, тож їхні застарілі підказки
// просто ніколи не прибирались. Викликається з фронтенду рівно один раз при старті сесії
// (useEffect з порожнім масивом залежностей у App.jsx) — той самий момент, що й "перезапуск
// CRM" з погляду власника PWA.
router.post("/clear-stale-ai-notes", async (req, res) => {
  const { count } = await prisma.chat.updateMany({
    where: { businessId: req.businessId, aiNote: { not: null } },
    data: { aiNote: null, aiMismatch: false },
  });
  res.json({ cleared: count });
});

// POST /api/chats/:id/archive — прибрати чат зі списку (замовлення закрите й оплачене).
// Не видаляє нічого: історія лишається, а щойно клієнт напише знову — чат повернеться.
router.post("/:id/archive", async (req, res) => {
  const chat = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!chat) return res.status(404).json({ error: "Чат не знайдено" });

  await prisma.chat.update({ where: { id: chat.id }, data: { archived: true } });
  res.status(204).end();
});

// POST /api/chats/:id/block — прибрати чат НАЗАВЖДИ (спам/не бізнес-переписка: друзі і т.д.).
// На відміну від /archive, нове вхідне повідомлення це не скасовує — вебхуки скидають лише
// archived, blocked прибирається тільки вручну через /unblock. Історія так само не видаляється.
router.post("/:id/block", async (req, res) => {
  const chat = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!chat) return res.status(404).json({ error: "Чат не знайдено" });

  await prisma.chat.update({ where: { id: chat.id }, data: { blocked: true } });
  res.status(204).end();
});

// POST /api/chats/:id/unblock — повернути помилково видалений назавжди чат.
router.post("/:id/unblock", async (req, res) => {
  const chat = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!chat) return res.status(404).json({ error: "Чат не знайдено" });

  await prisma.chat.update({ where: { id: chat.id }, data: { blocked: false } });
  res.status(204).end();
});

// POST /api/chats/analyze-all?category=client|partner&days=7 — масова AI-перевірка ВСІХ чатів
// вибраної категорії, які власник реально бачить у списку "Чати" (той самий фільтр, що й
// GET / — не архівовані й були активні за останні `days` днів), а не геть усю історію назавжди.
// Раніше тут не було archived/lastMessageAt фільтра — перевірка "всіх" тягнула десятки давно
// закритих/архівованих чатів, впиралась у ліміт AI-провайдера на кожному другому, і назбирана
// черга запитів навіть клала бекенд (502 на інших запитах паралельно) — archived/lastMessageAt
// і досі рятують саме від ЦЬОГО.
// РАНІШЕ тут ще пропускались чати із закритим тегом (Оплачено/Відмова/Виплачено) і "неактивні"
// контакти (останнє замовлення з ТТН старіше за `days` днів) — власник явно попросив прибрати
// цей пропуск: він хоче висновок під КОЖНИМ видимим чатом, включно із закритими (evidence-gate
// в analyzeChat вже досить надійно захищає від хибних mismatch на "Виплачено"/"Оплачено", тож
// зайвого шуму це більше не створює).
// Один прохід по списку чатів із паузою `pauseMs` між викликами (не перед першим) —
// той самий цикл використовується і для основного проходу, і для авто-повтору нижче,
// лише з іншою паузою.
async function runAnalyzePass(chats, pauseMs) {
  const results = [];
  for (const [i, chat] of chats.entries()) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    try {
      const result = await analyzeChat(chat.id);
      results.push({ chatId: chat.id, name: chat.name, ...result });
    } catch (err) {
      results.push({ chatId: chat.id, name: chat.name, error: err.message });
    }
  }
  return results;
}

// axios-помилки провайдера мають вигляд "Request failed with status code 429/500/502/503/504" —
// той самий набір статусів, що aiProvider.js вважає "retryable". Інші помилки ("Чат не
// знайдено" тощо) повторювати немає сенсу — вони не самолагодяться від паузи.
function isRetryableAnalyzeError(message) {
  return /status code (429|5\d\d)/.test(message || "");
}

router.post("/analyze-all", async (req, res) => {
  const category = req.query.category === "client" ? "client" : "partner";
  const days = Number(req.query.days) || 7;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const relevant = await prisma.chat.findMany({
    where: { businessId: req.businessId, category, archived: false, blocked: false, lastMessageAt: { gte: cutoff } },
  });

  // Пауза 800мс між викликами — без неї послідовні AI-запити по всіх чатах впираються в
  // per-minute ліміт безкоштовного провайдера (перевірено живим запитом: 429 вже на 4-5му
  // чаті поспіль) так само, як і в jarvis.js analyze_all_chats. getStructuredCompletion
  // (aiProvider.js) уже ретраїть і фолбечить на Mistral ВСЕРЕДИНІ одного виклику analyzeChat —
  // але це не рятує, коли впав САМ Groq без жодної повторної спроби (429 на Groq одразу йде
  // на Mistral, а не чекає) і Mistral паралельно теж вичерпаний: перевірено живим запитом —
  // окремі чати досі падали з "Перевірено N, не вдалось перевірити 1" і власник мусив сам
  // тицяти "перевірити окремо" за хвилину. Той самий ручний крок автоматизуємо тут: після
  // основного проходу чекаємо довше (per-minute ліміти встигають відновитись) і пробуємо ЩЕ
  // РАЗ лише ті чати, що впали саме на rate-limit/перевантаження провайдера — не всі підряд.
  // Стеля на 15 чатів — якщо впало більше, провайдер, найімовірніше, лежить довше хвилини
  // (напр. вичерпана денна квота, не хвилинна) і другий прохід їх усе одно не врятує, а лише
  // затягне відповідь на десятки секунд намарно.
  let results = await runAnalyzePass(relevant, 800);
  const retryableFailed = results.filter((r) => isRetryableAnalyzeError(r.error));
  if (retryableFailed.length > 0 && retryableFailed.length <= 15) {
    await new Promise((resolve) => setTimeout(resolve, 15000));
    const retryChats = retryableFailed
      .map((r) => relevant.find((c) => c.id === r.chatId))
      .filter(Boolean);
    const retried = await runAnalyzePass(retryChats, 1500);
    const retriedById = new Map(retried.map((r) => [r.chatId, r]));
    results = results.map((r) => retriedById.get(r.chatId) || r);
  }

  res.json({
    checkedCount: relevant.length,
    flagged: results.filter((r) => r.mismatch),
    results,
  });
});

// POST /api/chats/detect-duplicates?category=client|partner — AI шукає групи чатів,
// які, судячи зі змісту переписки, ймовірно один і той самий клієнт під різними ID
// (Instagram/Telegram інколи так роблять). Нічого не змінює — лише підказка,
// об'єднання власник підтверджує вручну кнопкою "Об'єднати".
router.post("/detect-duplicates", async (req, res) => {
  const category = req.query.category === "partner" ? "partner" : "client";
  try {
    const result = await detectDuplicateChats(req.businessId, category);
    res.json(result);
  } catch (err) {
    console.error("detect-duplicates error:", err.message);
    res.status(500).json({ error: "Не вдалось перевірити дублікати: " + err.message });
  }
});

// PATCH /api/chats/:id/category — позначити чат як клієнта або партнера/дропера
router.patch("/:id/category", async (req, res) => {
  const { category } = req.body;
  if (!VALID_CATEGORIES.includes(category)) {
    return res.status(400).json({ error: `category має бути одним з: ${VALID_CATEGORIES.join(", ")}` });
  }
  const existing = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Чат не знайдено" });

  // Набори тегів різні для клієнтів і партнерів — якщо поточний тег не існує в новому
  // наборі, скидаємо на перший тег цього набору, щоб не лишити чат з "чужим" тегом.
  const nextTags = tagsFor(category);
  const data = { category };
  if (!nextTags.includes(existing.tag)) data.tag = nextTags[0];

  const chat = await prisma.chat.update({
    where: { id: req.params.id },
    data,
  });
  res.json(chat);
});

// POST /api/chats/:id/analyze — AI перевіряє, чи тег чату відповідає суті переписки
// (тільки для партнерських/дропер-чатів; викликається вручну кнопкою в UI)
router.post("/:id/analyze", async (req, res) => {
  const existing = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Чат не знайдено" });

  try {
    const result = await analyzeChat(req.params.id);
    res.json(result);
  } catch (err) {
    console.error("AI analyze error:", err.message);
    res.status(500).json({ error: "Не вдалось виконати AI-аналіз: " + err.message });
  }
});

// POST /api/chats/:id/extract-recipient — AI аналізує переписку й повертає дані отримувача
// (ім'я, телефон, місто, відділення) для автозаповнення форми "Створити ТТН". Нічого не
// змінює в БД — власник підтверджує/виправляє поля перед реальним створенням накладної.
router.post("/:id/extract-recipient", async (req, res) => {
  const existing = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Чат не знайдено" });

  try {
    const result = await extractRecipientInfo(req.params.id);
    res.json(result);
  } catch (err) {
    console.error("AI extract-recipient error:", err.message);
    res.status(500).json({ error: "Не вдалось проаналізувати переписку: " + err.message });
  }
});

// POST /api/chats/:id/confirm-product — записує, який товар РЕАЛЬНО був у замовленні для
// цього чату (фронт викликає одразу після успішного створення ТТН, з тим productId, що owner
// підтвердив у формі, і aiGuessProductId — тим, що спершу запропонував extract-recipient).
// Це і є "навчання на реальних чатах" без окремої ML-моделі: кожне підтверджене замовлення
// стає прикладом на майбутнє для getCorrectionExamplesBlock (aiInsights.js) — фейл тут ніколи
// не має валити основний флоу створення ТТН, тож помилки лише логуються, не повертаються 500.
router.post("/:id/confirm-product", async (req, res) => {
  const chat = await prisma.chat.findFirst({
    where: { id: req.params.id, businessId: req.businessId },
    include: { messages: { orderBy: { createdAt: "desc" }, take: 40 } },
  });
  if (!chat) return res.status(404).json({ error: "Чат не знайдено" });

  const { correctProductId, aiGuessProductId } = req.body || {};
  if (!correctProductId) return res.json({ ok: false });

  try {
    const transcriptExcerpt = [...chat.messages]
      .reverse()
      .filter((m) => m.direction === "in")
      .map((m) => m.text)
      .join(" / ");
    await confirmProductCorrection({
      businessId: req.businessId,
      chatId: chat.id,
      transcriptExcerpt,
      aiGuessProductId: aiGuessProductId || null,
      correctProductId,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("confirm-product error:", err.message);
    res.json({ ok: false }); // не критично для власника — форма ТТН вже успішно відпрацювала
  }
});

// GET /api/chats/:id/messages — історія переписки конкретного чату
router.get("/:id/messages", async (req, res) => {
  const chat = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!chat) return res.status(404).json({ error: "Чат не знайдено" });

  const messages = await prisma.message.findMany({
    where: { chatId: req.params.id },
    orderBy: { createdAt: "asc" },
  });

  // Відкрив чат — вхідні в ньому більше не "нові".
  await prisma.message.updateMany({
    where: { chatId: req.params.id, direction: "in", read: false },
    data: { read: true },
  });

  res.json(messages);
});

// POST /api/chats/:id/messages — { text } написати клієнту напряму з CRM: Telegram через
// Bot API sendMessage, Instagram через офіційний Messaging API (тільки якщо клієнт вже
// сам писав першим — так влаштований сам Instagram, а не наше обмеження).
router.post("/:id/messages", async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "Потрібне поле text" });

  let message;
  try {
    message = await sendChatMessage(req.businessId, req.params.id, text);
  } catch (err) {
    if (err.message === "Чат не знайдено") return res.status(404).json({ error: err.message });
    return res.status(502).json({ error: err.message });
  }

  // Власник/менеджер написав вручну через CRM — це людське втручання, тож призупиняємо
  // AI-автопілот для цього чату (Чати → перемикач автовідповіді), щоб ШІ не писав
  // одночасно/наперекір. Best-effort — не блокує відповідь, якщо раптом впаде.
  prisma.chat.update({ where: { id: req.params.id }, data: { aiAutoReplyPaused: true } }).catch(() => {});

  res.status(201).json(message);
});

// POST /api/chats/:id/merge — об'єднати два чати, які насправді один клієнт
// (Instagram/Telegram інколи видають одній людині різні ID). { intoChatId } —
// куди зливаємо: усі повідомлення й замовлення з :id переносяться в intoChatId,
// а сам :id видаляється. Ручна дія — власник бізнесу сам вирішує, коли це той самий клієнт.
router.post("/:id/merge", async (req, res) => {
  const { intoChatId } = req.body;
  if (!intoChatId) return res.status(400).json({ error: "Потрібне поле intoChatId" });
  if (intoChatId === req.params.id) {
    return res.status(400).json({ error: "Не можна об'єднати чат сам із собою" });
  }

  const [source, target] = await Promise.all([
    prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } }),
    prisma.chat.findFirst({ where: { id: intoChatId, businessId: req.businessId } }),
  ]);
  if (!source) return res.status(404).json({ error: "Чат, який зливаємо, не знайдено" });
  if (!target) return res.status(404).json({ error: "Цільовий чат не знайдено" });

  const merged = await mergeChats(source, target);
  res.json(merged);
});

// PATCH /api/chats/:id/tag — власник бізнесу вручну позначає стадію продажу (клієнти)
// або стан замовлення (партнери/дропери) — набір тегів залежить від category чату.
router.patch("/:id/tag", async (req, res) => {
  const { tag } = req.body;
  const existing = await prisma.chat.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Чат не знайдено" });

  const validTags = tagsFor(existing.category);
  if (!validTags.includes(tag)) {
    return res.status(400).json({ error: `tag має бути одним з: ${validTags.join(", ")}` });
  }

  // Партнерський чат вручну позначено "Виплачено" — та сама подія, яку novaposhta.js уже
  // робить автоматично при синхронізації (payoutStatus: "paid" на щойно розрахованому
  // замовленні). Без цього тут — замовлення, за яке власник щойно розрахувався вручну,
  // назавжди лишається payoutStatus="pending" і тримає тег чату "заякореним" на собі через
  // фільтр siblingOrders (mostAdvancedPartnerTag, novaposhta.js): щойно НОВИЙ цикл того
  // самого дропера зробить крок ("Не відправлено" → "Відправлено"), стара вже сплачена
  // накладна знову переможе за рангом і відкотить тег назад на "Виплачено", хоча власник
  // щойно підтвердив саме її розрахунок і мав на увазі "далі хай забувається". Позначаємо
  // НАЙНОВІШЕ активне замовлення цього чату, що зараз на стадії "Очікує виплати" (delivered,
  // payoutStatus ще не paid) — саме воно і є тим, що власник щойно "закрив".
  if (tag === "Виплачено" && existing.category === "partner") {
    const dueOrder = await prisma.order.findFirst({
      where: { chatId: req.params.id, archived: false, status: "delivered", payoutStatus: { not: "paid" } },
      orderBy: { createdAt: "desc" },
    });
    if (dueOrder) await prisma.order.update({ where: { id: dueOrder.id }, data: { payoutStatus: "paid" } });
  }

  const chat = await prisma.chat.update({
    where: { id: req.params.id },
    // Старий aiNote описував ПОПЕРЕДНІЙ тег — після зміни тегу (вручну чи інакше) він або
    // втрачає сенс, або, гірше, суперечить новому тегу на вигляд (написи AI відображаються
    // поруч із самим тегом). Тег щойно змінили — вважаємо його правильним, доки не перевірять
    // заново.
    data: { tag, aiNote: null, aiMismatch: false },
  });
  res.json(chat);
});

module.exports = router;
