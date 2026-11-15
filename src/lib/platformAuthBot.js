const axios = require("axios");

// Той самий бот, що вже слугує запасним варіантом для DEFAULT_BUSINESS_ID у
// webhooks/telegram.js/lib/notifyImportant.js (TELEGRAM_BOT_TOKEN) — тепер додатково working
// як "бот платформи" для прив'язки Telegram при реєстрації/у Налаштуваннях і доставки коду
// відновлення пароля. Не новий бот: власник і так має цей токен налаштованим, а створювати
// ще один окремо через @BotFather заради самого лише auth — зайва складність для MVP.
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

let cachedUsername = null;

function isConfigured() {
  return Boolean(BOT_TOKEN);
}

// Юзернейм бота потрібен лише для побудови посилання t.me/<username>?start=<code> —
// кешуємо в пам'яті процесу (не міняється, поки не переставили токен), щоб не бити getMe
// на кожну реєстрацію/запит прив'язки.
async function getBotUsername() {
  if (!BOT_TOKEN) return null;
  if (cachedUsername) return cachedUsername;
  const { data } = await axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`, { timeout: 15000 });
  if (!data.ok) throw new Error("Telegram getMe: " + JSON.stringify(data));
  cachedUsername = data.result.username;
  return cachedUsername;
}

async function buildLinkUrl(linkCode) {
  const username = await getBotUsername();
  if (!username) return null;
  return `https://t.me/${username}?start=${linkCode}`;
}

async function sendMessage(chatId, text) {
  if (!BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN не налаштовано");
  await axios.post(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    { chat_id: chatId, text },
    { timeout: 20000 }
  );
}

module.exports = { isConfigured, getBotUsername, buildLinkUrl, sendMessage };
