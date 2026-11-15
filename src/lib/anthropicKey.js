const prisma = require("./prisma");

// Кожен бізнес, який хоче Jarvis (Claude) — а не безкоштовний DUM-E (Groq/Mistral) —
// підключає СВІЙ Anthropic API-ключ (Налаштування → AI-асистент, або "Інтеграції" →
// "Claude (Jarvis)", Integration type "anthropic"). Рахунок за токени йде НАПРЯМУ на його
// власний Anthropic-акаунт — жодних запитів більше не йде на спільний ключ власника
// платформи (process.env.ANTHROPIC_API_KEY). Немає підключеного ключа — усі AI-функції
// цього бізнесу автоматично і мовчки йдуть через безкоштовний Groq/Mistral, без спроби
// торкнутись чужого/спільного балансу.
async function getBusinessAnthropicKey(businessId) {
  const integration = await prisma.integration.findUnique({
    where: { businessId_type_accountKey: { businessId, type: "anthropic", accountKey: "default" } },
  });
  if (!integration?.connected) return null;
  return integration.credentials?.apiKey || null;
}

module.exports = { getBusinessAnthropicKey };
