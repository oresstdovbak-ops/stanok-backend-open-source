const asyncRouter = require("../lib/asyncRouter");
const crypto = require("crypto");
const axios = require("axios");
const Anthropic = require("@anthropic-ai/sdk");
const prisma = require("../lib/prisma");
const { requireAuth, requireOwner } = require("../lib/auth");
const googleSheets = require("../services/googleSheets");
const { OLX_SCOPE, fetchOlxAccountIdentity } = require("../services/olx");
const { signIn: checkboxSignIn } = require("../services/checkbox");

const router = asyncRouter();

// checkbox — фіскалізація (ПРРО); liqpay/monobank/rozetkapay/novapay — онлайн-оплата
// замовлень клієнтом (СВІЙ мерчант-акаунт бізнесу, не платформний з routes/billing.js);
// rozetka/kasta/epicentr — маркетплейси, поки лише зберігають токен з кабінету продавця
// (повний імпорт замовлень — наступний етап, за зразком prom/olx).
const TYPES = [
  "instagram", "telegram", "prom", "olx", "novaposhta", "google_sheets", "website", "anthropic",
  "checkbox", "liqpay", "monobank", "rozetkapay", "novapay", "rozetka", "kasta", "epicentr",
  "adsai",
];

// Типи, для яких можна підключити КІЛЬКА акаунтів одночасно — той самий підхід, що вже
// давно працює для OLX: окремий рядок Integration на кожен акаунт (своя accountKey +
// Chat.integrationId), а не один "default" на весь бізнес. Instagram/Telegram/Prom —
// реальні канали продажів/переписки, де власник може вести кілька сторінок/ботів/крамниць;
// Rozetka/Kasta/Епіцентр — поки лише токен кабінету продавця (без активного імпорту), але
// власник так само може мати кілька кабінетів на одному маркетплейсі.
const MULTI_ACCOUNT_TYPES = new Set(["olx", "instagram", "telegram", "prom", "rozetka", "kasta", "epicentr"]);

// Останні 4 символи ключа — досить, щоб власник впізнав "той самий ключ", не показуючи
// сам секрет повторно (той самий підхід, що й "картка закінчується на 4242").
function maskApiKey(key) {
  if (!key || key.length < 8) return null;
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

// Людська назва рядка Integration у списку акаунтів (мультиакаунт) — власна label, якщо
// власник її задав (Prom/Rozetka/Kasta/Епіцентр — форма підключення просить назву), інакше
// розумний фолбек із того, що реально знаємо про акаунт.
function accountLabel(row) {
  if (row.label) return row.label;
  const cred = row.credentials || {};
  if (row.type === "instagram") return cred.username ? `@${cred.username}` : "Instagram акаунт";
  if (row.type === "telegram") return cred.botUsername ? `@${cred.botUsername}` : "Telegram-бот";
  if (row.type === "prom") return "Prom-магазин";
  if (row.type === "rozetka") return "Rozetka-кабінет";
  if (row.type === "kasta") return "Kasta-кабінет";
  if (row.type === "epicentr") return "Епіцентр-кабінет";
  return row.type;
}

// Неконфіденційні поля кожного акаунту для списку "Інтеграції" (те, що раніше показувалось
// лише для одноакаунтного instagram/prom напряму в GET / нижче).
function accountExtra(row) {
  const cred = row.credentials || {};
  if (row.type === "instagram") return { username: cred.username || null, profilePictureUrl: cred.profilePictureUrl || null };
  if (row.type === "telegram") return { botUsername: cred.botUsername || null };
  if (row.type === "prom" && cred.apiKey) return { maskedKey: maskApiKey(cred.apiKey) };
  if (["rozetka", "kasta", "epicentr"].includes(row.type) && cred.token) return { maskedKey: maskApiKey(cred.token) };
  return {};
}

// Визначає, у який accountKey зберегти нове підключення мультиакаунтного типу: якщо вже
// існує рядок (будь-який, включно зі старим "default") з ТАКОЮ Ж зовнішньою ідентичністю
// (igUserId/botId/відбиток ключа) — оновлюємо його на місці, а не плодимо дублікат (той
// самий власник просто заново авторизувався/вставив той самий токен). Якщо такого нема —
// це або перше підключення цього типу для бізнесу (лишаємо "default", як і завжди раніше —
// нуль змін поведінки для вже наявних одноакаунтних бізнесів), або справді ДОДАТКОВИЙ
// акаунт (ключ = сама зовнішня ідентичність, як у OLX з externalId).
async function resolveAccountKey(businessId, type, identityField, identityValue) {
  const rows = await prisma.integration.findMany({ where: { businessId, type } });
  const sameIdentity = rows.find((r) => r.credentials?.[identityField] === identityValue);
  if (sameIdentity) return sameIdentity.accountKey;
  // Рядок(и) БЕЗ збереженої ідентичності — підключення, зроблене ДО того, як цей тип став
  // мультиакаунтним (тоді identityField ще ніде не зберігався). Якщо такий рядок РІВНО один —
  // це той самий (єдиний можливий раніше) акаунт, що просто перепідключається чи оновлює
  // токен — оновлюємо його на місці (заразом і заводимо йому ідентичність), а не плодимо
  // дублікат. Якщо їх кілька одразу (не мало б статись — ідентичність з'явилась одночасно з
  // мультиакаунтом для цього типу) — безпечніший бік помилки: трактуємо як новий акаунт нижче.
  const legacyRows = rows.filter((r) => r.credentials && r.credentials[identityField] == null);
  if (legacyRows.length === 1) return legacyRows[0].accountKey;
  if (rows.length === 0) return "default";
  return identityValue;
}

// AdsAI — закрита бета, свідомо не для всіх бізнесів платформи одразу (не протестовано на
// реальних клієнтах, тільки на власному акаунті власника). Той самий підхід, що ADMIN_EMAIL
// для "перевіреного бізнеса" (routes/platformAdmin.js) — allowlist поштою через env, без
// нової колонки в базі заради одного тестового акаунту. Коли фіча вийде з бети — прибрати
// це обмеження й TYPES.filter нижче, більше нічого міняти не треба.
const ADSAI_BETA_EMAILS = new Set(
  (process.env.ADSAI_BETA_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
);
async function adsaiBetaAllowed(businessId) {
  if (ADSAI_BETA_EMAILS.size === 0) return false;
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { email: true } });
  // email тепер необов'язковий (реєстрація приймає й телефон/Telegram) — без business?.email
  // тут падало б з TypeError для будь-якого власника без пошти.
  return Boolean(business?.email && ADSAI_BETA_EMAILS.has(business.email.toLowerCase()));
}

