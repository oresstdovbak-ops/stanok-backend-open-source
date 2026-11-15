const { Resend } = require("resend");

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const EMAIL_FROM = process.env.EMAIL_FROM || "Wardrobe CRM <onboarding@resend.dev>";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
// Як власнику зв'язатись напряму (для win-back-листів, де пропонується дзвінок) — вільний
// текст в .env (напр. "Telegram: @username" чи "+380XXXXXXXXX"), НЕ хардкодимо в код, щоб
// реальний номер/юзернейм не осів у git-історії. Якщо не налаштовано — просимо відповісти
// на лист, це завжди працює.
const FOUNDER_CALL_CONTACT = process.env.FOUNDER_CALL_CONTACT || null;
function founderContactLine() {
  return FOUNDER_CALL_CONTACT
    ? `Напиши мені напряму: ${FOUNDER_CALL_CONTACT}`
    : "Просто відповідь на цей лист — і я зв'яжусь сам(а).";
}

// Надсилає лист для скидання пароля. Якщо RESEND_API_KEY не налаштований —
// просто логує посилання в консоль (зручно на етапі розробки, не ламає флоу).
async function sendResetPasswordEmail(to, resetUrl) {
  if (!resend) {
    console.log(`[email] RESEND_API_KEY не налаштований. Посилання для скидання пароля (${to}): ${resetUrl}`);
    return;
  }

  await resend.emails.send({
    from: EMAIL_FROM,
    to,
    subject: "Скидання пароля — Wardrobe CRM",
    html: `
      <p>Хтось (сподіваємось, ти) запросив скидання пароля для акаунту Wardrobe CRM.</p>
      <p><a href="${resetUrl}">Натисни тут, щоб встановити новий пароль</a> (посилання дійсне 1 годину).</p>
      <p>Якщо це був не ти — просто ігноруй цей лист.</p>
    `,
  });
}

// Надсилає лист-запрошення менеджеру приєднатись до CRM бізнесу. Той самий підхід, що й
// у sendResetPasswordEmail — без RESEND_API_KEY просто логує посилання в консоль.
async function sendMemberInviteEmail(to, businessName, inviteUrl) {
  if (!resend) {
    console.log(`[email] RESEND_API_KEY не налаштований. Посилання-запрошення (${to}): ${inviteUrl}`);
    return;
  }

  await resend.emails.send({
    from: EMAIL_FROM,
    to,
    subject: `Запрошення до команди «${businessName}» — Wardrobe CRM`,
    html: `
      <p>Тебе запросили менеджером до CRM бізнесу «${businessName}» (Wardrobe CRM).</p>
      <p><a href="${inviteUrl}">Натисни тут, щоб встановити пароль і почати роботу</a>.</p>
      <p>Якщо це був не ти — просто ігноруй цей лист.</p>
    `,
  });
}

// Win-back лист неактивному клієнту (services/winback.js). stage: 1 (7 днів без заходу,
// м'яке нагадування) | 2 (14 днів, прямо питаємо, чи все ок, м'яко пропонуємо дзвінок) |
// 3 (30 днів, пряма пропозиція особистого дзвінка). Той самий підхід без RESEND_API_KEY —
// логуємо замість відправки, щоб локальна розробка не падала.
function winbackEmailContent(stage, name) {
  const greeting = name ? `Привіт, ${name}!` : "Привіт!";
  if (stage === 1) {
    return {
      subject: "Тебе давно не бачили в CRM 👋",
      html: `
        <p>${greeting} Минув тиждень з твого останнього заходу у Wardrobe CRM.</p>
        <p>Каталог товарів, чати з клієнтами й замовлення — усе на місці, чекає на тебе. Якщо просто нема часу чи забув(ла) — це нормально, буває.</p>
        <p><a href="${FRONTEND_URL}">Зайти в CRM →</a></p>
        <p>Якщо щось не працює чи заплуталось — просто дай відповідь на цей лист, розберемось.</p>
      `,
    };
  }
  if (stage === 2) {
    return {
      subject: "2 тижні тиші — усе гаразд?",
      html: `
        <p>${greeting} Уже 2 тижні тебе не було в Wardrobe CRM, і хочеться перевірити — усе ок?</p>
        <p>Буває, що щось не зрозуміло чи не так налаштовано, і замість шукати самому(ій) — простіше просто спитати. За 15–20 хвилин розберемось разом.</p>
        <p>${founderContactLine()}</p>
        <p>Якщо все гаразд і просто нема часу — теж нормально, тоді просто <a href="${FRONTEND_URL}">заходь, коли зручно</a>.</p>
      `,
    };
  }
  return {
    subject: "Місяць без CRM — давай на дзвінок?",
    html: `
      <p>${greeting} Минув місяць з останнього заходу — і я хочу особисто допомогти, а не просто нагадати про існування CRM.</p>
      <p>Пропоную короткий дзвінок (15–20 хв): розберемось, що не так, наладнаємо все під тебе і покажу, що нового з'явилось за цей час. Без жодних зобов'язань.</p>
      <p>${founderContactLine()}</p>
      <p>Якщо CRM вже не потрібна — теж дай знати і чесно скажи чому, це реально допомагає робити продукт кращим.</p>
    `,
  };
}

async function sendWinbackEmail(to, stage, name) {
  const { subject, html } = winbackEmailContent(stage, name);
  if (!resend) {
    console.log(`[email] RESEND_API_KEY не налаштований. Win-back лист стадії ${stage} (${to}): ${subject}`);
    return;
  }
  await resend.emails.send({ from: EMAIL_FROM, to, subject, html });
}

// Той самий текст, але plain-text для Telegram (без HTML) — services/winback.js.
function winbackTelegramText(stage, name) {
  const { subject, html } = winbackEmailContent(stage, name);
  const plain = html
    .replace(/<a href="([^"]+)">[^<]*<\/a>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n\n");
  return `${subject}\n\n${plain}`;
}

module.exports = { sendResetPasswordEmail, sendMemberInviteEmail, sendWinbackEmail, winbackTelegramText };
