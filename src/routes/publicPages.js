// Публічні сторінки бекенду: головна, умови, політика приватності, /platform-admin.
// Шляхи в маршрутах повні (/api/...), тому роутер підключається в index.js без префікса.
const express = require("express");


const router = express.Router();

// Публічна головна сторінка — Meta App Review вимагає, щоб Site URL (корінь сайту)
// повертав 2xx, а не 404 (без цього роуту Express віддавав 404 за замовчуванням).
router.get("/", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8" />
  <title>Wardrobe CRM</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 640px; margin: 60px auto; padding: 0 20px; line-height: 1.6; color: #1a1a1a; }
    h1 { font-size: 24px; }
    a { color: #1a73e8; }
  </style>
</head>
<body>
  <h1>Wardrobe CRM</h1>
  <p>CRM для дропшип/wardrobe-бізнесів — замовлення, склад, Нова Пошта, спілкування з
  клієнтами через Instagram та Telegram, AI-асистент.</p>
  <p><a href="/privacy-policy">Політика конфіденційності</a> · <a href="/terms">Умови користування</a></p>
</body>
</html>`);
});

// Публічні умови користування — потрібні для платної підписки (розділ "Підписка" в CRM
// лінкує сюди перед оплатою).
router.get("/terms", (req, res) => {
  const price = Number(process.env.SUBSCRIPTION_PRICE_UAH) || 299;
  res.type("html").send(`<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8" />
  <title>Умови користування — Wardrobe CRM</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #1a1a1a; }
    h1 { font-size: 22px; }
    h2 { font-size: 17px; margin-top: 28px; }
  </style>
</head>
<body>
  <h1>Умови користування — Wardrobe CRM</h1>
  <p>Дата останнього оновлення: ${new Date().toISOString().slice(0, 10)}</p>

  <h2>Що це</h2>
  <p>Wardrobe CRM — сервіс для обробки замовлень, спілкування з клієнтами та обліку складу
  для дропшип/wardrobe-бізнесів. Реєструючись, ви створюєте окремий обліковий запис
  ("бізнес") із власними даними, ізольованими від інших користувачів сервісу.</p>

  <h2>Безкоштовний період і підписка</h2>
  <p>Нові акаунти отримують безкоштовний доступ до повного функціоналу на визначений період.
  Після його завершення продовження роботи вимагає платної підписки — ${price} грн/місяць,
  списання щомісячно, скасувати можна в будь-який момент (доступ зберігається до кінця вже
  оплаченого періоду, повторне списання не відбувається). Оплата — карткою через LiqPay.</p>

  <h2>Дані</h2>
  <p>Усі дані, внесені в CRM (товари, замовлення, переписки, фінансові записи), належать
  власнику акаунта. Деталі обробки даних клієнтів з Instagram/Telegram — у
  <a href="/privacy-policy">Політиці конфіденційності</a>.</p>

  <h2>Обмеження відповідальності</h2>
  <p>Сервіс надається "як є". Ми докладаємо зусиль для стабільної роботи, але не гарантуємо
  безперервну доступність без збоїв. Рекомендуємо не покладатись виключно на CRM для
  зберігання критичних даних без власних резервних копій.</p>

  <h2>Скасування й видалення акаунта</h2>
  <p>Написати на ${process.env.PRIVACY_CONTACT_EMAIL || "oresstdovbak@gmail.com"} — акаунт і
  всі пов'язані дані видаляються за запитом.</p>

  <h2>Контакти</h2>
  <p>${process.env.PRIVACY_CONTACT_EMAIL || "oresstdovbak@gmail.com"}</p>
</body>
</html>`);
});

// Публічна сторінка політики конфіденційності — потрібна для Meta App Review
router.get("/privacy-policy", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8" />
  <title>Політика конфіденційності — Wardrobe CRM</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #1a1a1a; }
    h1 { font-size: 22px; }
    h2 { font-size: 17px; margin-top: 28px; }
  </style>
</head>
<body>
  <h1>Політика конфіденційності — Wardrobe CRM</h1>
  <p>Дата останнього оновлення: 2026-07-23</p>

  <p>Wardrobe CRM — внутрішній інструмент для обробки замовлень і спілкування з клієнтами
  через Instagram та Telegram. Ця сторінка пояснює, які дані обробляються і як.</p>

  <h2>Які дані збираються</h2>
  <p>Коли клієнт пише в Instagram Direct або Telegram, ми зберігаємо: ім'я/юзернейм,
  ідентифікатор чату, текст повідомлень, номер телефону (якщо клієнт сам його надає) та
  дані замовлення (товар, сума, місто, номер накладної Нової Пошти).</p>

  <h2>Навіщо ці дані використовуються</h2>
  <p>Виключно для обробки замовлень клієнта: щоб власник бізнесу бачив історію переписки,
  оформлював доставку через Нову Пошту та відстежував статус замовлення. Дані не
  продаються і не передаються третім особам для маркетингу.</p>

  <h2>Де зберігаються дані</h2>
  <p>У приватній базі даних (PostgreSQL), доступ до якої має лише власник бізнесу.</p>

  <h2>Оплата підписки</h2>
  <p>Оплата підписки CRM обробляється платіжною системою LiqPay — дані картки вводяться
  напряму на стороні LiqPay і ніколи не потрапляють на наші сервери. Ми отримуємо лише
  підтвердження статусу платежу (успішно/невдало) та ідентифікатор транзакції.</p>

  <h2>Видалення даних</h2>
  <p>Клієнт може у будь-який момент попросити видалити свої дані, написавши на
  ${process.env.PRIVACY_CONTACT_EMAIL || "oresstdovbak@gmail.com"}. Застосунок також
  підтримує автоматичний запит на видалення даних через Meta (Data Deletion Callback).</p>

  <h2>Контакти</h2>
  <p>Питання щодо цієї політики: ${process.env.PRIVACY_CONTACT_EMAIL || "oresstdovbak@gmail.com"}</p>
</body>
</html>`);
});

