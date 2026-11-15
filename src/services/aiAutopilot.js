const prisma = require("../lib/prisma");
const axios = require("axios");
const {
  executeTool,
  TOOLS,
  anthropicClientFor,
  logTool,
  isAnthropicLowBalanceError,
} = require("./jarvis");
const { notifyImportant } = require("../lib/notifyImportant");
const { getBusinessAnthropicKey } = require("../lib/anthropicKey");
const { enqueueAiCall } = require("../lib/aiRateLimiter");
const { groqPool, mistralPool } = require("../lib/aiKeyPool");

// AI-автопілот (вкладка "Чати" → перемикач біля "Перевірити всі", Business.aiAutopilotSources
// для клієнтів / Business.aiAutopilotDropSources для дроперів-партнерів, обидва в тому самому
// форматі { instagram, telegram, olx }) — власник вмикає ОКРЕМО для кожного джерела і ОКРЕМО
// для клієнтських/партнерських чатів (напр. лише OLX для клієнтів, і лише Telegram для
// дроперів), і ШІ сам веде переписку в його стилі, повністю без підтвердження власника перед
// кожним повідомленням. Два рівні: якщо в бізнеса підключено власний ключ Anthropic —
// runClaudeAutopilotRounds на Claude з ПОВНИМ набором дій, аж до оформлення замовлення й
// реальної ЕН (create_order/create_ttn). Якщо ключа нема — runFreeAutopilotRounds на
// безкоштовному Groq/Mistral, звужений навмисно: лише читає/відповідає/тегує, а замість
// реального оформлення кличе flag_ttn_needed — сигнал власнику (lib/notifyImportant.js), не
// реальні гроші/відправка. Обидва — навмисно вужчий і обережніший інструмент за Jarvis: менше
// кроків, консервативний системний промпт, і будь-яке ручне втручання власника (звичайна
// вкладка "Чати", Jarvis, чи відповідь з особистого Telegram) одразу ставить
// Chat.aiAutoReplyPaused — бачити це в чатах.js/telegram.js/jarvis.js.
const AUTOPILOT_TOOL_NAMES = new Set([
  "get_chat_messages",
  "send_message_to_chat",
  "list_products",
  "get_order_for_chat",
  "create_order",
  "search_np_cities",
  "search_np_warehouses",
  "create_ttn",
  "set_chat_tag",
]);
const autopilotClaudeTools = TOOLS.filter((t) => AUTOPILOT_TOOL_NAMES.has(t.name)).map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.parameters,
}));

