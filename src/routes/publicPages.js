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
      <div id="businessBox"><div class="empty">Завантаження…</div></div>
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
    function renderBusinesses() {
      const box = document.getElementById("businessBox");
      let list = businessList;
      list = hideTest ? list.filter(b => !b.isTest) : list;
      const q = businessSearchQuery.trim().toLowerCase();
      list = list.filter(b => matchesBusinessSearch(b, q));
      if (!list.length) { box.innerHTML = '<div class="empty">Нічого немає</div>'; return; }
      box.innerHTML = \`<table><thead><tr>
        <th>Назва</th><th>Пошта</th><th>Телефон</th><th>Telegram</th><th>Активність</th><th>Зареєстровано</th><th>Востаннє заходив</th><th></th>
      </tr></thead><tbody>\${list.map(b => \`
        <tr class="\${b.isTest ? "is-test" : ""}">
          <td>\${esc(b.name) || "—"}
            \${b.isTest ? '<span class="badge test">тест</span>' : ""}
          </td>
          <td class="muted">\${esc(b.email) || "—"}</td>
          <td class="muted">\${esc(b.phone) || "—"}</td>
          <td class="muted">\${b.telegramUsername ? "@" + esc(b.telegramUsername) : "—"}</td>
          <td class="muted" title="товарів / замовлень / чатів">
            \${b._count ? \`\${b._count.products} / \${b._count.orders} / \${b._count.chats}\` : "—"}
          </td>
          <td class="muted">\${fmtDate(b.createdAt)}</td>
          <td class="muted">\${fmtDate(b.lastLoginAt)}</td>
          <td>
            \${b.isTest
              ? \`<button onclick="toggleBusinessTest('\${b.id}', false)">Зняти позначку</button>\`
              : \`<button onclick="toggleBusinessTest('\${b.id}', true)">Позначити тестовим</button>\`}
          </td>
        </tr>\`).join("")}</tbody></table>\`;
    }

    async function loadBusinesses() {
      businessList = await api("/businesses");
      renderBusinesses();
    }

    async function loadAll() {
      try {
        await Promise.all([loadStats(), loadFeedback(), loadBusinesses()]);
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
    document.querySelectorAll("[data-filter]").forEach(btn => {
      btn.addEventListener("click", () => { currentFilter = btn.dataset.filter; loadFeedback(); });
    });
    const hideTestToggle = document.getElementById("hideTestToggle");
    hideTestToggle.checked = hideTest;
    hideTestToggle.addEventListener("change", () => {
      hideTest = hideTestToggle.checked;
      localStorage.setItem("platformAdminHideTest", String(hideTest));
      renderBusinesses();
    });
    document.getElementById("businessSearch").addEventListener("input", (e) => {
      businessSearchQuery = e.target.value;
      renderBusinesses();
    });

    if (TOKEN) loadAll(); else showGate("");
  </script>
</body>
</html>`);
});

module.exports = router;