const IG_APP_ID = process.env.INSTAGRAM_APP_ID;
const IG_APP_SECRET = process.env.INSTAGRAM_APP_SECRET;
const IG_REDIRECT_URI = process.env.INSTAGRAM_REDIRECT_URI;
const OLX_CLIENT_ID = process.env.OLX_CLIENT_ID;
const OLX_CLIENT_SECRET = process.env.OLX_CLIENT_SECRET;
const OLX_REDIRECT_URI = process.env.OLX_REDIRECT_URI;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:4000";

// FRONTEND_URL зазвичай вказує на локальний dev-сервер (desktop-застосунок) — публічний
// бекенд на Render фізично не може дотягнутись туди звідусіль (стара/інша мережа тощо), тож
// сліпий redirect() інколи лишає власника на порожній "не вдалось завантажити сторінку"
// замість підтвердження. Ця сторінка показує результат одразу (не залежить від того,
// вдасться редірект чи ні) і паралельно пробує сама повернути в CRM через JS.
function renderOAuthResult(res, { ok, redirectQuery, title, message }) {
  res.type("html").send(`<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 80px auto; padding: 0 20px; line-height: 1.6; color: #1a1a1a; text-align: center; }
    .icon { font-size: 40px; margin-bottom: 12px; }
    a.btn { display: inline-block; margin-top: 18px; padding: 10px 20px; background: ${ok ? "#1a73e8" : "#888"}; color: #fff; border-radius: 8px; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="icon">${ok ? "✅" : "⚠️"}</div>
  <h1>${title}</h1>
  <p>${message}</p>
  <a class="btn" href="${FRONTEND_URL}/?${redirectQuery}">Повернутись у CRM</a>
  <script>
    // Найкращий випадок — сама автоматично повертає в застосунок; якщо адреса недоступна,
    // текст і кнопка вище вже показані, нічого не втрачено.
    setTimeout(function () { window.location.replace(${JSON.stringify(`${FRONTEND_URL}/?${redirectQuery}`)}); }, 600);
  </script>
</body>
</html>`);
}

// GET /api/integrations — статус усіх підключень для екрану "Інтеграції". OLX — єдиний тип
// з можливими КІЛЬКОМА рядками (мультиакаунт, до 30 акаунтів на бізнес) — для нього замість
// одного набору полів повертаємо ще й "accounts": [{ id, label, connected }] по кожному
// підключеному акаунту; сам верхній запис type:"olx".connected — true, якщо є хоч один.
router.get("/", requireAuth, requireOwner, async (req, res) => {
  const rows = await prisma.integration.findMany({ where: { businessId: req.businessId } });
  // byType бере ОСТАННІЙ рядок кожного типу — для одноакаунтних типів рядок завжди один,
  // тож це безпечно; для мультиакаунтних типів це поле нижче ігнорується (рахуємо accounts).
  const byType = Object.fromEntries(rows.map((r) => [r.type, r]));

  // "adsai" — закрита бета: для бізнесів поза allowlist рядок узагалі не потрапляє у
  // відповідь, тож фронт (App.jsx) його й не малює — не просто "не підключено", а невидимий.
  const showAdsai = await adsaiBetaAllowed(req.businessId);
  const visibleTypes = TYPES.filter((t) => t !== "adsai" || showAdsai);

  const result = visibleTypes.map((type) => {
    if (MULTI_ACCOUNT_TYPES.has(type)) {
      const accounts = rows.filter((r) => r.type === type && r.connected);
      return {
        type,
        connected: accounts.length > 0,
        accounts: accounts.map((a) => ({ id: a.id, label: accountLabel(a), connected: a.connected, ...accountExtra(a) })),
      };
    }
    const cred = byType[type]?.credentials;
    return {
      type,
      connected: byType[type]?.connected || false,
      // credentials навмисно не повертаємо на фронт — лише неконфіденційні поля для показу.
      // Виняток — website: publicKey/toggles там навмисно НЕ секрет (див. коментар у schema.prisma).
      senderCityName: cred?.senderCityName || null,
      senderWarehouseDescription: cred?.senderWarehouseDescription || null,
      ...(type === "anthropic" && cred?.apiKey ? { maskedKey: maskApiKey(cred.apiKey) } : {}),
      ...(type === "checkbox" && cred?.licenseKey ? { maskedKey: maskApiKey(cred.licenseKey) } : {}),
      ...(["liqpay", "rozetkapay"].includes(type) && cred?.publicKey ? { maskedKey: maskApiKey(cred.publicKey) } : {}),
      ...(["monobank", "novapay"].includes(type) && cred?.token
        ? { maskedKey: maskApiKey(cred.token) }
        : {}),
      ...(type === "website" && cred?.publicKey
        ? {
            pixelUrl: `${BACKEND_URL}/webhooks/website/pixel.js?id=${cred.publicKey}`,
            trackUrl: `${BACKEND_URL}/webhooks/website/${cred.publicKey}/track`,
            captureOrders: Boolean(cred.captureOrders),
            captureChats: Boolean(cred.captureChats),
            captureAnalytics: Boolean(cred.captureAnalytics),
          }
        : {}),
      // adsai: apiKey показуємо ПОВНІСТЮ (не маскований, як anthropic/checkbox) — власник
      // має буквально скопіювати його в AdsAI при підключенні з того боку, замаскований
      // рядок був би марним. Той самий несекретний-для-власника підхід, що publicKey вище:
      // компрометація рівнозначна тому, хто вже має доступ до самого CRM-акаунту.
      ...(type === "adsai" && cred?.apiKey
        ? {
            apiKey: cred.apiKey,
            readApiUrl: `${BACKEND_URL}/api/adsai`,
          }
        : {}),
    };
  });
  res.json(result);
});