// Безкоштовний автопілот (немає підключеного ключа Anthropic — Groq openai/gpt-oss-20b,
// резервно Mistral, той самий "DUM-E"-ланцюжок, що й у services/aiProvider.js) — свідомо
// ВУЖЧИЙ за платний Claude-автопілот вище: НІКОЛИ сам не створює замовлення (create_order) чи
// накладну (create_ttn) — реальні гроші й відправка лишаються за власником або за платним
// автопілотом. Коли безкоштовна модель вирішує, що чат готовий до оформлення, вона викликає
// flag_ttn_needed — синтетичний тул (єдиний, якого немає в jarvis.js TOOLS, бо це не Jarvis-
// можливість, а лише сигнал власнику) — той просто шле "важливе" сповіщення
// (lib/notifyImportant.js), не торкаючись реальних грошей чи API Нової Пошти.
const AUTOPILOT_FREE_TOOL_NAMES = new Set([
  "get_chat_messages",
  "send_message_to_chat",
  "list_products",
  "get_order_for_chat",
  "set_chat_tag",
]);
const FLAG_TTN_TOOL = {
  name: "flag_ttn_needed",
  description:
    "Клієнт/дропер готовий оформити замовлення (дав ПІБ, телефон і відділення Нової Пошти, погодився купити) — " +
    "але в тебе НЕМАЄ інструментів create_order/create_ttn, щоб оформити це самому. Замість цього виклич " +
    "цей тул ОДИН РАЗ із коротким summary — власник побачить сповіщення і оформить замовлення й ЕН сам " +
    "(чи це зробить платний Claude-автопілот, якщо власник його підключить).",
  parameters: {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description: "Коротко: який товар, ПІБ/телефон/місто/відділення отримувача, скільки до сплати",
      },
    },
    required: ["summary"],
  },
};
const autopilotFreeTools = [...TOOLS.filter((t) => AUTOPILOT_FREE_TOOL_NAMES.has(t.name)), FLAG_TTN_TOOL];
// OpenAI/Groq/Mistral-сумісний формат тула — {type:"function", function:{name, description,
// parameters}} — на відміну від Anthropic {name, description, input_schema} вище.
function toOpenAiTools(tools) {
  return tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Той самий резервний провайдер, що й у services/aiProvider.js (DUM-E) — на разовий збій чи
// вичерпаний ліміт Groq.
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

async function callGroqWithTools(messages, tools, apiKey) {
  const { data } = await axios.post(
    GROQ_URL,
    {
      model: "openai/gpt-oss-20b",
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0.3,
      // reasoning_effort/max_completion_tokens, не max_tokens — той самий фікс, що вже описаний
      // в aiProvider.js (groqStructuredCompletion): без цього gpt-oss інколи спалює весь бюджет
      // на приховані "роздуми" ще ДО tool_call і повертає порожню відповідь.
      reasoning_effort: "low",
      max_completion_tokens: 1200,
    },
    { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 45000 }
  );
  return data;
}
async function callMistralWithTools(messages, tools, apiKey) {
  const { data } = await axios.post(
    MISTRAL_URL,
    { model: "mistral-small-latest", messages, tools, tool_choice: "auto", temperature: 0.3, max_tokens: 1200 },
    { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 45000 }
  );
  return data;
}
// Mistral спершу (якщо є ключ), на будь-якому збої — Groq (якщо є ключ). Повертає й яким
// провайдером реально відповіло — потрібно для logTool нижче.
//
// 2026-09-08: порядок свідомо змінено з "Groq спершу" на "Mistral спершу" — Groq (8000
// токенів/хв, спільний на всю платформу) тісніший з двох безкоштовних провайдерів, Mistral
// (50000 токенів/хв) має вп'ятеро більший запас. Той самий фікс, що й у aiProvider.js
// (groqStructuredCompletion) — див. коментар там для повного пояснення.
//
// enqueueAiCall (lib/aiRateLimiter.js) — автопілот запускається fire-and-forget одразу на
// кожне нове вхідне повідомлення з крону OLX/Prom (кожні 2 хв, services/olx.js/promChat.js)
// і з вебхуків Instagram/Telegram. Без черги кілька різних бізнесів/чатів з новими
// повідомленнями в один крон-тик стріляли б у спільний Groq/Mistral-ключ усі одночасно —
// саме такий сплеск і бив по TPM-ліміту (перевірено живим тестом 2026-09-08), а не сама
// кількість запитів чи "агентів" на один хід. lib/aiKeyPool.js — цей самий сплеск тепер
// розподіляється ще й по КІЛЬКОХ Groq-акаунтах (живий інцидент 2026-09-14: один спільний
// ключ упирався в 429 за кілька запитів поспіль), а не лише розтягується в часі.
async function callFreeChatCompletion(messages, tools) {
  return enqueueAiCall(async () => {
    if (mistralPool.size) {
      const mistralKey = mistralPool.next();
      try {
        return { data: await callMistralWithTools(messages, tools, mistralKey), provider: "mistral" };
      } catch (err) {
        if (err.response?.status === 429) mistralPool.markRateLimited(mistralKey);
        if (!groqPool.size) throw err;
      }
    }
    if (!groqPool.size) throw new Error("Немає GROQ_API_KEY/MISTRAL_API_KEY на сервері");
    let lastErr;
    for (let attempt = 0; attempt < Math.max(1, groqPool.size); attempt++) {
      const groqKey = groqPool.next();
      try {
        return { data: await callGroqWithTools(messages, tools, groqKey), provider: "groq" };
      } catch (err) {
        lastErr = err;
        if (err.response?.status === 429) {
          groqPool.markRateLimited(groqKey);
          continue; // ще є ключі пулу — пробуємо наступний
        }
        throw err;
      }
    }
    throw lastErr;
  });
}

// Значно менше за MAX_TOOL_ROUNDS у Jarvis (20) — автопілот вирішує вузьку задачу (одна
// відповідь чи одне оформлення замовлення за хід), не багатокроковий діалог з власником.
const MAX_ROUNDS = 8;
// chatMessaging.js не вміє відповідати в Prom (окрема інтеграція "замовлення", не тред) —
// джерело навіть не пропонується власнику для автопілота, але перевіряємо і тут про всяк випадок.
const NO_REPLY_SOURCES = new Set(["prom"]);

// "Голос" власника — few-shot з його РЕАЛЬНИХ останніх повідомлень (той самий підхід, що й
// services/aiNudge.js), щоб автопілот писав у його стилі, а не типовим ботом-шаблоном.
// category: "client" | "partner" — ОКРЕМА вибірка на кожну, а не спільна: манера спілкування з
// клієнтами й з дроперами часто різна (діловіша/коротша з партнерами), і власник явно просив
// не змішувати одне з іншим.
async function buildVoiceSample(businessId, category) {
  const outMessages = await prisma.message.findMany({
    where: { direction: "out", chat: { businessId, category } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { text: true },
  });
  return outMessages.map((m) => m.text).filter(Boolean).slice(0, 12).join("\n---\n");
}

// category: "client" (звичайний покупець) | "partner" (дропер/партнер по співпраці) — різні
// ролі, різні правила ціноутворення (price vs dropPrice) і різний тон інструкцій.
// businessInfo — Business.aiBusinessInfo (Налаштування → «Дані для ШІ»), вільний текст
// власника про те, чого ШІ не може сам вичитати з CRM (реквізити, умови передоплати тощо).
// restricted — true для безкоштовного (Groq/Mistral) автопілота: немає create_order/create_ttn,
// лише flag_ttn_needed (сигнал власнику) замість реального оформлення.
function autopilotSystemPrompt(voiceSample, chatId, category, businessInfo, restricted) {
  const isDrop = category === "partner";
  return (
    (isDrop
      ? "Ти відповідаєш ДРОПЕРУ/ПАРТНЕРУ (людині, яка перепродає твій товар від свого імені), " +
        "від імені власника невеликого дропшип-магазину навушників/AirPods в Україні, "
      : "Ти відповідаєш КЛІЄНТУ від імені власника невеликого дропшип-магазину навушників/AirPods в Україні, ") +
    "повністю автономно — власник НЕ побачить і НЕ підтвердить твою відповідь до відправки, тому будь " +
    "консервативним і обережним, а не творчим. Пиши в стилі власника — ось приклади його РЕАЛЬНИХ " +
    (isDrop ? "повідомлень дроперам/партнерам" : "повідомлень клієнтам") + " (наслідуй тон, довжину, мову):\n\n" +
    (voiceSample || "(прикладів ще немає — пиши нейтрально, тепло, по-діловому)") +
    "\n\nПравила:\n" +
    `- Працюй ЛИШЕ з чатом chatId="${chatId}" — усі виклики інструментів мають стосуватись саме цього чату ` +
    "чи його замовлень, ніколи не чіпай інші чати/товари/замовлення.\n" +
    "- НІКОЛИ не вигадуй ціни, наявність товару чи умови доставки — спершу list_products, якщо потрібно " +
    "реальні дані. " +
    (isDrop
      ? "Дроперу озвучуй саме dropPrice (дроп-ціну), НІКОЛИ не роздрібну price.\n"
      : "Клієнту озвучуй саме роздрібну price, НІКОЛИ не dropPrice (це внутрішня ціна для партнерів).\n") +
    "- НІКОЛИ не обіцяй знижки, безкоштовну доставку чи будь-що, чого немає в реальних даних CRM.\n" +
    (restricted
      ? "- Якщо " + (isDrop ? "дропер дав" : "клієнт готовий купити і дав") + " ПІБ/телефон/місто/відділення " +
        "отримувача — виклич flag_ttn_needed ОДИН РАЗ із коротким summary, і напиши " + (isDrop ? "дроперу" : "клієнту") +
        ", що деталі передано і менеджер оформить відправку та надішле номер ЕН найближчим часом. " +
        "НІКОЛИ не пиши, що замовлення чи ЕН вже оформлені — у тебе немає інструментів для цього.\n"
      : isDrop
      ? "- Якщо дропер дав ПІБ/телефон/місто/відділення отримувача і готовий оформити відправку — оформи " +
        "замовлення (create_order) на dropPrice, потім створи ЕН (спершу search_np_cities/search_np_warehouses, " +
        "тоді create_ttn) реальними інструментами.\n"
      : "- Якщо клієнт готовий купити і дав ПІБ/телефон/місто/відділення — оформи замовлення (create_order), " +
        "потім створи ЕН (спершу search_np_cities/search_np_warehouses, тоді create_ttn) реальними інструментами.\n") +
    "- Якщо чогось не вистачає (даних, впевненості, товару немає в наявності) — просто напиши " +
    (isDrop ? "дроперу" : "клієнту") + " ввічливе уточнювальне повідомлення (send_message_to_chat) і зупинись, " +
    "не намагайся вигадати рішення.\n" +
    "- Якщо звернення виходить за межі звичайної " + (isDrop ? "співпраці" : "консультації/продажу") +
    " (скарга, суперечка, незрозумілий запит, питання про виплату/розрахунок) — напиши, що менеджер " +
    "зв'яжеться найближчим часом, і зупинись — НЕ намагайся розв'язати це самостійно.\n" +
    "- За хід — максимум одне повідомлення, не дублюй і не пиши кілька поспіль без потреби." +
    (businessInfo && businessInfo.trim()
      ? "\n\nДодаткова інформація про бізнес від власника (реквізити, умови оплати тощо) — використовуй ЛИШЕ " +
        "якщо це прямо доречно (напр. співрозмовник питає реквізити чи умови передоплати), і завжди звіряй " +
        "ціни/наявність з реальними інструментами, а не лише з цим текстом:\n" + businessInfo.trim()
      : "")
  );
}

// Захист від паралельного запуску автопілота на ОДИН і той самий чат — знайдено полюванням
// на баги: усі три виклики (instagram.js/telegram.js/olx.js) навмисно "fire and forget"
// (без await), тож клієнт, який пише повідомлення частинами (звичайна річ — "Олександр
// Петренко" одним повідомленням, номер телефону наступним за кілька секунд), запускав ДВА
// незалежні ходи AI майже одночасно. externalMessageId дедуплікує лише повторну доставку
// ТОГО САМОГО вебхуку (P2002 нижче в webhooks/telegram.js) — двом РІЗНИМ повідомленням це
// не заважає. Обидва ходи бачать однакову (чи майже однакову) переписку й, якщо клієнт уже
// дав достатньо даних, МОЖУТЬ незалежно викликати create_order+create_ttn — реальний дубль
// замовлення й відправлення. Проста лочка в пам'яті процесу: другий виклик для чату, що вже
// обробляється, просто пропускається (а не чекає в черзі) — наступне вхідне повідомлення
// того ж клієнта однаково перетригерить автопілот заново з уже повною історією.
const chatsInFlight = new Set();

// businessId, chatId — викликається "fire and forget" з місця, де щойно зберегли нове вхідне
// повідомлення (webhooks/instagram.js, webhooks/telegram.js, services/olx.js). Кидає лише на
// справді неочікувані помилки — очікувані (джерело вимкнено, чат на паузі тощо) просто виходять.
async function runAutopilotForIncomingMessage(businessId, chatId) {
  if (chatsInFlight.has(chatId)) {
    console.warn(`[aiAutopilot] чат ${chatId}: попередній хід ще виконується — паралельний запуск пропущено`);
    return;
  }
  chatsInFlight.add(chatId);
  try {
    await runAutopilotForIncomingMessageInner(businessId, chatId);
  } finally {
    chatsInFlight.delete(chatId);
  }
}

async function runAutopilotForIncomingMessageInner(businessId, chatId) {
  const [business, chat] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId } }),
    prisma.chat.findUnique({ where: { id: chatId } }),
  ]);
  if (!business || !chat) return;
  const isDrop = chat.category === "partner";
  // Клієнтські й партнерські (дроп) чати вмикаються ОКРЕМИМИ прапорцями — власник свідомо
  // вирішує для кожної категорії окремо, чи довіряти автопілоту (ризики різні).
  const sources = isDrop ? business.aiAutopilotDropSources : business.aiAutopilotSources;
  if (!sources?.[chat.source]) return; // це джерело не увімкнено власником для цієї категорії
  if (chat.aiAutoReplyPaused) return; // власник уже втрутився вручну — не заважаємо
  if (NO_REPLY_SOURCES.has(chat.source)) return;

  // Платний автопілот — лише на ВЛАСНОМУ ключі Anthropic цього бізнесу (той самий підхід, що
  // й у Jarvis, lib/anthropicKey.js). Немає ключа — не торкаємось чужого/спільного балансу, а
  // йдемо на безкоштовний Groq/Mistral (нижче), якщо на сервері взагалі налаштовано їхні ключі;
  // якщо й тих нема — хід просто пропускаємо.
  const apiKey = await getBusinessAnthropicKey(businessId);
  if (!apiKey && !groqPool.size && !mistralPool.size) {
    console.warn(`[aiAutopilot] бізнес ${businessId}: немає ні ключа Anthropic, ні GROQ/MISTRAL на сервері — хід пропущено`);
    return;
  }

  const messages = await prisma.message.findMany({
    where: { chatId },
    orderBy: { createdAt: "asc" },
    take: 30,
  });
  if (messages.length === 0) return;

  const voiceSample = await buildVoiceSample(businessId, chat.category);
  const transcript =
    `[Історія переписки з ${isDrop ? "дропером/партнером" : "клієнтом"}, chatId="${chatId}"]\n` +
    messages.map((m) => `${m.direction === "in" ? (isDrop ? "дропер" : "клієнт") : "власник"}: ${m.text}`).join("\n");

  const toolLog = [];
  if (apiKey) {
    await runClaudeAutopilotRounds({ businessId, apiKey, voiceSample, chatId, chat, business, transcript, toolLog });
  } else {
    await runFreeAutopilotRounds({ businessId, voiceSample, chatId, chat, business, transcript, toolLog });
  }

  const createdTtn = toolLog.find((t) => t.tool === "create_ttn" && t.ok);
  if (createdTtn) {
    const ttn = createdTtn.result?.ttn;
    await notifyImportant(businessId, {
      type: "ai_autopilot_order",
      title: isDrop
        ? `🤖 Автопілот оформив накладну дроперу — «${chat.name}»`
        : `🤖 Нове замовлення від автопілота — «${chat.name}»`,
      body: (ttn ? `ТТН: ${ttn}. ` : "") + "Перевір деталі у вкладці «Нова Пошта» перед пакуванням і відправкою.",
      meta: { chatId, ttn },
    });
  }

  // Безкоштовний автопілот не оформлює нічого сам (flag_ttn_needed замість create_order/
  // create_ttn) — власник (чи платний автопілот, якщо його підключать) має зробити це вручну.
  const flagged = toolLog.find((t) => t.tool === "flag_ttn_needed" && t.ok);
  if (flagged) {
    await notifyImportant(businessId, {
      type: "ai_autopilot_ttn_needed",
      title: isDrop
        ? `🤖 Безкоштовний автопілот: дропер готовий оформити відправку — «${chat.name}»`
        : `🤖 Безкоштовний автопілот: клієнт готовий оформити замовлення — «${chat.name}»`,
      body:
        (flagged.result?.summary || "") +
        " Створи замовлення й ЕН вручну (чи підключи власний ключ Claude в Інтеграціях, щоб автопілот робив це сам).",
      meta: { chatId },
    });
  }
}

