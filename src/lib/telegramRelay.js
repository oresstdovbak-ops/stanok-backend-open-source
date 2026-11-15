const axios = require("axios");
const prisma = require("./prisma");

const SOURCE_LABEL = { instagram: "Instagram", telegram: "Telegram", olx: "OLX", prom: "Prom" };

// Пересилаємо з parse_mode: "HTML" (нижче) — заголовок і назву оголошення виділяємо жирним,
// щоб акаунт (мультиакаунт — кілька OLX/Instagram/Prom на бізнес) не губився серед звичайного
// тексту. Без екранування текст/ім'я клієнта чи назва оголошення з символами "<"/"&" зламали
// б розмітку самого повідомлення (Telegram віддав би 400 Bad Request замість надсилання).
function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Пересилає ОДНЕ нове вхідне повідомлення клієнта (з будь-якого підключеного каналу —
// OLX/Instagram/Telegram/Prom, усі акаунти) в особистий Telegram власника — той самий
// chat_id, що й для "важливих" сповіщень (Business.ownerTelegramChatId, прив'язується
// командою "/сповіщення" у webhooks/telegram.js), лише за іншим перемикачем
// (notifyIncomingChatsViaTelegram), бо це геть інший обсяг і смисл сповіщень. Викликається
// best-effort одразу після збереження нового вхідного Message — з services/olx.js,
// webhooks/instagram.js, webhooks/telegram.js, services/promChat.js. Reply на це саме
// повідомлення в Telegram резолвиться назад у потрібний чат через TelegramChatRelay,
// створений тут (webhooks/telegram.js читає його при обробці вхідного Reply).
async function forwardIncomingMessageToOwnerTelegram(businessId, chat, message) {
  // Повідомлення, що прийшло З Telegram, не пересилаємо в Telegram — воно й так вже в
  // Telegram-акаунті власника (в чаті самого бізнес-бота), пересилка була б дублем без сенсу.
  if (chat.source === "telegram") return;

  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business?.notifyIncomingChatsViaTelegram || !business.ownerTelegramChatId) return;

  const integration = chat.integrationId ? await prisma.integration.findUnique({ where: { id: chat.integrationId } }) : null;

  // Не пересилати заднім числом: OLX/Prom тягнуть повідомлення періодичним опитуванням і
  // можуть за один синк принести пачку СТАРИХ (реально) повідомлень — щойно ввімкнений
  // перемикач інакше одразу заспамив би Telegram усією історією переписок. Межа —
  // ПІЗНІШЕ з двох: коли перемикач востаннє увімкнули, чи коли підключили сам акаунт (щоб
  // так само не спамило історією, коли акаунт підключають ПІСЛЯ того, як перемикач уже on).
  const cutoffs = [business.notifyIncomingChatsViaTelegramEnabledAt, integration?.connectedAt].filter(Boolean);
  if (cutoffs.length) {
    const cutoff = new Date(Math.max(...cutoffs.map((d) => new Date(d).getTime())));
    const occurredAt = message.occurredAt ? new Date(message.occurredAt) : new Date();
    if (occurredAt < cutoff) return;
  }

  // Завжди через ДЕФОЛТНОГО бота бізнесу (той самий, куди власник писав "/сповіщення") —
  // незалежно від того, з якого каналу/акаунту прийшло саме це повідомлення клієнта.
  const ownerBotIntegration = await prisma.integration.findUnique({
    where: { businessId_type_accountKey: { businessId, type: "telegram", accountKey: "default" } },
  });
  const botToken = ownerBotIntegration?.credentials?.botToken || process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;

  const sourceLabel = SOURCE_LABEL[chat.source] || chat.source;
  // "акаунт «...»" явно, а не просто через " · " — мультиакаунт (кілька OLX/Instagram/Prom
  // на один бізнес) інакше легко сплутати: незрозуміло, чи це назва акаунту, чи ще щось.
  const header = integration?.label ? `${sourceLabel} · акаунт «${escapeHtml(integration.label)}»` : sourceLabel;
  const time = (message.occurredAt ? new Date(message.occurredAt) : new Date()).toLocaleString("uk-UA", {
    timeZone: "Europe/Kyiv",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  // Рядок про оголошення — лише коли є що показати (OLX; для Prom/Instagram/Telegram
  // advertTitle не передається взагалі, рядок просто не додається).
  const advertLine = message.advertTitle
    ? `\n📦 ${escapeHtml(message.advertTitle)}${message.advertPrice ? ` · ${escapeHtml(message.advertPrice)} ${escapeHtml(message.advertCurrency || "")}`.trimEnd() : ""}\n`
    : "";
  const text =
    `💬 <b>${header}</b>\n${escapeHtml(chat.name)}: ${escapeHtml(message.text)}\n` +
    advertLine +
    `\n🕒 ${time} · Reply на це повідомлення, щоб відповісти клієнту`;

  let sentMessageId;
  try {
    const { data } = await axios.post(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      { chat_id: business.ownerTelegramChatId, text, parse_mode: "HTML" },
      { timeout: 20000 }
    );
    sentMessageId = data?.result?.message_id;
  } catch (err) {
    console.warn(
      `[telegramRelay] не вдалось переслати повідомлення (бізнес ${businessId}, чат ${chat.id}):`,
      err.response?.data || err.message
    );
    return;
  }

  if (sentMessageId == null) return;
  await prisma.telegramChatRelay
    .create({ data: { businessId, telegramMessageId: String(sentMessageId), chatId: chat.id } })
    .catch((err) => console.warn(`[telegramRelay] не вдалось зберегти relay (бізнес ${businessId}):`, err.message));
}

module.exports = { forwardIncomingMessageToOwnerTelegram };