// POST /api/integrations/:type/connect  { credentials: {...} }
// Приклади credentials:
//  telegram   -> { botToken: "123:ABC" }
//  prom       -> { apiKey: "19efbdc8..." } — з my.prom.ua кабінету, Налаштування -> Управління API-токенами
//  instagram  -> { pageAccessToken: "...", igAccountId: "..." }
//  novaposhta -> { apiKey: "..." }
//  anthropic  -> { apiKey: "sk-ant-..." } — власний ключ бізнесу з console.anthropic.com,
//                 рахунок за Jarvis іде НАПРЯМУ туди, не на спільний ключ власника платформи
//                 (lib/anthropicKey.js). Без підключення — AI-функції йдуть через безкоштовний
//                 Groq/Mistral (DUM-E), ніколи не торкаючись спільного/чужого балансу.
router.post("/:type/connect", requireAuth, requireOwner, async (req, res) => {
  const { type } = req.params;
  if (!TYPES.includes(type)) return res.status(400).json({ error: "Невідомий тип інтеграції" });
  // OLX — мультиакаунт (кожен акаунт свій рядок Integration з окремим accountKey), не
  // одноакаунтний upsert-шлях нижче: підключення йде тільки через OAuth-кнопку
  // "Підключити OLX" (GET /olx/connect-url -> /olx/callback), не сюди.
  if (type === "olx") {
    return res.status(400).json({ error: "OLX підключається кнопкою «Підключити OLX», а не напряму" });
  }
  if (type === "instagram") {
    return res.status(400).json({ error: "Instagram підключається кнопкою «Підключити Instagram», а не напряму" });
  }
  // Захист на бекенді, не лише приховування рядка на фронті (GET / вище) — навіть якщо хтось
  // прямо піде в API, поза allowlist підключити "adsai" не вийде.
  if (type === "adsai" && !(await adsaiBetaAllowed(req.businessId))) {
    return res.status(403).json({ error: "AdsAI ще в закритій беті" });
  }

  // Ключ Anthropic перевіряємо ОДРАЗУ живим (дешевим) запитом — інакше власник дізнається
  // про друкарську помилку в ключі лише пізніше, коли Jarvis раптом мовчки почне падати чи
  // деградувати до DUM-E, і незрозуміло чому. Тут — миттєва зрозуміла відповідь.
  if (type === "anthropic") {
    const apiKey = (req.body.credentials?.apiKey || "").trim();
    if (!apiKey.startsWith("sk-ant-")) {
      return res.status(400).json({ error: "Це не схоже на ключ Anthropic — він має починатись з \"sk-ant-\". Візьми його на console.anthropic.com → Settings → API Keys." });
    }
    try {
      await new Anthropic({ apiKey, timeout: 15000 }).messages.create({
        model: "claude-opus-4-8",
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      });
    } catch (err) {
      const detail = err?.error?.error?.message || err?.message || "";
      return res.status(400).json({ error: `Anthropic не прийняв цей ключ: ${detail || "перевір, що він дійсний і на балансі є кредити"}` });
    }
    const integration = await prisma.integration.upsert({
      where: { businessId_type_accountKey: { businessId: req.businessId, type: "anthropic", accountKey: "default" } },
      update: { connected: true, credentials: { apiKey } },
      create: { businessId: req.businessId, type: "anthropic", connected: true, credentials: { apiKey } },
    });
    return res.json({ type: integration.type, connected: integration.connected, maskedKey: maskApiKey(apiKey) });
  }

  // Checkbox — перевіряємо ліцензійний ключ+pin ОДРАЗУ живим входом касира: інакше власник
  // дізнався б про друкарську помилку лише в момент "Створити чек" на реальному замовленні.
  // Той самий підхід, що вище для anthropic.
  if (type === "checkbox") {
    const licenseKey = (req.body.credentials?.licenseKey || "").trim();
    const pinCode = (req.body.credentials?.pinCode || "").trim();
    if (!licenseKey || !pinCode) {
      return res.status(400).json({ error: "Потрібні ліцензійний ключ каси і pin-код касира — обидва є в кабінеті Checkbox" });
    }
    try {
      await checkboxSignIn(licenseKey, pinCode);
    } catch (err) {
      const detail = err.response?.data?.message || err.message;
      return res.status(400).json({ error: `Checkbox не прийняв ці дані: ${detail || "перевір ліцензійний ключ і pin-код"}` });
    }
    const integration = await prisma.integration.upsert({
      where: { businessId_type_accountKey: { businessId: req.businessId, type: "checkbox", accountKey: "default" } },
      update: { connected: true, credentials: { licenseKey, pinCode } },
      create: { businessId: req.businessId, type: "checkbox", connected: true, credentials: { licenseKey, pinCode } },
    });
    return res.json({ type: integration.type, connected: integration.connected, maskedKey: maskApiKey(licenseKey) });
  }

  // Telegram-вебхук раніше приймав будь-який POST на передбачуваний URL
  // (/webhooks/telegram/<businessId>) без жодної перевірки, що це справді Telegram —
  // хтось, хто вгадав/дізнався businessId, міг підкинути фальшиві повідомлення в чужий
  // CRM. secret_token — офіційний механізм Telegram саме для цього: генеруємо один раз
  // при підключенні, віддаємо Telegram через setWebhook, і звіряємо на кожному вхідному
  // запиті (webhooks/telegram.js) з заголовком X-Telegram-Bot-Api-Secret-Token.
  const credentials = { ...(req.body.credentials || {}) };
  if (type === "telegram") {
    credentials.webhookSecret = crypto.randomBytes(24).toString("hex");
    // getMe підтверджує ОДРАЗУ живим запитом, що токен реальний (той самий підхід, що вище
    // для anthropic/checkbox) — і заразом дає стабільну ідентичність бота (botId), потрібну
    // нижче для мультиакаунта: підключення ТОГО САМОГО бота знову оновлює його рядок, а не
    // плодить дублікат; інший бот — це вже інший акаунт.
    const botToken = (req.body.credentials?.botToken || "").trim();
    if (!botToken) {
      return res.status(400).json({ error: "Потрібен токен бота — його видає @BotFather" });
    }
    try {
      const { data } = await axios.get(`https://api.telegram.org/bot${botToken}/getMe`, { timeout: 15000 });
      if (!data.ok) throw new Error("not ok");
      credentials.botId = String(data.result.id);
      credentials.botUsername = data.result.username;
    } catch (err) {
      return res.status(400).json({ error: "Telegram не прийняв цей токен бота — перевір, що він правильний і бот не видалений." });
    }
  }
  // feedToken захищає публічний YML-фід (routes/products.js GET /prom-feed/:businessId) —
  // без нього знання businessId (не секрет — видно в багатьох інших URL) давало б доступ
  // до чужого каталогу товарів. Генерується заново при кожному (пере)підключенні, як
  // webhookSecret для Telegram вище.
  if (type === "prom") {
    credentials.feedToken = crypto.randomBytes(16).toString("hex");
    // Відбиток самого apiKey (не сам ключ!) — стабільна ідентичність цього Prom-кабінету
    // для resolveAccountKey нижче, без окремого API-виклику "хто я" (у Prom його зручного
    // варіанту немає): той самий ключ завжди дає той самий відбиток.
    const apiKey = (req.body.credentials?.apiKey || "").trim();
    credentials.apiKeyFingerprint = apiKey ? crypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 24) : null;
  }
  // Rozetka/Kasta/Епіцентр — поки лише токен кабінету продавця (без живої перевірки, як
  // anthropic/checkbox, — API цих кабінетів тут ще не підключено). Відбиток токена — та сама
  // ідентичність для resolveAccountKey, що apiKeyFingerprint у Prom вище.
  if (["rozetka", "kasta", "epicentr"].includes(type)) {
    const token = (req.body.credentials?.token || "").trim();
    credentials.tokenFingerprint = token ? crypto.createHash("sha256").update(token).digest("hex").slice(0, 24) : null;
  }
  // website: publicKey — довгоживучий ідентифікатор, вшитий у піксель-скрипт на сайті
  // партнера. На відміну від webhookSecret/feedToken вище, НЕ перегенеровується при
  // повторному підключенні — інакше вже вставлений на сайті партнера скрипт миттю зламався б.
  if (type === "website") {
    const existing = await prisma.integration.findUnique({
      where: { businessId_type_accountKey: { businessId: req.businessId, type: "website", accountKey: "default" } },
    });
    credentials.publicKey = existing?.credentials?.publicKey || crypto.randomBytes(16).toString("hex");
    credentials.captureOrders = existing?.credentials?.captureOrders ?? false;
    credentials.captureChats = existing?.credentials?.captureChats ?? false;
    credentials.captureAnalytics = existing?.credentials?.captureAnalytics ?? false;
  }
  // adsai — двостороннє підключення до окремого продукту AdsAI (Fable 5 сам веде рекламу):
  // ОДИН ключ обслуговує обидва напрямки — CRM шле ним оплачені замовлення в AdsAI
  // (services/adsaiClient.js), і AdsAI цим самим ключем читає /api/adsai/* (routes/adsaiRead.js).
  // Як publicKey вище — не перегенеровується при повторному підключенні, бо власник уже міг
  // встановити цей ключ у AdsAI; перегенерація мовчки розірвала б з'єднання з того боку.
  if (type === "adsai") {
    const existing = await prisma.integration.findUnique({
      where: { businessId_type_accountKey: { businessId: req.businessId, type: "adsai", accountKey: "default" } },
    });
    credentials.apiKey = existing?.credentials?.apiKey || crypto.randomBytes(24).toString("hex");
  }

  // Мультиакаунтні типи (крім OLX/Instagram — у них власний OAuth-шлях, не цей роут):
  // accountKey визначаємо за стабільною ідентичністю підключення (resolveAccountKey вище),
  // а не завжди "default" — та сама ідентичність оновлює вже існуючий рядок на місці, інша
  // (чи перше підключення) — новий рядок/акаунт. Одноакаунтні типи й далі завжди "default".
  const IDENTITY_FIELD = { telegram: "botId", prom: "apiKeyFingerprint", rozetka: "tokenFingerprint", kasta: "tokenFingerprint", epicentr: "tokenFingerprint" };
  let accountKey = "default";
  if (IDENTITY_FIELD[type] && credentials[IDENTITY_FIELD[type]]) {
    accountKey = await resolveAccountKey(req.businessId, type, IDENTITY_FIELD[type], credentials[IDENTITY_FIELD[type]]);
  }
  const label = (req.body.label || "").trim() || null;

  const integration = await prisma.integration.upsert({
    where: { businessId_type_accountKey: { businessId: req.businessId, type, accountKey } },
    update: { connected: true, credentials, ...(label ? { label } : {}) },
    create: { businessId: req.businessId, type, accountKey, connected: true, credentials, label },
  });

  // Для Telegram одразу реєструємо персональний webhook ЦЬОГО акаунту (бота), щоб оновлення
  // від саме цього бота потрапляли саме в нього, а не в чужий/інший акаунт того ж бізнесу.
  // accountKey у самому URL — так вебхук сам собою розрізняє ботів одного бізнесу, без
  // додаткового звернення до БД, щоб зрозуміти "чий це секрет" (webhooks/telegram.js).
  const botToken = req.body.credentials?.botToken;
  if (type === "telegram" && botToken) {
    try {
      await axios.get(`https://api.telegram.org/bot${botToken}/setWebhook`, {
        params: {
          url: `${BACKEND_URL}/webhooks/telegram/${req.businessId}/${accountKey}`,
          allowed_updates: JSON.stringify(["message", "business_connection", "business_message", "edited_business_message"]),
          secret_token: credentials.webhookSecret,
        },
        timeout: 15000,
      });
    } catch (err) {
      console.error("Telegram setWebhook error:", err.response?.data || err.message);
    }
  }

  res.json({ type: integration.type, connected: integration.connected, accountKey, label: accountLabel(integration) });
});