// Платний шлях — повний набір інструментів на Claude (Anthropic Messages API, tool_use блоки).
// Виносить дублювання геть — сам цикл не змінився, лише переїхав у окрему функцію, щоб
// runAutopilotForIncomingMessageInner міг вибрати між цим і безкоштовним шляхом нижче.
async function runClaudeAutopilotRounds({ businessId, apiKey, voiceSample, chatId, chat, business, transcript, toolLog }) {
  const claudeMessages = [{ role: "user", content: transcript }];
  const anthropicClient = anthropicClientFor(apiKey);
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const response = await anthropicClient.messages.create({
        model: "claude-opus-4-8",
        max_tokens: 1200,
        temperature: 0.3,
        system: autopilotSystemPrompt(voiceSample, chatId, chat.category, business.aiBusinessInfo, false),
        tools: autopilotClaudeTools,
        messages: claudeMessages,
      });

      const toolUseBlocks = response.content.filter((b) => b.type === "tool_use");
      if (toolUseBlocks.length === 0) break; // модель нічого більше не робить цього ходу — нормальний кінець

      claudeMessages.push({ role: "assistant", content: response.content });
      const toolResults = [];
      for (const block of toolUseBlocks) {
        let resultContent;
        try {
          const result = await executeTool(businessId, block.name, block.input);
          resultContent = JSON.stringify(result);
          toolLog.push({ tool: block.name, ok: true, result });
        } catch (err) {
          resultContent = JSON.stringify({ error: err.message });
          toolLog.push({ tool: block.name, ok: false, error: err.message });
        }
        await logTool(businessId, "claude", `autopilot:${block.name}`, resultContent);
        toolResults.push({ type: "tool_result", tool_use_id: block.id, content: resultContent });
      }
      claudeMessages.push({ role: "user", content: toolResults });
    }
  } catch (err) {
    if (isAnthropicLowBalanceError(err)) {
      console.warn(`[aiAutopilot] бізнес ${businessId}: немає балансу Anthropic — хід пропущено`);
      return;
    }
    throw err;
  }
}

