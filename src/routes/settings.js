const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../lib/auth");

const router = asyncRouter();
router.use(requireAuth);

const VALID_LANGS = ["uk", "ru", "en"];
const VALID_AI_PROVIDERS = ["claude", "groq"];
const VALID_REPORT_MODES = ["off", "local", "sheets"];
const VALID_FOP_GROUPS = ["2", "3"];

// PATCH /api/settings — { language?, aiProvider?, autoShipMessageEnabled?, autoShipMessageTemplate?,
// autoShipDropMessageEnabled?, autoShipDropMessageTemplate?, autoReportMode?, autoReportPath?,
// fopEnabled?, fopGroup?, fopFixedTaxMonthly?, fopEsvMonthly?, fopTaxRate? } — мова інтерфейсу,
// AI-провайдер для аналізу чатів, автоповідомлення клієнту й окремо дроперу при створенні ТТН,
// автозвіт у Excel і статус ФОП, зберігаються на бізнесі, щоб синхронізуватись між пристроями.
// Усі поля необов'язкові, але хоч одне потрібне.
router.patch("/", async (req, res) => {
  const {
    language,
    aiProvider,
    autoShipMessageEnabled,
    autoShipMessageTemplate,
    autoShipDropMessageEnabled,
    autoShipDropMessageTemplate,
    autoReportMode,
    autoReportPath,
    fopEnabled,
    fopGroup,
    fopFixedTaxMonthly,
    fopEsvMonthly,
    fopTaxRate,
    aiNudgeEnabled,
    aiAutopilotSources,
    aiAutopilotDropSources,
    aiBusinessInfo,
    autoGreetEnabled,
    autoGreetPerPlatform,
    autoGreetTemplate,
    autoGreetPlatforms,
    autoGreetTemplates,
    notifyImportantViaJarvis,
    notifyImportantViaTelegram,
    notifyIncomingChatsViaTelegram,
    ownerTelegramChatId,
    reorderAnalysisEnabled,
    reorderLeadDays,
    reorderWindowDays,
    serviceStuffEnabled,
    supplyBindableCategories,
    supplyCategories,
    leadsReportEnabled,
    leadsReportMode,
    leadsReportPath,
    leadsReportPlatforms,
    leadsReportPerPlatform,
    leadsReportDays,
    leadsReportDailyMode,
    detailedStatsEnabled,
  } = req.body;
  if (
    language === undefined &&
    aiProvider === undefined &&
    autoShipMessageEnabled === undefined &&
    autoShipMessageTemplate === undefined &&
    autoShipDropMessageEnabled === undefined &&
    autoShipDropMessageTemplate === undefined &&
    autoReportMode === undefined &&
    autoReportPath === undefined &&
    fopEnabled === undefined &&
    fopGroup === undefined &&
    fopFixedTaxMonthly === undefined &&
    fopEsvMonthly === undefined &&
    fopTaxRate === undefined &&
    aiNudgeEnabled === undefined &&
    aiAutopilotSources === undefined &&
    aiAutopilotDropSources === undefined &&
    aiBusinessInfo === undefined &&
    autoGreetEnabled === undefined &&
    autoGreetPerPlatform === undefined &&
    autoGreetTemplate === undefined &&
    autoGreetPlatforms === undefined &&
    autoGreetTemplates === undefined &&
    notifyImportantViaJarvis === undefined &&
    notifyImportantViaTelegram === undefined &&
    notifyIncomingChatsViaTelegram === undefined &&
    ownerTelegramChatId === undefined &&
    reorderAnalysisEnabled === undefined &&
    reorderLeadDays === undefined &&
    serviceStuffEnabled === undefined &&
    supplyBindableCategories === undefined &&
    supplyCategories === undefined &&
    reorderWindowDays === undefined &&
    leadsReportEnabled === undefined &&
    leadsReportMode === undefined &&
    leadsReportPath === undefined &&
    leadsReportPlatforms === undefined &&
    leadsReportPerPlatform === undefined &&
    leadsReportDays === undefined &&
    leadsReportDailyMode === undefined &&
    detailedStatsEnabled === undefined
  ) {
    return res.status(400).json({
      error:
        "Потрібне хоча б одне з полів: language, aiProvider, autoShipMessageEnabled, autoShipMessageTemplate, autoShipDropMessageEnabled, autoShipDropMessageTemplate, autoReportMode, autoReportPath, fopEnabled, fopGroup, fopFixedTaxMonthly, fopEsvMonthly, fopTaxRate, aiNudgeEnabled, aiAutopilotSources, aiAutopilotDropSources, aiBusinessInfo, autoGreetEnabled, autoGreetPerPlatform, autoGreetTemplate, autoGreetPlatforms, autoGreetTemplates, notifyImportantViaJarvis, notifyImportantViaTelegram, ownerTelegramChatId, reorderAnalysisEnabled, reorderLeadDays, serviceStuffEnabled, leadsReportEnabled, leadsReportMode, leadsReportPath, leadsReportPlatforms, detailedStatsEnabled",
    });
  }
  if (aiNudgeEnabled !== undefined && typeof aiNudgeEnabled !== "boolean") {
    return res.status(400).json({ error: "aiNudgeEnabled має бути true/false" });
  }
  if (aiAutopilotSources !== undefined && aiAutopilotSources !== null && typeof aiAutopilotSources !== "object") {
    return res.status(400).json({ error: "aiAutopilotSources має бути об'єктом { instagram, telegram, olx }" });
  }
  if (
    aiAutopilotDropSources !== undefined &&
    aiAutopilotDropSources !== null &&
    typeof aiAutopilotDropSources !== "object"
  ) {
    return res.status(400).json({ error: "aiAutopilotDropSources має бути об'єктом { instagram, telegram, olx }" });
  }
  if (aiBusinessInfo !== undefined && aiBusinessInfo !== null) {
    if (typeof aiBusinessInfo !== "string") {
      return res.status(400).json({ error: "aiBusinessInfo має бути текстом" });
    }
    if (aiBusinessInfo.length > 4000) {
      return res.status(400).json({ error: "aiBusinessInfo — максимум 4000 символів" });
    }
  }
  const AUTO_GREET_PLATFORMS = ["instagram", "telegram", "olx", "prom"];
  if (autoGreetEnabled !== undefined && typeof autoGreetEnabled !== "boolean") {
    return res.status(400).json({ error: "autoGreetEnabled має бути true/false" });
  }
  if (autoGreetPerPlatform !== undefined && typeof autoGreetPerPlatform !== "boolean") {
    return res.status(400).json({ error: "autoGreetPerPlatform має бути true/false" });
  }
  if (autoGreetTemplate !== undefined) {
    if (typeof autoGreetTemplate !== "string" || !autoGreetTemplate.trim()) {
      return res.status(400).json({ error: "autoGreetTemplate не може бути порожнім" });
    }
    if (autoGreetTemplate.length > 1000) {
      return res.status(400).json({ error: "autoGreetTemplate — максимум 1000 символів" });
    }
  }
  if (autoGreetPlatforms !== undefined) {
    if (autoGreetPlatforms === null || typeof autoGreetPlatforms !== "object" || Array.isArray(autoGreetPlatforms)) {
      return res.status(400).json({ error: "autoGreetPlatforms має бути об'єктом { instagram, telegram, olx, prom }" });
    }
    const badKey = Object.keys(autoGreetPlatforms).find((k) => !AUTO_GREET_PLATFORMS.includes(k));
    if (badKey) {
      return res.status(400).json({ error: `autoGreetPlatforms: невідома платформа "${badKey}"` });
    }
  }
  if (autoGreetTemplates !== undefined) {
    if (autoGreetTemplates === null || typeof autoGreetTemplates !== "object" || Array.isArray(autoGreetTemplates)) {
      return res.status(400).json({ error: "autoGreetTemplates має бути об'єктом { instagram, telegram, olx, prom }" });
    }
    for (const [key, val] of Object.entries(autoGreetTemplates)) {
      if (!AUTO_GREET_PLATFORMS.includes(key)) {
        return res.status(400).json({ error: `autoGreetTemplates: невідома платформа "${key}"` });
      }
      if (typeof val !== "string") {
        return res.status(400).json({ error: `autoGreetTemplates.${key} має бути текстом` });
      }
      if (val.length > 1000) {
        return res.status(400).json({ error: `autoGreetTemplates.${key} — максимум 1000 символів` });
      }
    }
  }
  if (notifyImportantViaJarvis !== undefined && typeof notifyImportantViaJarvis !== "boolean") {
    return res.status(400).json({ error: "notifyImportantViaJarvis має бути true/false" });
  }
  if (notifyImportantViaTelegram !== undefined && typeof notifyImportantViaTelegram !== "boolean") {
    return res.status(400).json({ error: "notifyImportantViaTelegram має бути true/false" });
  }
  if (notifyIncomingChatsViaTelegram !== undefined && typeof notifyIncomingChatsViaTelegram !== "boolean") {
    return res.status(400).json({ error: "notifyIncomingChatsViaTelegram має бути true/false" });
  }
  // Прив'язку задає лише сам Telegram-бот (команда "/сповіщення", webhooks/telegram.js) — з
  // фронтенду дозволено тільки прибрати її (null), не підставити довільний chat_id.
  if (ownerTelegramChatId !== undefined && ownerTelegramChatId !== null) {
    return res.status(400).json({ error: "ownerTelegramChatId можна лише прибрати (null) — прив'язка відбувається через команду «/сповіщення» боту в Telegram" });
  }
  if (reorderAnalysisEnabled !== undefined && typeof reorderAnalysisEnabled !== "boolean") {
    return res.status(400).json({ error: "reorderAnalysisEnabled має бути true/false" });
  }
  if (reorderLeadDays !== undefined && (Number(reorderLeadDays) < 1 || Number(reorderLeadDays) > 180)) {
    return res.status(400).json({ error: "reorderLeadDays має бути від 1 до 180" });
  }
  if (reorderWindowDays !== undefined && (Number(reorderWindowDays) < 3 || Number(reorderWindowDays) > 365)) {
    return res.status(400).json({ error: "reorderWindowDays має бути від 3 до 365" });
  }
  if (serviceStuffEnabled !== undefined && typeof serviceStuffEnabled !== "boolean") {
    return res.status(400).json({ error: "serviceStuffEnabled має бути true/false" });
  }
  if (supplyCategories !== undefined) {
    if (!Array.isArray(supplyCategories) || supplyCategories.some((c) => typeof c !== "string" || !c.trim())) {
      return res.status(400).json({ error: "supplyCategories має бути масивом непорожніх рядків" });
    }
    if (supplyCategories.length === 0) {
      return res.status(400).json({ error: "Має лишитись хоча б одна категорія" });
    }
  }
  if (supplyBindableCategories !== undefined) {
    if (!Array.isArray(supplyBindableCategories) || supplyBindableCategories.some((c) => typeof c !== "string")) {
      return res.status(400).json({ error: "supplyBindableCategories має бути масивом рядків" });
    }
    // Прив'язана категорія має існувати в списку категорій — беремо новий список, якщо він
    // теж редагується в цьому ж запиті, інакше поточний список бізнесу.
    const knownCategories =
      supplyCategories !== undefined
        ? supplyCategories
        : (await prisma.business.findUnique({ where: { id: req.businessId }, select: { supplyCategories: true } }))
            ?.supplyCategories || [];
    if (supplyBindableCategories.some((c) => !knownCategories.includes(c))) {
      return res.status(400).json({ error: "supplyBindableCategories містить категорію, якої немає в supplyCategories" });
    }
  }
  if (leadsReportEnabled !== undefined && typeof leadsReportEnabled !== "boolean") {
    return res.status(400).json({ error: "leadsReportEnabled має бути true/false" });
  }
  if (leadsReportPerPlatform !== undefined && typeof leadsReportPerPlatform !== "boolean") {
    return res.status(400).json({ error: "leadsReportPerPlatform має бути true/false" });
  }
  if (
    leadsReportDays !== undefined &&
    (typeof leadsReportDays !== "number" || leadsReportDays < 0 || ![7, 30, 90, 0].includes(leadsReportDays))
  ) {
    return res.status(400).json({ error: "leadsReportDays має бути одним з: 7, 30, 90 або 0 (вся історія)" });
  }
  if (leadsReportDailyMode !== undefined && !["combined", "perPlatform"].includes(leadsReportDailyMode)) {
    return res.status(400).json({ error: "leadsReportDailyMode має бути одним з: combined, perPlatform" });
  }
  if (leadsReportMode !== undefined && !["off", "local", "sheets"].includes(leadsReportMode)) {
    return res.status(400).json({ error: "leadsReportMode має бути одним з: off, local, sheets" });
  }
  if (leadsReportMode === "local" && !leadsReportPath) {
    return res.status(400).json({ error: "Для локального звіту по лідах потрібно вказати папку (leadsReportPath)" });
  }
  if (detailedStatsEnabled !== undefined && typeof detailedStatsEnabled !== "boolean") {
    return res.status(400).json({ error: "detailedStatsEnabled має бути true/false" });
  }
  if (leadsReportPlatforms !== undefined) {
    if (
      !Array.isArray(leadsReportPlatforms) ||
      leadsReportPlatforms.length === 0 ||
      leadsReportPlatforms.some((p) => !["instagram", "telegram", "prom", "olx"].includes(p))
    ) {
      return res.status(400).json({ error: "leadsReportPlatforms має бути непорожнім масивом з: instagram, telegram, prom, olx" });
    }
  }
  if (language !== undefined && !VALID_LANGS.includes(language)) {
    return res.status(400).json({ error: `language має бути одним з: ${VALID_LANGS.join(", ")}` });
  }
  if (aiProvider !== undefined && !VALID_AI_PROVIDERS.includes(aiProvider)) {
    return res.status(400).json({ error: `aiProvider має бути одним з: ${VALID_AI_PROVIDERS.join(", ")}` });
  }
  if (autoShipMessageEnabled !== undefined && typeof autoShipMessageEnabled !== "boolean") {
    return res.status(400).json({ error: "autoShipMessageEnabled має бути true/false" });
  }
  if (autoShipMessageTemplate !== undefined && !autoShipMessageTemplate.trim()) {
    return res.status(400).json({ error: "autoShipMessageTemplate не може бути порожнім" });
  }
  if (autoShipDropMessageEnabled !== undefined && typeof autoShipDropMessageEnabled !== "boolean") {
    return res.status(400).json({ error: "autoShipDropMessageEnabled має бути true/false" });
  }
  if (autoShipDropMessageTemplate !== undefined && !autoShipDropMessageTemplate.trim()) {
    return res.status(400).json({ error: "autoShipDropMessageTemplate не може бути порожнім" });
  }
  if (autoReportMode !== undefined && !VALID_REPORT_MODES.includes(autoReportMode)) {
    return res.status(400).json({ error: `autoReportMode має бути одним з: ${VALID_REPORT_MODES.join(", ")}` });
  }
  if (autoReportMode === "local" && !autoReportPath) {
    return res.status(400).json({ error: "Для локального автозвіту потрібно вказати папку (autoReportPath)" });
  }
  if (fopEnabled !== undefined && typeof fopEnabled !== "boolean") {
    return res.status(400).json({ error: "fopEnabled має бути true/false" });
  }
  if (fopGroup !== undefined && fopGroup !== null && !VALID_FOP_GROUPS.includes(fopGroup)) {
    return res.status(400).json({ error: `fopGroup має бути одним з: ${VALID_FOP_GROUPS.join(", ")}` });
  }
  // ФОП необов'язковий (не в усіх продавців він є), але якщо власник вмикає його — має
  // одразу вказати групу, інакше податок порахувати нема з чого.
  const enablingNow = fopEnabled === true;
  const targetGroup = fopGroup !== undefined ? fopGroup : undefined;
  if (enablingNow && !targetGroup) {
    return res.status(400).json({ error: "Для ФОП потрібно вказати групу (2 або 3)" });
  }
  if (fopFixedTaxMonthly !== undefined && fopFixedTaxMonthly !== null && Number(fopFixedTaxMonthly) < 0) {
    return res.status(400).json({ error: "fopFixedTaxMonthly не може бути відʼємним" });
  }
  if (fopEsvMonthly !== undefined && fopEsvMonthly !== null && Number(fopEsvMonthly) < 0) {
    return res.status(400).json({ error: "fopEsvMonthly не може бути відʼємним" });
  }
  if (fopTaxRate !== undefined && (Number(fopTaxRate) < 0 || Number(fopTaxRate) > 100)) {
    return res.status(400).json({ error: "fopTaxRate має бути від 0 до 100" });
  }
  // language — спільна, безпечна для команди (просто мова інтерфейсу); решта —
  // налаштування бізнесу, міняти може лише власник.
  if (
    req.memberId &&
    (aiProvider !== undefined ||
      autoShipMessageEnabled !== undefined ||
      autoShipMessageTemplate !== undefined ||
      autoShipDropMessageEnabled !== undefined ||
      autoShipDropMessageTemplate !== undefined ||
      autoReportMode !== undefined ||
      autoReportPath !== undefined ||
      fopEnabled !== undefined ||
      fopGroup !== undefined ||
      fopFixedTaxMonthly !== undefined ||
      fopEsvMonthly !== undefined ||
      fopTaxRate !== undefined ||
      aiNudgeEnabled !== undefined ||
      aiAutopilotSources !== undefined ||
      aiAutopilotDropSources !== undefined ||
      aiBusinessInfo !== undefined ||
      autoGreetEnabled !== undefined ||
      autoGreetPerPlatform !== undefined ||
      autoGreetTemplate !== undefined ||
      autoGreetPlatforms !== undefined ||
      autoGreetTemplates !== undefined ||
      notifyImportantViaJarvis !== undefined ||
      notifyImportantViaTelegram !== undefined ||
      notifyIncomingChatsViaTelegram !== undefined ||
      ownerTelegramChatId !== undefined ||
      reorderAnalysisEnabled !== undefined ||
      reorderLeadDays !== undefined ||
      reorderWindowDays !== undefined ||
      serviceStuffEnabled !== undefined ||
      supplyBindableCategories !== undefined ||
      supplyCategories !== undefined ||
      leadsReportEnabled !== undefined ||
      leadsReportMode !== undefined ||
      leadsReportPath !== undefined ||
      leadsReportPlatforms !== undefined ||
      leadsReportPerPlatform !== undefined ||
      leadsReportDays !== undefined ||
      leadsReportDailyMode !== undefined ||
      detailedStatsEnabled !== undefined)
  ) {
    return res.status(403).json({ error: "Лише власник бізнесу може це змінювати" });
  }

  // Категорію прибрали зі supplyCategories, але саму прив'язку окремо не чіпали цим запитом —
  // прибираємо її й зі supplyBindableCategories, щоб не лишався "мертвий" запис про категорію,
  // якої вже нема в списку.
  let prunedBindableCategories = supplyBindableCategories;
  if (supplyCategories !== undefined && supplyBindableCategories === undefined) {
    const current = await prisma.business.findUnique({
      where: { id: req.businessId },
      select: { supplyBindableCategories: true },
    });
    const stillPresent = (current?.supplyBindableCategories || []).filter((c) => supplyCategories.includes(c));
    if (stillPresent.length !== (current?.supplyBindableCategories || []).length) {
      prunedBindableCategories = stillPresent;
    }
  }

  const business = await prisma.business.update({
    where: { id: req.businessId },
    data: {
      ...(language !== undefined ? { language } : {}),
      ...(aiProvider !== undefined ? { aiProvider } : {}),
      ...(autoShipMessageEnabled !== undefined ? { autoShipMessageEnabled } : {}),
      ...(autoShipMessageTemplate !== undefined ? { autoShipMessageTemplate: autoShipMessageTemplate.trim() } : {}),
      ...(autoShipDropMessageEnabled !== undefined ? { autoShipDropMessageEnabled } : {}),
      ...(autoShipDropMessageTemplate !== undefined ? { autoShipDropMessageTemplate: autoShipDropMessageTemplate.trim() } : {}),
      ...(autoReportMode !== undefined ? { autoReportMode } : {}),
      ...(autoReportPath !== undefined ? { autoReportPath } : {}),
      ...(fopEnabled !== undefined ? { fopEnabled } : {}),
      ...(fopGroup !== undefined ? { fopGroup } : {}),
      ...(fopFixedTaxMonthly !== undefined ? { fopFixedTaxMonthly: fopFixedTaxMonthly === null ? null : Number(fopFixedTaxMonthly) } : {}),
      ...(fopEsvMonthly !== undefined ? { fopEsvMonthly: fopEsvMonthly === null ? null : Number(fopEsvMonthly) } : {}),
      ...(fopTaxRate !== undefined ? { fopTaxRate: Number(fopTaxRate) } : {}),
      ...(aiNudgeEnabled !== undefined ? { aiNudgeEnabled } : {}),
      ...(aiAutopilotSources !== undefined ? { aiAutopilotSources } : {}),
      ...(aiAutopilotDropSources !== undefined ? { aiAutopilotDropSources } : {}),
      ...(aiBusinessInfo !== undefined ? { aiBusinessInfo: aiBusinessInfo === null ? null : aiBusinessInfo.trim() || null } : {}),
      ...(autoGreetEnabled !== undefined ? { autoGreetEnabled } : {}),
      ...(autoGreetPerPlatform !== undefined ? { autoGreetPerPlatform } : {}),
      ...(autoGreetTemplate !== undefined ? { autoGreetTemplate: autoGreetTemplate.trim() } : {}),
      ...(autoGreetPlatforms !== undefined ? { autoGreetPlatforms } : {}),
      ...(autoGreetTemplates !== undefined ? { autoGreetTemplates } : {}),
      ...(notifyImportantViaJarvis !== undefined ? { notifyImportantViaJarvis } : {}),
      ...(notifyImportantViaTelegram !== undefined ? { notifyImportantViaTelegram } : {}),
      ...(notifyIncomingChatsViaTelegram !== undefined ? { notifyIncomingChatsViaTelegram } : {}),
      // Стампаємо момент вмикання — lib/telegramRelay.js відсікає ним усе, що прийшло РАНІШЕ
      // (інакше вмикання перемикача одразу пересилало б усю history). Лише коли РЕАЛЬНО
      // вмикають (true), не коли просто торкнулись поля false->false чи вимкнули.
      ...(notifyIncomingChatsViaTelegram === true ? { notifyIncomingChatsViaTelegramEnabledAt: new Date() } : {}),
      ...(ownerTelegramChatId !== undefined ? { ownerTelegramChatId: null } : {}),
      ...(reorderAnalysisEnabled !== undefined ? { reorderAnalysisEnabled } : {}),
      ...(reorderLeadDays !== undefined ? { reorderLeadDays: Number(reorderLeadDays) } : {}),
      ...(reorderWindowDays !== undefined ? { reorderWindowDays: Number(reorderWindowDays) } : {}),
      ...(serviceStuffEnabled !== undefined ? { serviceStuffEnabled } : {}),
      ...(prunedBindableCategories !== undefined ? { supplyBindableCategories: prunedBindableCategories } : {}),
      ...(supplyCategories !== undefined ? { supplyCategories: supplyCategories.map((c) => c.trim()) } : {}),
      ...(leadsReportEnabled !== undefined ? { leadsReportEnabled } : {}),
      ...(leadsReportMode !== undefined ? { leadsReportMode } : {}),
      ...(leadsReportPath !== undefined ? { leadsReportPath } : {}),
      ...(leadsReportPlatforms !== undefined ? { leadsReportPlatforms } : {}),
      ...(leadsReportPerPlatform !== undefined ? { leadsReportPerPlatform } : {}),
      ...(leadsReportDays !== undefined ? { leadsReportDays } : {}),
      ...(leadsReportDailyMode !== undefined ? { leadsReportDailyMode } : {}),
      ...(detailedStatsEnabled !== undefined ? { detailedStatsEnabled } : {}),
    },
  });
  res.json({
    language: business.language,
    aiProvider: business.aiProvider,
    autoShipMessageEnabled: business.autoShipMessageEnabled,
    autoShipMessageTemplate: business.autoShipMessageTemplate,
    autoShipDropMessageEnabled: business.autoShipDropMessageEnabled,
    autoShipDropMessageTemplate: business.autoShipDropMessageTemplate,
    autoReportMode: business.autoReportMode,
    autoReportPath: business.autoReportPath,
    fopEnabled: business.fopEnabled,
    fopGroup: business.fopGroup,
    fopFixedTaxMonthly: business.fopFixedTaxMonthly,
    fopEsvMonthly: business.fopEsvMonthly,
    aiNudgeEnabled: business.aiNudgeEnabled,
    aiAutopilotSources: business.aiAutopilotSources,
    aiAutopilotDropSources: business.aiAutopilotDropSources,
    aiBusinessInfo: business.aiBusinessInfo,
    autoGreetEnabled: business.autoGreetEnabled,
    autoGreetPerPlatform: business.autoGreetPerPlatform,
    autoGreetTemplate: business.autoGreetTemplate,
    autoGreetPlatforms: business.autoGreetPlatforms,
    autoGreetTemplates: business.autoGreetTemplates,
    notifyImportantViaJarvis: business.notifyImportantViaJarvis,
    notifyImportantViaTelegram: business.notifyImportantViaTelegram,
    notifyIncomingChatsViaTelegram: business.notifyIncomingChatsViaTelegram,
    ownerTelegramLinked: Boolean(business.ownerTelegramChatId),
    reorderAnalysisEnabled: business.reorderAnalysisEnabled,
    reorderLeadDays: business.reorderLeadDays,
    reorderWindowDays: business.reorderWindowDays,
    serviceStuffEnabled: business.serviceStuffEnabled,
    supplyBindableCategories: business.supplyBindableCategories,
    supplyCategories: business.supplyCategories,
    fopTaxRate: business.fopTaxRate,
    leadsReportEnabled: business.leadsReportEnabled,
    leadsReportMode: business.leadsReportMode,
    leadsReportPath: business.leadsReportPath,
    leadsReportPlatforms: business.leadsReportPlatforms,
    leadsReportPerPlatform: business.leadsReportPerPlatform,
    leadsReportDays: business.leadsReportDays,
    leadsReportDailyMode: business.leadsReportDailyMode,
    detailedStatsEnabled: business.detailedStatsEnabled,
  });
});

module.exports = router;