// GET /api/integrations/instagram/connect-url — посилання для кнопки "Підключити Instagram"
// на дашборді. Будь-який підприємець просто переходить за ним і логіниться своїм IG-акаунтом.
// businessId передається через OAuth "state", щоб callback (без JWT) знав, кому зберегти токен.
router.get("/instagram/connect-url", requireAuth, requireOwner, (req, res) => {
  if (!IG_APP_ID || !IG_REDIRECT_URI) {
    return res
      .status(500)
      .json({ error: "INSTAGRAM_APP_ID / INSTAGRAM_REDIRECT_URI не налаштовані в .env" });
  }
  const scope = "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments";
  const url =
    `https://www.instagram.com/oauth/authorize` +
    `?client_id=${IG_APP_ID}` +
    `&redirect_uri=${encodeURIComponent(IG_REDIRECT_URI)}` +
    `&response_type=code` +
    `&scope=${encodeURIComponent(scope)}` +
    `&state=${encodeURIComponent(req.businessId)}`;
  res.json({ url });
});

// GET /api/integrations/instagram/callback — сюди Instagram повертає користувача після того,
// як він підтвердив дозволи. Міняємо одноразовий code на довгостроковий токен і зберігаємо його.
// Публічний роут (Meta не шле JWT) — власника визначаємо через параметр state.
router.get("/instagram/callback", async (req, res) => {
  const { code, error, state } = req.query;
  const businessId = state;
  if (error || !code || !businessId) {
    return res.redirect(`${FRONTEND_URL}/?instagram=error`);
  }

  try {
    const form = new URLSearchParams();
    form.append("client_id", IG_APP_ID);
    form.append("client_secret", IG_APP_SECRET);
    form.append("grant_type", "authorization_code");
    form.append("redirect_uri", IG_REDIRECT_URI);
    form.append("code", code);

    // user_id у Instagram — 17-значне число, більше за Number.MAX_SAFE_INTEGER:
    // якщо дати axios/JS розпарсити його як звичайний JSON number, останні цифри
    // спотворюються через похибку double. Тому парсимо відповідь як текст і
    // витягуємо user_id регуляркою, зберігаючи точні цифри рядком.
    //
    // Кожен з трьох кроків обміну токена — В ОКРЕМОМУ try/catch, що тегує номер кроку в
    // повідомленні помилки: раніше всі три ділили один try/catch, і лог показував лише сире
    // тіло помилки Meta (напр. "Unsupported request - method type: get", IGApiException
    // code 100) без жодної вказівки, ЯКИЙ САМЕ запит її спричинив — живий випадок від
    // власника (друге підключення Instagram), досі незрозуміла причина навіть після першої
    // спроби додати логування (виявилось: токен був присутній на кожному кроці, перевірки
    // на "порожній токен" не спрацювали — сама Meta відхиляла добре сформований запит).
    let rawBody, shortToken, igUserId;
    try {
      const shortLived = await axios.post("https://api.instagram.com/oauth/access_token", form, {
        transformResponse: [(data) => data],
        timeout: 20000,
      });
      rawBody = shortLived.data;
      shortToken = JSON.parse(rawBody).access_token;
      if (!shortToken) throw new Error(`не повернув access_token: ${rawBody}`);
      const igUserIdMatch = rawBody.match(/"user_id"\s*:\s*(\d+)/);
      igUserId = igUserIdMatch ? igUserIdMatch[1] : null;
    } catch (err) {
      err.igStep = 1;
      throw err;
    }

    let longLived;
    try {
      // Короткочасний токен (1 год) міняємо на довгостроковий (60 днів)
      longLived = await axios.get("https://graph.instagram.com/access_token", {
        params: {
          grant_type: "ig_exchange_token",
          client_secret: IG_APP_SECRET,
          access_token: shortToken,
        },
        timeout: 20000,
      });
      if (!longLived.data?.access_token) throw new Error(`не повернув access_token: ${JSON.stringify(longLived.data)}`);
    } catch (err) {
      err.igStep = 2;
      throw err;
    }

    let profile;
    try {
      // Тягнемо username/фото — показуємо на дашборді, який саме акаунт підключено
      profile = await axios.get("https://graph.instagram.com/v21.0/me", {
        params: { fields: "username,profile_picture_url", access_token: longLived.data.access_token },
        timeout: 20000,
      });
    } catch (err) {
      err.igStep = 3;
      throw err;
    }

    const credentials = {
      pageAccessToken: longLived.data.access_token,
      igUserId,
      username: profile.data.username,
      profilePictureUrl: profile.data.profile_picture_url,
    };

    // Мультиакаунт: той самий igUserId, що вже підключений (навіть під старим "default") —
    // оновлює свій рядок на місці (переавторизація/оновлений токен), інший igUserId — це
    // справді ДРУГИЙ Instagram-акаунт, дістає власний рядок. Той самий підхід, що OLX
    // (externalId з /users/me) і Telegram (botId) нижче/вище.
    const accountKey = await resolveAccountKey(businessId, "instagram", "igUserId", igUserId);

    await prisma.integration.upsert({
      where: { businessId_type_accountKey: { businessId, type: "instagram", accountKey } },
      update: { connected: true, credentials, label: profile.data.username },
      create: { businessId, type: "instagram", accountKey, connected: true, credentials, label: profile.data.username },
    });

    res.redirect(`${FRONTEND_URL}/?instagram=connected`);
  } catch (err) {
    const metaError = err.response?.data?.error;
    console.error(
      `Instagram OAuth callback error (крок ${err.igStep || "?"}):`,
      err.response?.data || err.message
    );
    // Meta App у режимі Development дозволяє OAuth лише акаунтам, явно доданим як Instagram
    // Tester (App roles в кабінеті Meta for Developers), поки застосунок не пройшов App
    // Review — той самий необ'єктивний код/повідомлення Meta для ЦІЄЇ конкретної причини й
    // для купи інших (немає окремого коду саме "не tester"), тому лише здогад за формою
    // помилки — але дуже правдоподібний (живий випадок 2026-08-24, підтверджено в кабінеті
    // Meta: третій акаунт справді був відсутній у списку тестувальників). Окремий query-
    // параметр — фронт (App.jsx) показує чіткіше пояснення замість загального "спробуй ще раз".
    const looksLikeTesterGate = metaError?.code === 100 && /unsupported request/i.test(metaError?.message || "");
    res.redirect(`${FRONTEND_URL}/?instagram=${looksLikeTesterGate ? "error_not_tester" : "error"}`);
  }
});

