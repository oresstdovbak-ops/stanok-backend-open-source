const { Resend } = require("resend");

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const EMAIL_FROM = process.env.EMAIL_FROM || "Wardrobe CRM <onboarding@resend.dev>";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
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

module.exports = { sendResetPasswordEmail, sendMemberInviteEmail };