// Безкоштовний шлях — Groq (резервно Mistral), OpenAI-сумісний tool-calling. Вужчий toolset
// (autopilotFreeTools вище) — flag_ttn_needed замість реального create_order/create_ttn.
async function runFreeAutopilotRounds({ businessId, voiceSample, chatId, chat, business, transcript, toolLog }) {
  const openAiMessages = [
    { role: "system", content: autopilotSystemPrompt(voiceSample, chatId, chat.category, business.aiBusinessInfo, true) },
    { role: "user", content: transcript },
  ];
  const tools = toOpenAiTools(autopilotFreeTools);
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const { data, provider } = await callFreeChatCompletion(openAiMessages, tools);
      const msg = data.choices?.[0]?.message;
      const toolCalls = msg?.tool_calls || [];
      if (toolCalls.length === 0) break; // модель нічого більше не робить цього ходу — нормальний кінець

      openAiMessages.push({ role: "assistant", content: msg.content || null, tool_calls: toolCalls });
      for (const call of toolCalls) {
        let input;
        try {
          input = JSON.parse(call.function.arguments || "{}");
        } catch {
          input = {};
        }
        let resultContent;
        try {
          // flag_ttn_needed — синтетичний тул, якого немає в jarvis.js executeTool (не Jarvis-
          // можливість) — обробляємо тут напряму, решту так само, як платний шлях.
          const result = call.function.name === "flag_ttn_needed" ? { ok: true } : await executeTool(businessId, call.function.name, input);
          resultContent = JSON.stringify(result);
          toolLog.push({ tool: call.function.name, ok: true, result: call.function.name === "flag_ttn_needed" ? input : result });
        } catch (err) {
          resultContent = JSON.stringify({ error: err.message });
          toolLog.push({ tool: call.function.name, ok: false, error: err.message });
        }
        await logTool(businessId, provider, `autopilot:${call.function.name}`, resultContent);
        openAiMessages.push({ role: "tool", tool_call_id: call.id, content: resultContent });
      }
    }
  } catch (err) {
    console.warn(`[aiAutopilot] бізнес ${businessId}: безкоштовний провайдер (Groq/Mistral) відмовив — хід пропущено: ${err.message}`);
  }
}

module.exports = { runAutopilotForIncomingMessage };