// GET /api/integrations/olx/connect-url — кнопка "Підключити OLX". OLX_CLIENT_ID/SECRET —
// один на весь застосунок (видає OLX поштою після заявки на developer.olx.ua), а не за
// бізнес — кожен власник CRM проходить свій власний OAuth-логін нижче, так само як Instagram.
router.get("/olx/connect-url", requireAuth, requireOwner, (req, res) => {
  if (!OLX_CLIENT_ID || !OLX_REDIRECT_URI) {
    return res.status(500).json({ error: "OLX_CLIENT_ID / OLX_REDIRECT_URI не налаштовані в .env" });
  }
  const url =
    `https://www.olx.ua/oauth/authorize/` +
    `?client_id=${OLX_CLIENT_ID}` +
    `&response_type=code` +
    `&scope=${encodeURIComponent(OLX_SCOPE)}` +
    `&redirect_uri=${encodeURIComponent(OLX_REDIRECT_URI)}` +
    `&state=${encodeURIComponent(req.businessId)}`;
  res.json({ url });
});

// Мультиакаунт OLX — чому НЕМА автоматичного "тихого виходу" перед підключенням додаткового
// акаунту (попри кілька спроб: попап+таймер, попап+iframe-секундомір, ця ж сторінка з
// iframe-логаутом). Живою перевіркою (реальна залогінена сесія, справжній client_id)
// встановлено КОРІНЬ причини — не наша навігація/таймінг, а сама поведінка
// https://www.olx.ua/oauth/authorize/ на боці OLX: коли користувач НЕ залогінений, цей
// ендпоінт веде НЕ на форму логіну, прив'язану до нашого OAuth-запиту, а на ЗВИЧАЙНИЙ
// внутрішній логін OLX (інший client_id — 309lsgh0..., інший redirect_uri — www.olx.ua/d/uk/
// callback/, наші параметри client_id/redirect_uri/state ПОВНІСТЮ губляться). Після такого
// логіну людина опиняється на звичайному сайті OLX, а не назад у нашому потоці підключення.
// Саме тому ПЕРШЕ підключення завжди працювало без проблем (власник зазвичай уже залогінений
// в OLX з побуту — сесія існує, /oauth/authorize/ одразу показує наш екран згоди, не чіпаючи
// їхній внутрішній логін), а спроба залогінитись у ДРУГИЙ акаунт НАПРЯМУ через наш authorize-
// URL — ні. Обхідних шляхів з нашого боку (iframe для logout не передає cross-site куку —
// теж перевірено живим тестом; popup ламався по-іншому) не знайдено. Робочий шлях — власник
// спершу logs in на www.olx.ua САМ (звичайний сайт, не наш authorize URL), а вже ПОТІМ тисне
// "Підключити ще один акаунт" у CRM — на той момент сесія вже існує, і authorize URL працює
// коректно (той самий шлях, що вже надійно працює для першого акаунту).

