const { normalizePhone } = require("./phone");

// Реєстрація/логін/відновлення пароля приймають ОДНЕ поле "контакт" замість окремого email —
// власник може ввести email, телефон або Telegram-юзернейм (з "@" попереду), а це визначає,
// у яке поле Business його зберегти й куди потім слати код відновлення пароля
// (routes/auth.js). Порядок перевірки важливий: "@юзернейм" перевіряємо ПЕРШИМ (email теж
// містить "@", але лише telegram-варіант починається з нього як з першого символу).
function classifyContact(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;

  if (value.startsWith("@")) {
    const username = value.slice(1);
    // Правила Telegram: 5-32 символи, латиниця/цифри/підкреслення.
    if (!/^[a-zA-Z0-9_]{5,32}$/.test(username)) return null;
    return { type: "telegram", value: username.toLowerCase() };
  }

  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    return { type: "email", value: value.toLowerCase() };
  }

  const digits = value.replace(/\D/g, "");
  if (digits.length >= 9) {
    return { type: "phone", value: normalizePhone(value) };
  }

  return null;
}

// { email } | { phone } | { telegramUsername } — для findFirst/findUnique по Business.
function contactWhere(contact) {
  if (contact.type === "email") return { email: contact.value };
  if (contact.type === "phone") return { phone: contact.value };
  return { telegramUsername: contact.value };
}

module.exports = { classifyContact, contactWhere };