// Окрема адмін-панель платформи — НЕ частина CRM-фронтенду, НЕ вимагає логіну в жоден
// Business-акаунт. Захищена окремим токеном (ADMIN_PANEL_TOKEN), який сторінка сама питає
// й тримає в localStorage браузера; кожен запит до /api/platform-admin/* шле його в
// заголовку x-admin-token (routes/platformAdmin.js звіряє). Статична сторінка, без
// збірки — просто HTML+vanilla JS, як і /, /terms, /privacy-policy вище.
router.get("/platform-admin", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8" />
  <title>Адмін-панель — Wardrobe CRM</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f1115; color: #e4e6eb;
      margin: 0; padding: 24px 16px 60px;
    }
    .wrap { max-width: 960px; margin: 0 auto; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .sub { color: #8a8f98; font-size: 13px; margin-bottom: 24px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 28px; }
    .card { background: #1a1d24; border: 1px solid #2a2e37; border-radius: 10px; padding: 16px; }
    .card .num { font-size: 28px; font-weight: 700; }
    .card .label { font-size: 12px; color: #8a8f98; margin-top: 4px; }
    section { margin-bottom: 32px; }
    section h2 { font-size: 15px; margin: 0 0 12px; color: #cfd2d9; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #23262e; vertical-align: top; }
    th { color: #8a8f98; font-weight: 500; font-size: 12px; }
    tr:hover td { background: #171a20; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 20px; font-size: 11px; font-weight: 600; }
    .badge.bug { background: #3a1d1d; color: #ff8080; }
    .badge.idea { background: #1d2c3a; color: #7fbfff; }
    .badge.new { background: #3a2f0f; color: #ffcf5c; }
    .badge.seen { background: #23262e; color: #b8bcc4; }
    .badge.done { background: #16351f; color: #5cd685; }
    .txt { max-width: 420px; white-space: pre-wrap; word-break: break-word; }
    button {
      background: #23262e; color: #e4e6eb; border: 1px solid #2f333c; border-radius: 6px;
      padding: 4px 10px; font-size: 12px; cursor: pointer; margin-right: 4px;
    }
    button:hover { background: #2f333c; }
    button:disabled { opacity: 0.4; cursor: default; }
    #gate {
      position: fixed; inset: 0; background: #0f1115; display: flex; align-items: center;
      justify-content: center; flex-direction: column; gap: 12px; z-index: 10;
    }
    #gate input {
      background: #1a1d24; border: 1px solid #2a2e37; color: #e4e6eb; border-radius: 6px;
      padding: 10px 12px; font-size: 14px; width: 280px;
    }
    #gate button { padding: 10px 16px; font-size: 14px; }
    #gate .err { color: #ff8080; font-size: 13px; min-height: 18px; }
    #app { display: none; }
    .empty { color: #6b6f78; font-size: 13px; padding: 20px 0; }
    .muted { color: #8a8f98; }
    .toolbar { display: flex; align-items: center; gap: 8px; }
    .toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #cfd2d9; cursor: pointer; user-select: none; }
    .toggle input { cursor: pointer; }
    tr.is-test td { opacity: 0.55; }
    .badge.test { background: #2c2415; color: #d6a94a; }
    .badge.contacted { background: #2a1f3a; color: #c9a3f5; }
  </style>
</head>
<body>
  <div id="gate">
    <h1>Адмін-панель</h1>
    <input id="tokenInput" type="password" placeholder="Токен доступу" autocomplete="off" />
    <button id="tokenSubmit">Увійти</button>
    <div class="err" id="tokenErr"></div>
  </div>

  <div id="app" class="wrap">
    <h1>Адмін-панель — Wardrobe CRM</h1>
    <div class="sub">Не частина CRM. Дані оновлюються при відкритті та кнопкою «Оновити».</div>

    <div class="cards" id="cards"></div>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Реклама — лійка реєстрація → активація → оплата</span>
        <span>
          <select id="funnelDays" style="background:#1a1d24; border:1px solid #2a2e37; color:#e4e6eb; border-radius:6px; padding:5px 8px; font-size:12px;">
            <option value="14">14 днів</option>
            <option value="30" selected>30 днів</option>
            <option value="60">60 днів</option>
            <option value="90">90 днів</option>
          </select>
          <button id="funnelRefreshBtn">↻ Оновити</button>
        </span>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Реальні числа для порівняння з розрахунковим CAC перед тим, як лити бюджет у Meta/TikTok. «Оплатили» рахується лише від тих, у кого тріал УЖЕ закінчився (eligibleForDecision) — свіжа когорта ще не дійшла до моменту рішення, тому їх не враховуємо в % оплати, інакше цифра виглядає гірше, ніж є.</div>
      <div class="cards" id="funnelCards"></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Фідбек від користувачів (баги/ідеї)</span>
        <span>
          <button data-filter="">Усі</button>
          <button data-filter="new">Нові</button>
          <button data-filter="seen">Переглянуті</button>
          <button data-filter="done">Завершені</button>
          <button id="refreshBtn">↻ Оновити</button>
        </span>
      </h2>
      <div id="feedbackBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 class="toolbar" style="justify-content:space-between; flex-wrap:wrap; gap:8px;">
        <span>Реальні користувачі</span>
        <span class="toolbar" style="gap:12px;">
          <input id="businessSearch" type="text" placeholder="Пошук: пошта, телефон, telegram, назва…" style="background:#1a1d24; border:1px solid #2a2e37; color:#e4e6eb; border-radius:6px; padding:6px 10px; font-size:12px; width:260px;" />
          <label class="toggle">
            <input type="checkbox" id="hideTestToggle" />
            Приховати тестові <span id="testCount" class="muted"></span>
          </label>
        </span>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Хтось реально зареєструвався — пряма реєстрація АБО гостьовий вхід, який людина сама довела до кінця (контакт+пароль). Гості, що ще не закріпили акаунт, — окремо нижче, у "Бізнес-гостях", щоб не змішувати їх із реальними клієнтами.</div>
      <div id="businessBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Бізнес-гості з реклами — лійка</span>
        <span>
          <select id="guestFunnelDays" style="background:#1a1d24; border:1px solid #2a2e37; color:#e4e6eb; border-radius:6px; padding:5px 8px; font-size:12px;">
            <option value="14">14 днів</option>
            <option value="30" selected>30 днів</option>
            <option value="60">60 днів</option>
            <option value="90">90 днів</option>
          </select>
          <button id="guestFunnelRefreshBtn">↻ Оновити</button>
        </span>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Ті, хто зайшов гостем (без реєстрації — POST /api/auth/guest, найчастіше з реклами) і що з ними сталось далі: лишили контакт, реально почали користуватись (товар/замовлення) чи довели до кінця й стали реальним клієнтом. Хто ще в гостьовому стані — у таблиці нижче.</div>
      <div class="cards" id="guestFunnelCards"></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>🟡 Потрібен зв'язок — нові контакти від бізнес-гостей <span id="needsContactCount" class="muted"></span></span>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Гості, що лишили контакт (телефон/email/Telegram — попап "лиши контакт"), з якими власник ще НЕ зв'язався. Натисни "✓ Зв'язався(лась)" щойно подзвониш чи напишеш — контакт стане фіолетовим і зникне з цього списку (лишиться видимим нижче, у повній таблиці гостей).</div>
      <div id="needsContactBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Бізнес-гості (ще не зареєструвались) <span id="guestCount" class="muted"></span></span>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Порожній акаунт без email/телефону/паролю — людина лише зайшла й поклацала (можливо, лишила контакт у попапі "лиши контакт"). Ще не рахується реальним користувачем. Конвертується сама, без дії тут, щойно людина закріпить акаунт — і зникає з цієї таблиці, з'являючись у "Реальних користувачах" вище.</div>
      <div id="guestBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>🔴 Потрібен дзвінок — win-back <span id="winbackCount" class="muted"></span></span>
        <button id="winbackRefreshBtn">↻ Оновити</button>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Клієнти, які давно не заходили в CRM (services/winback.js), але автоматика не може написати сама — нема ні пошти, ні підключеного Telegram, лише телефон. Email/Telegram-нагадування шле бот сам, повністю автоматично (щодня о 9:00) — тут лише ті, кого треба обдзвонити вручну. Після дзвінка натисни «Подзвонив(ла)», щоб прибрати з списку.</div>
      <div id="winbackBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Підозрілі реєстрації (антифрод) <span id="flaggedCount" class="muted"></span></span>
        <button id="flaggedRefreshBtn">↻ Оновити</button>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Збіги з ІНШИМИ бізнесами (телефон/пошта/назва/telegram/товари/інтеграції) — знайдені автоматично (lib/signupRisk.js), НІЧОГО не блокує само по собі. Подивись збіги й вирішуй сам: якщо це справді той самий продавець, що втікає від оплати — «Скоротити тріал» завершує його безкоштовний період прямо зараз; якщо це випадковий збіг чи законна ситуація — «Не порушення» ховає картку, поки не з'явиться ще один, новий збіг.</div>
      <div id="flaggedBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Нові ліди OLX (авто-пошук) <span id="leadCount" class="muted"></span></span>
        <span>
          <button id="approveAllBtn">✓ Схвалити всі</button>
          <button id="leadRefreshBtn">↻ Оновити</button>
        </span>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Знаходить і пише чернетку автоматична фонова задача. «Схвалити» (або «Схвалити всі») ставить лід у чергу на реальну відправку — окремий локальний робот (sendApproved.js) сам відкриває OLX і надсилає текст під одним із заздалегідь залогінених акаунтів. Нічого не йде без натискання цієї кнопки.</div>
      <div id="leadBox"><div class="empty">Завантаження…</div></div>
    </section>

    <section>
      <h2 style="display:flex; align-items:center; justify-content:space-between;">
        <span>Розсилка продавцям OLX — кому вже писали</span>
        <button id="olxRefreshBtn">↻ Оновити</button>
      </h2>
      <div class="sub" style="margin-bottom:12px;">Заповнюється браузерним розширенням на сторінках olx.ua.</div>
      <div id="olxBox"><div class="empty">Завантаження…</div></div>
    </section>
  </div>

  <script>
    const API = location.origin + "/api/platform-admin";
    let TOKEN = localStorage.getItem("platformAdminToken") || "";
    let currentFilter = "";
    let businessList = [];
    let hideTest = localStorage.getItem("platformAdminHideTest") !== "false"; // за замовчуванням приховані

    function fmtDate(iso) {
      if (!iso) return "—";
      const d = new Date(iso);
      return d.toLocaleDateString("uk-UA") + " " + d.toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit" });
    }

    async function api(path, opts) {
      const res = await fetch(API + path, {
        ...opts,
        headers: { "Content-Type": "application/json", "x-admin-token": TOKEN, ...(opts && opts.headers) },
      });
      if (res.status === 401) { showGate("Невірний токен"); throw new Error("unauthorized"); }
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
      return res.status === 204 ? null : res.json();
    }

    function showGate(err) {
      document.getElementById("gate").style.display = "flex";
      document.getElementById("app").style.display = "none";
      document.getElementById("tokenErr").textContent = err || "";
    }

    function showApp() {
      document.getElementById("gate").style.display = "none";
      document.getElementById("app").style.display = "block";
    }

    async function loadStats() {
      const s = await api("/stats");
      document.getElementById("cards").innerHTML = \`
        <div class="card"><div class="num">\${s.totalUsers}</div><div class="label">Зареєстровано всього (без тестових)</div></div>
        <div class="card"><div class="num">\${s.activeUsers}</div><div class="label">Активні (заходили за \${s.activeWindowDays} дні)</div></div>
        <div class="card"><div class="num">\${s.newFeedbackCount}</div><div class="label">Новий фідбек</div></div>
      \`;
      document.getElementById("testCount").textContent = s.testUsersCount ? \`(\${s.testUsersCount})\` : "";
    }

    function fmtPct(n) {
      return n == null ? "—" : (n * 100).toFixed(1) + "%";
    }

    async function loadFunnel() {
      const days = document.getElementById("funnelDays").value;
      const f = await api("/ads-funnel?days=" + days);
      document.getElementById("funnelCards").innerHTML = \`
        <div class="card"><div class="num">\${f.totalRegistered}</div><div class="label">Реєстрацій за період</div></div>
        <div class="card"><div class="num">\${f.withAdsClick}</div><div class="label">З них з рекламного кліку (Meta/TikTok)</div></div>
        <div class="card"><div class="num">\${f.activated} <span class="muted" style="font-size:14px;">(\${fmtPct(f.activationRate)})</span></div><div class="label">Активувались (товар/замовлення)</div></div>
        <div class="card"><div class="num">\${f.paidNow} <span class="muted" style="font-size:14px;">(\${fmtPct(f.paidRate)})</span></div><div class="label">Оплатили (\${f.eligibleForDecision} тріал уже завершився)</div></div>
      \`;
    }

    async function setFeedbackStatus(id, status) {
      await api("/feedback/" + id, { method: "PATCH", body: JSON.stringify({ status }) });
      await loadFeedback();
      await loadStats();
    }

    async function loadFeedback() {
      const box = document.getElementById("feedbackBox");
      const list = await api("/feedback" + (currentFilter ? "?status=" + currentFilter : ""));
      if (!list.length) { box.innerHTML = '<div class="empty">Нічого немає</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Коли</th><th>Тип</th><th>Бізнес</th><th>Текст</th><th>Статус</th><th></th>
      </tr></thead><tbody>\${list.map(f => \`
        <tr>
          <td class="muted">\${fmtDate(f.createdAt)}</td>
          <td><span class="badge \${f.type}">\${f.type === "bug" ? "Баг" : "Ідея"}</span></td>
          <td>\${(f.business && (f.business.name || f.business.email)) || "—"}</td>
          <td class="txt">\${f.text.replace(/[<>&]/g, c => ({"<":"&lt;",">":"&gt;","&":"&amp;"}[c]))}</td>
          <td><span class="badge \${f.status}">\${f.status}</span></td>
          <td>
            \${f.status !== "seen" ? \`<button onclick="setFeedbackStatus('\${f.id}','seen')">Переглянуто</button>\` : ""}
            \${f.status !== "done" ? \`<button onclick="setFeedbackStatus('\${f.id}','done')">Завершено</button>\` : ""}
          </td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    async function toggleBusinessTest(id, makeTest) {
      await api("/businesses/" + id + "/test", { method: "PATCH", body: JSON.stringify({ isTest: makeTest }) });
      await loadBusinesses();
      await loadStats();
      await loadGuestFunnel();
    }

    let businessSearchQuery = "";

    // Реєстрація приймає email АБО телефон АБО Telegram-юзернейм (не обов'язково всі три) —
    // пошук звіряє всі три контактні поля плюс назву, інакше акаунт, зареєстрований лише
    // телефоном чи телеграмом, взагалі не знайти пошуком "по пошті".
    function matchesBusinessSearch(b, q) {
      if (!q) return true;
      const hay = [b.name, b.email, b.phone, b.telegramUsername].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    }

    // "Реальний користувач" = не в гостьовому стані зараз (isGuest:false) — пряма реєстрація
    // АБО колишній гість, що закріпив акаунт (guestConvertedAt not null). Той самий businessId,
    // просто вже не в таблиці "Бізнес-гості" нижче.
    function renderBusinesses() {
      const box = document.getElementById("businessBox");
      let list = businessList.filter(b => !b.isGuest);
      list = hideTest ? list.filter(b => !b.isTest) : list;
      const q = businessSearchQuery.trim().toLowerCase();
      list = list.filter(b => matchesBusinessSearch(b, q));
      if (!list.length) { box.innerHTML = '<div class="empty">Нічого немає</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Назва</th><th>Пошта</th><th>Телефон</th><th>Telegram</th><th>Активність</th><th>Зареєстровано</th><th>Востаннє заходив</th><th>Win-back</th><th>Підписка</th><th></th>
      </tr></thead><tbody>\${list.map(b => \`
        <tr class="\${b.isTest ? "is-test" : ""}">
          <td>\${esc(b.name) || "—"}
            \${b.isTest ? '<span class="badge test">тест</span>' : ""}
            \${b.guestConvertedAt ? '<span class="badge seen" title="Спочатку зайшов гостем без реєстрації, потім сам закріпив акаунт">був гостем</span>' : ""}
            \${(b.adsFbp || b.adsFbc || b.adsTtclid) ? '<span class="badge done" title="Прийшов з рекламного кліку (fbp/fbc/ttclid)">з реклами</span>' : ""}
          </td>
          <td class="muted">\${esc(b.email) || "—"}</td>
          <td class="muted">\${esc(b.phone) || "—"}</td>
          <td class="muted">\${b.telegramUsername ? "@" + esc(b.telegramUsername) : "—"}</td>
          <td class="muted" title="товарів / замовлень / чатів">
            \${b._count ? \`\${b._count.products} / \${b._count.orders} / \${b._count.chats}\` : "—"}
          </td>
          <td class="muted">\${fmtDate(b.createdAt)}</td>
          <td class="muted">\${fmtDate(b.lastLoginAt)}</td>
          <td>\${winbackStageBadge(b.winbackStage, b.winbackLastSentAt)}</td>
          <td>\${b.subscriptionActive ? '<span class="badge done">оплачено</span>' : '<span class="badge new">пробний</span>'}</td>
          <td>
            \${b.isTest
              ? \`<button onclick="toggleBusinessTest('\${b.id}', false)">Зняти позначку</button>\`
              : \`<button onclick="toggleBusinessTest('\${b.id}', true)">Позначити тестовим</button>\`}
          </td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    // Жовтий = лишив контакт, ще НЕ зв'язувались (новий, непрочитаний лід). Фіолетовий = вже
    // зв'язались (softContactContactedAt not null) — не плутати з новим при наступному візиті.
    function contactBadge(b) {
      if (!b.softContact) return "—";
      return b.softContactContactedAt
        ? \`<span class="badge contacted" title="Вже зв'язались \${fmtDate(b.softContactContactedAt)}">\${esc(b.softContact)}</span>\`
        : \`<span class="badge new">\${esc(b.softContact)}</span>\`;
    }

    async function markContacted(id, contacted) {
      await api("/businesses/" + id + "/contacted", { method: "PATCH", body: JSON.stringify({ contacted }) });
      await loadBusinesses();
    }

    function contactActionButton(b) {
      if (!b.softContact) return "";
      return b.softContactContactedAt
        ? \`<button onclick="markContacted('\${b.id}', false)">↺ Знову новий</button>\`
        : \`<button onclick="markContacted('\${b.id}', true)">✓ Зв'язався(лась)</button>\`;
    }

    // "Бізнес-гість" = isGuest:true ЗАРАЗ — ще не закріпив акаунт. Щойно закріпить —
    // isGuest стає false, і рядок сам переїжджає в "Реальні користувачі" вище (той самий
    // businessId, GET /businesses повертає обидва стани одним списком).
    function renderGuestBusinesses() {
      const box = document.getElementById("guestBox");
      let list = businessList.filter(b => b.isGuest);
      list = hideTest ? list.filter(b => !b.isTest) : list;
      const q = businessSearchQuery.trim().toLowerCase();
      list = list.filter(b => matchesBusinessSearch(b, q));
      document.getElementById("guestCount").textContent = list.length ? \`(\${list.length})\` : "";
      if (!list.length) { box.innerHTML = '<div class="empty">Нікого немає</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Назва</th><th>Контакт для зв'язку</th><th>Активність</th><th>Зайшов</th><th></th>
      </tr></thead><tbody>\${list.map(b => \`
        <tr class="\${b.isTest ? "is-test" : ""}">
          <td>\${esc(b.name) || "—"}
            \${b.isTest ? '<span class="badge test">тест</span>' : ""}
            \${(b.adsFbp || b.adsFbc || b.adsTtclid) ? '<span class="badge done" title="Прийшов з рекламного кліку (fbp/fbc/ttclid)">з реклами</span>' : ""}
          </td>
          <td\${b.softContact ? '' : ' class="muted"'} title="Гість сам лишив цей контакт для ручного зв'язку (не готовий реєструватись) — POST /api/auth/leave-contact">
            \${contactBadge(b)}
          </td>
          <td class="muted" title="товарів / замовлень / чатів — щоб відрізнити гостя, який щось реально додав, від того, хто просто відкрив сайт і пішов (2026-09-13, мало не видалили разом із тестовими даними)">
            \${b._count ? \`\${b._count.products} / \${b._count.orders} / \${b._count.chats}\` : "—"}
          </td>
          <td class="muted">\${fmtDate(b.createdAt)}</td>
          <td>
            \${contactActionButton(b)}
            \${b.isTest
              ? \`<button onclick="toggleBusinessTest('\${b.id}', false)">Зняти позначку</button>\`
              : \`<button onclick="toggleBusinessTest('\${b.id}', true)">Позначити тестовим</button>\`}
          </td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    // Тільки гості з контактом, з якими ще НЕ зв'язались — щоб нові ліди не губились серед
    // сотні порожніх "Новий бізнес" без жодного контакту в основній таблиці гостей нижче.
    function renderNeedsContact() {
      const box = document.getElementById("needsContactBox");
      let list = businessList.filter(b => b.isGuest && b.softContact && !b.softContactContactedAt);
      list = hideTest ? list.filter(b => !b.isTest) : list;
      document.getElementById("needsContactCount").textContent = list.length ? \`(\${list.length})\` : "";
      if (!list.length) { box.innerHTML = '<div class="empty">Нових контактів немає — усе опрацьовано</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Назва</th><th>Контакт</th><th>Активність</th><th>Зайшов</th><th></th>
      </tr></thead><tbody>\${list.map(b => \`
        <tr>
          <td>\${esc(b.name) || "—"} \${(b.adsFbp || b.adsFbc || b.adsTtclid) ? '<span class="badge done">з реклами</span>' : ""}</td>
          <td>\${contactBadge(b)}</td>
          <td class="muted">\${b._count ? \`\${b._count.products} / \${b._count.orders} / \${b._count.chats}\` : "—"}</td>
          <td class="muted">\${fmtDate(b.createdAt)}</td>
          <td>\${contactActionButton(b)}</td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    // Стадія 0 — жодного win-back-нагадування ще не було цього циклу неактивності
    // (services/winback.js): або заходив недавно, або ще не минуло 7 днів.
    function winbackStageBadge(stage, lastSentAt) {
      if (!stage) return '<span class="muted">—</span>';
      const cls = stage >= 3 ? "bug" : stage === 2 ? "new" : "seen";
      return \`<span class="badge \${cls}" title="\${fmtDate(lastSentAt)}">стадія \${stage}</span>\`;
    }

    async function loadBusinesses() {
      businessList = await api("/businesses");
      renderBusinesses();
      renderGuestBusinesses();
      renderNeedsContact();
    }

    function fmtGuestPct(n) {
      return n == null ? "—" : (n * 100).toFixed(1) + "%";
    }

    async function loadGuestFunnel() {
      const days = document.getElementById("guestFunnelDays").value;
      const g = await api("/guest-funnel?days=" + days);
      document.getElementById("guestFunnelCards").innerHTML = \`
        <div class="card"><div class="num">\${g.totalGuests}</div><div class="label">Бізнес-гостей за період</div></div>
        <div class="card"><div class="num">\${g.leftContact} <span class="muted" style="font-size:14px;">(\${fmtGuestPct(g.leftContactRate)})</span></div><div class="label">Лишили контакт</div></div>
        <div class="card"><div class="num">\${g.activated} <span class="muted" style="font-size:14px;">(\${fmtGuestPct(g.activationRate)})</span></div><div class="label">Активувались (товар/замовлення)</div></div>
        <div class="card"><div class="num">\${g.converted} <span class="muted" style="font-size:14px;">(\${fmtGuestPct(g.conversionRate)})</span></div><div class="label">Стали реальним клієнтом</div></div>
      \`;
    }

    const FLAG_TYPE_LABEL = {
      phone: "Телефон", email: "Пошта", telegram: "Telegram",
      name_exact: "Назва (точно)", name_similar: "Назва (схожа)",
      integration: "Інтеграція", products: "Товари",
    };

    async function shortenTrial(id) {
      if (!confirm("Завершити безкоштовний тріал цього бізнесу ПРЯМО ЗАРАЗ? Гейт спрацює на наступний же запит.")) return;
      await api("/flagged-signups/" + id + "/shorten-trial", { method: "POST" });
      await loadFlaggedSignups();
      await loadBusinesses();
    }

    async function dismissFlag(id) {
      await api("/flagged-signups/" + id + "/dismiss", { method: "POST" });
      await loadFlaggedSignups();
    }

    function renderFlaggedSignups(list) {
      const box = document.getElementById("flaggedBox");
      document.getElementById("flaggedCount").textContent = list.length ? \`(\${list.length})\` : "";
      if (!list.length) { box.innerHTML = '<div class="empty">Нічого підозрілого не знайдено</div>'; return; }
      box.innerHTML = list.map(b => \`
        <div class="card" style="text-align:left; margin-bottom:10px; padding:14px;">
          <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <div>
              <b>\${esc(b.name) || "—"}</b> <span class="badge new">score \${b.signupRiskScore}</span>
              <div class="muted">\${esc(b.email) || "—"} · \${esc(b.phone) || "—"} · \${b.telegramUsername ? "@" + esc(b.telegramUsername) : "—"}</div>
              <div class="muted">Зареєстровано: \${fmtDate(b.createdAt)} · Тріал до: \${fmtDate(b.trialEndsAt)}</div>
            </div>
          </div>
          <div style="margin:10px 0;">
            \${(b.signupRiskFlags || []).map(f => \`
              <div style="padding:6px 0; border-top:1px solid #23262e; font-size:12.5px;">
                <span class="badge seen">\${FLAG_TYPE_LABEL[f.type] || f.type}</span>
                \${esc(f.detail)}
              </div>\`).join("")}
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button onclick="shortenTrial('\${b.id}')">Скоротити тріал</button>
            <button onclick="dismissFlag('\${b.id}')">Не порушення</button>
          </div>
        </div>\`).join("");
    }

    async function loadFlaggedSignups() {
      const list = await api("/flagged-signups");
      renderFlaggedSignups(list);
    }

    async function resolveWinbackFlag(id) {
      await api("/winback-flags/" + id + "/resolve", { method: "POST" });
      await loadWinbackFlags();
    }

    function renderWinbackFlags(list) {
      const box = document.getElementById("winbackBox");
      document.getElementById("winbackCount").textContent = list.length ? \`(\${list.length})\` : "";
      if (!list.length) { box.innerHTML = '<div class="empty">Нікому дзвонити не треба</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Бізнес</th><th>Телефон</th><th>Днів без заходу</th><th>Стадія</th><th>Прапорець з</th><th></th>
      </tr></thead><tbody>\${list.map(f => \`
        <tr>
          <td>\${esc(f.business && f.business.name) || "—"} <span class="muted">\${esc(f.business && f.business.email) || ""}</span></td>
          <td><b>\${esc(f.business && f.business.phone) || "—"}</b></td>
          <td>\${f.daysInactive}</td>
          <td><span class="badge \${f.stage >= 3 ? "bug" : "new"}">стадія \${f.stage}</span></td>
          <td class="muted">\${fmtDate(f.createdAt)}</td>
          <td><button onclick="resolveWinbackFlag('\${f.id}')">✓ Подзвонив(ла)</button></td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    async function loadWinbackFlags() {
      const list = await api("/winback-flags");
      renderWinbackFlags(list);
    }

    async function removeOlxContact(sellerId) {
      if (!confirm("Зняти позначку «вже писали» для цього продавця?")) return;
      await api("/olx-outreach/" + encodeURIComponent(sellerId), { method: "DELETE" });
      await loadOlxOutreach();
    }

    async function loadOlxOutreach() {
      const box = document.getElementById("olxBox");
      const list = await api("/olx-outreach");
      if (!list.length) { box.innerHTML = '<div class="empty">Ще нікому не писали</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Коли писали</th><th>Нік</th><th>Посилання</th><th>Нотатка</th><th></th>
      </tr></thead><tbody>\${list.map(c => \`
        <tr>
          <td class="muted">\${fmtDate(c.contactedAt)}</td>
          <td>\${(c.nickname || "—").replace(/[<>&]/g, ch => ({"<":"&lt;",">":"&gt;","&":"&amp;"}[ch]))}</td>
          <td><a href="\${c.sellerUrl}" target="_blank" rel="noopener" style="color:#7fbfff;">\${c.sellerUrl}</a></td>
          <td class="txt">\${(c.note || "").replace(/[<>&]/g, ch => ({"<":"&lt;",">":"&gt;","&":"&amp;"}[ch]))}</td>
          <td><button onclick="removeOlxContact('\${c.sellerId}')">Зняти позначку</button></td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    function esc(s) { return String(s || "").replace(/[<>&]/g, ch => ({"<":"&lt;",">":"&gt;","&":"&amp;"}[ch])); }

    let pendingLeadIds = [];

    async function setLeadStatus(id, status) {
      await api("/olx-leads/" + id, { method: "PATCH", body: JSON.stringify({ status }) });
      await loadLeads();
    }

    async function approveAllLeads() {
      if (!pendingLeadIds.length) return;
      if (!confirm(\`Схвалити всі \${pendingLeadIds.length} лідів? Кожен реально піде в OLX через send-бота — без окремого підтвердження на кожен.\`)) return;
      const btn = document.getElementById("approveAllBtn");
      btn.disabled = true;
      try {
        for (const id of pendingLeadIds) {
          await api("/olx-leads/" + id, { method: "PATCH", body: JSON.stringify({ status: "approved" }) });
        }
        await loadLeads();
      } finally {
        btn.disabled = false;
      }
    }

    async function copyDraft(btn, text) {
      try {
        await navigator.clipboard.writeText(text);
        const old = btn.textContent;
        btn.textContent = "Скопійовано ✓";
        setTimeout(() => { btn.textContent = old; }, 1500);
      } catch (e) { alert("Не вдалось скопіювати: " + e.message); }
    }

    async function loadLeads() {
      const box = document.getElementById("leadBox");
      const list = await api("/olx-leads?status=pending");
      document.getElementById("leadCount").textContent = list.length ? \`(\${list.length})\` : "";
      pendingLeadIds = list.map(l => l.id);
      document.getElementById("approveAllBtn").disabled = !list.length;
      if (!list.length) { box.innerHTML = '<div class="empty">Нових лідів немає — черга порожня</div>'; return; }
      box.innerHTML = list.map(l => \`
        <div class="card" style="text-align:left; margin-bottom:10px; padding:14px;">
          <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <div>
              <b>\${esc(l.nickname) || "Без ніку"}</b>
              \${l.category ? \`<span class="badge">\${esc(l.category)}</span>\` : ""}
              <div class="muted">\${esc(l.adTitle) || ""}</div>
              <a href="\${l.sellerUrl}" target="_blank" rel="noopener" style="color:#7fbfff;">\${l.sellerUrl}</a>
            </div>
            <div class="muted">\${fmtDate(l.foundAt)}</div>
          </div>
          <div class="txt" style="margin:10px 0; white-space:pre-wrap; background:#1a1a1a; padding:10px; border-radius:8px;">\${esc(l.draftMessage)}</div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button onclick="copyDraft(this, \${JSON.stringify(l.draftMessage)})">Скопіювати текст</button>
            <button onclick="setLeadStatus('\${l.id}','approved')">✓ Схвалити</button>
            <button onclick="setLeadStatus('\${l.id}','rejected')">✕ Пропустити</button>
          </div>
        </div>\`).join("");
    }

    async function loadAll() {
      try {
        await Promise.all([loadStats(), loadFunnel(), loadFeedback(), loadBusinesses(), loadGuestFunnel(), loadWinbackFlags(), loadFlaggedSignups(), loadOlxOutreach(), loadLeads()]);
        showApp();
      } catch (err) {
        if (err.message !== "unauthorized") console.error(err);
      }
    }

    document.getElementById("tokenSubmit").addEventListener("click", () => {
      TOKEN = document.getElementById("tokenInput").value.trim();
      if (!TOKEN) return;
      localStorage.setItem("platformAdminToken", TOKEN);
      loadAll();
    });
    document.getElementById("tokenInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") document.getElementById("tokenSubmit").click();
    });
    document.getElementById("refreshBtn").addEventListener("click", loadAll);
    document.getElementById("funnelRefreshBtn").addEventListener("click", loadFunnel);
    document.getElementById("funnelDays").addEventListener("change", loadFunnel);
    document.getElementById("guestFunnelRefreshBtn").addEventListener("click", loadGuestFunnel);
    document.getElementById("guestFunnelDays").addEventListener("change", loadGuestFunnel);
    document.getElementById("winbackRefreshBtn").addEventListener("click", loadWinbackFlags);
    document.getElementById("flaggedRefreshBtn").addEventListener("click", loadFlaggedSignups);
    document.getElementById("olxRefreshBtn").addEventListener("click", loadOlxOutreach);
    document.getElementById("leadRefreshBtn").addEventListener("click", loadLeads);
    document.getElementById("approveAllBtn").addEventListener("click", approveAllLeads);
    document.querySelectorAll("[data-filter]").forEach(btn => {
      btn.addEventListener("click", () => { currentFilter = btn.dataset.filter; loadFeedback(); });
    });
    const hideTestToggle = document.getElementById("hideTestToggle");
    hideTestToggle.checked = hideTest;
    hideTestToggle.addEventListener("change", () => {
      hideTest = hideTestToggle.checked;
      localStorage.setItem("platformAdminHideTest", String(hideTest));
      renderBusinesses();
      renderGuestBusinesses();
      renderNeedsContact();
    });
    document.getElementById("businessSearch").addEventListener("input", (e) => {
      businessSearchQuery = e.target.value;
      renderBusinesses();
      renderGuestBusinesses();
    });

    if (TOKEN) loadAll(); else showGate("");
  </script>
</body>
</html>`);
});

module.exports = router;