// GET /api/integrations/olx/callback — публічний роут (OLX не шле JWT), businessId їде
// через OAuth "state", як в Instagram-колбеку вище. Мультиакаунт: власник може пройти цей
// OAuth-логін ще раз (кнопка "Підключити ще один акаунт" на фронті) для КОЖНОГО зі своїх
// OLX-акаунтів (до 30) — кожен проходить свій власний вхід на olx.ua, бо це в OLX різні
// облікові записи з різними паролями, обійти це неможливо (обмеження самого OLX, не наше).
// Розрізняємо акаунти по accountKey = id з GET /users/me: повторний логін ТИМ САМИМ акаунтом
// (напр. після відключення) оновлює його рядок, а не плодить дублі.
router.get("/olx/callback", async (req, res) => {
  const { code, error, state } = req.query;
  const businessId = state;
  if (error || !code || !businessId) {
    return renderOAuthResult(res, {
      ok: false,
      redirectQuery: "olx=error",
      title: "Не вдалось підключити OLX",
      message: "OLX не повернув потрібні дані. Спробуй ще раз через кнопку «Підключити OLX» у CRM.",
    });
  }

  try {
    const { data } = await axios.post(
      "https://www.olx.ua/api/open/oauth/token",
      {
        grant_type: "authorization_code",
        client_id: OLX_CLIENT_ID,
        client_secret: OLX_CLIENT_SECRET,
        code,
        scope: OLX_SCOPE,
        redirect_uri: OLX_REDIRECT_URI,
      },
      { timeout: 20000 }
    );

    const credentials = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };

    const { externalId, label } = await fetchOlxAccountIdentity(data.access_token);

    await prisma.integration.upsert({
      where: { businessId_type_accountKey: { businessId, type: "olx", accountKey: externalId } },
      update: { connected: true, credentials, label },
      create: { businessId, type: "olx", accountKey: externalId, label, connected: true, credentials },
    });

    renderOAuthResult(res, {
      ok: true,
      redirectQuery: "olx=connected",
      title: "OLX підключено",
      message: `Готово! Акаунт «${label}» підключено. Можеш повернутись у CRM.`,
    });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error("OLX OAuth callback error:", detail);
    renderOAuthResult(res, {
      ok: false,
      redirectQuery: "olx=error",
      title: "Не вдалось підключити OLX",
      // Тимчасово показуємо сирий текст помилки від OLX — приватний інструмент лише для
      // власника, не публічний продукт, тож зручніше побачити причину одразу тут, ніж
      // копатись у логах Render (доступу до яких у Claude Code немає).
      message: `Сталась помилка під час обміну кодом на токен: <code style="font-size:12px;word-break:break-all;">${typeof detail === "string" ? detail : JSON.stringify(detail)}</code>`,
    });
  }
});

// POST /api/integrations/:type/accounts/:id/disconnect — відключити КОНКРЕТНИЙ акаунт
// мультиакаунтного типу (olx/instagram/telegram/prom/rozetka/kasta/epicentr). На відміну
// від generic /:type/disconnect (одноакаунтні типи, лишає рядок із connected:false про
// запас), тут рядок видаляється повністю — інакше список акаунтів назавжди захаращувався б
// відключеними. Чати, заведені цим акаунтом, лишаються в історії: Chat.integrationId просто
// стає null (onDelete: SetNull, schema.prisma), мітка "(акаунт)" у списку чатів після цього
// не показується, але сама переписка нікуди не зникає.
router.post("/:type/accounts/:id/disconnect", requireAuth, requireOwner, async (req, res) => {
  const { type } = req.params;
  if (!MULTI_ACCOUNT_TYPES.has(type)) return res.status(400).json({ error: "Цей тип не підтримує кілька акаунтів" });

  const integration = await prisma.integration.findFirst({
    where: { id: req.params.id, businessId: req.businessId, type },
  });
  if (!integration) return res.status(404).json({ error: "Акаунт не знайдено" });

  // Telegram: прибираємо вебхук на боці Telegram ПЕРЕД видаленням рядка — інакше Telegram і
  // далі шле апдейти на URL, якого вже нема кому обробити (акаунт видалено з БД), замість
  // чіткого "бот відключений".
  if (type === "telegram" && integration.credentials?.botToken) {
    await axios
      .get(`https://api.telegram.org/bot${integration.credentials.botToken}/deleteWebhook`, { timeout: 15000 })
      .catch(() => {});
  }

  await prisma.integration.delete({ where: { id: integration.id } });
  res.status(204).end();
});

// GET /api/integrations/google/connect-url — посилання для кнопки "Google Sheets" в
// Налаштуваннях → Автозвіт. Той самий підхід, що й Instagram вище: businessId їде через
// OAuth "state", бо callback не має JWT.
router.get("/google/connect-url", requireAuth, requireOwner, (req, res) => {
  if (!googleSheets.isConfigured()) {
    return res.status(500).json({ error: "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET не налаштовані в .env" });
  }
  res.json({ url: googleSheets.getAuthUrl(req.businessId) });
});

// GET /api/integrations/google/callback — сюди Google повертає власника після згоди.
// Міняємо одноразовий code на access/refresh токени, створюємо нову таблицю для звіту й
// одразу вмикаємо autoReportMode "sheets". Публічний роут (Google не шле JWT) — власника
// визначаємо через state.
router.get("/google/callback", async (req, res) => {
  const { code, error, state } = req.query;
  const businessId = state;
  if (error || !code || !businessId) {
    return res.redirect(`${FRONTEND_URL}/?google=error`);
  }

  try {
    const business = await prisma.business.findUnique({ where: { id: businessId } });
    if (!business) throw new Error("Бізнес не знайдено");

    const tokens = await googleSheets.exchangeCodeForTokens(code);
    const sheet = await googleSheets.createReportSpreadsheet(tokens.access_token, `${business.name} — звіт`);

    await prisma.integration.upsert({
      where: { businessId_type_accountKey: { businessId, type: "google_sheets", accountKey: "default" } },
      update: {
        connected: true,
        credentials: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: Date.now() + tokens.expires_in * 1000,
          spreadsheetId: sheet.spreadsheetId,
          spreadsheetUrl: sheet.url,
        },
      },
      create: {
        businessId,
        type: "google_sheets",
        connected: true,
        credentials: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: Date.now() + tokens.expires_in * 1000,
          spreadsheetId: sheet.spreadsheetId,
          spreadsheetUrl: sheet.url,
        },
      },
    });
    await prisma.business.update({ where: { id: businessId }, data: { autoReportMode: "sheets" } });

    res.redirect(`${FRONTEND_URL}/?google=connected`);
  } catch (err) {
    console.error("Google OAuth callback error:", err.response?.data || err.message);
    res.redirect(`${FRONTEND_URL}/?google=error`);
  }
});

// Meta вимагає ці два URL при налаштуванні Instagram business login, навіть якщо застосунок
// їх активно не використовує.
router.post("/instagram/deauthorize", (req, res) => res.sendStatus(200));

router.post("/instagram/data-deletion", (req, res) => {
  try {
    const [encodedSig, payload] = req.body.signed_request.split(".");
    const b64 = (s) => s.replace(/-/g, "+").replace(/_/g, "/");
    const sig = Buffer.from(b64(encodedSig), "base64");
    const expectedSig = crypto.createHmac("sha256", IG_APP_SECRET).update(payload).digest();
    if (!crypto.timingSafeEqual(sig, expectedSig)) throw new Error("Невірний підпис");

    const data = JSON.parse(Buffer.from(b64(payload), "base64").toString());
    const confirmationCode = String(data.user_id || "unknown");
    // MVP не зберігає нічого, крім самого листування в базі власника бізнесу —
    // видалення конкретного користувача власник виконує вручну через дашборд/базу.
    res.json({
      url: `${FRONTEND_URL}/data-deletion-status?id=${confirmationCode}`,
      confirmation_code: confirmationCode,
    });
  } catch (err) {
    res.status(400).json({ error: "invalid signed_request" });
  }
});

// PATCH /api/integrations/website/settings  { captureOrders?, captureChats?, captureAnalytics? }
// Кожен перемикач — окреме джерело з форми сайту партнера: замовлення напряму заводяться
// як Order (webhooks/website.js), заявки/ліди — як Chat, аналітика — просто лічильник
// відвідувань (WebsiteEvent), без чату/замовлення.
router.patch("/website/settings", requireAuth, requireOwner, async (req, res) => {
  const integration = await prisma.integration.findUnique({
    where: { businessId_type_accountKey: { businessId: req.businessId, type: "website", accountKey: "default" } },
  });
  if (!integration?.credentials?.publicKey) {
    return res.status(400).json({ error: "Спершу підключи сайт (кнопка «Підключити»)" });
  }

  const patch = {};
  for (const field of ["captureOrders", "captureChats", "captureAnalytics"]) {
    if (field in req.body) patch[field] = Boolean(req.body[field]);
  }

  const updated = await prisma.integration.update({
    where: { id: integration.id },
    data: { credentials: { ...integration.credentials, ...patch } },
  });

  res.json({
    captureOrders: Boolean(updated.credentials.captureOrders),
    captureChats: Boolean(updated.credentials.captureChats),
    captureAnalytics: Boolean(updated.credentials.captureAnalytics),
  });
});

// GET /api/integrations/website/analytics — короткий зріз відвідувань за останні `days`
// днів (за замовчуванням 7): загальна кількість переглядів, унікальні сесії, топ сторінок.
// Проста аналітика "як у Google" в мініатюрі — не претендує на заміну повноцінної GA.
router.get("/website/analytics", requireAuth, requireOwner, async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const events = await prisma.websiteEvent.findMany({
    where: { businessId: req.businessId, type: "pageview", createdAt: { gte: since } },
    select: { url: true, sessionId: true },
  });

  const uniqueSessions = new Set(events.map((e) => e.sessionId).filter(Boolean)).size;
  const byUrl = new Map();
  for (const e of events) {
    byUrl.set(e.url, (byUrl.get(e.url) || 0) + 1);
  }
  const topUrls = [...byUrl.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([url, count]) => ({ url, count }));

  res.json({ days, pageviews: events.length, uniqueSessions, topUrls });
});

// POST /api/integrations/:type/disconnect
router.post("/:type/disconnect", requireAuth, requireOwner, async (req, res) => {
  const { type } = req.params;
  if (!TYPES.includes(type)) return res.status(400).json({ error: "Невідомий тип інтеграції" });
  // Мультиакаунтні типи мають кілька рядків (по одному на акаунт) — відключати треба
  // конкретний, через POST /:type/accounts/:id/disconnect вище.
  if (MULTI_ACCOUNT_TYPES.has(type)) {
    return res.status(400).json({ error: "Відключай конкретний акаунт зі списку, а не весь тип" });
  }

  // Для anthropic видаляємо і сам ключ, не лише прапорець connected — секрет не повинен
  // лежати в БД "про запас" після того, як власник явно попросив його прибрати.
  const update = type === "anthropic" ? { connected: false, credentials: {} } : { connected: false };
  const integration = await prisma.integration.upsert({
    where: { businessId_type_accountKey: { businessId: req.businessId, type, accountKey: "default" } },
    update,
    create: { businessId: req.businessId, type, connected: false },
  });

  res.json({ type: integration.type, connected: integration.connected });
});

module.exports = router;
