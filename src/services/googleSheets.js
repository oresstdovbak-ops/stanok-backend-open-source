const axios = require("axios");
const prisma = require("../lib/prisma");
const { buildReportData } = require("./reportExport");

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || "http://localhost:4000/api/integrations/google/callback";
// spreadsheets (не .readonly) — читаємо й пишемо у створену для звіту таблицю. Немає
// потреби в ширшому drive-скоупі: створення нової таблиці теж покриває сам Sheets API.
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

function isConfigured() {
  return Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
}

// state = businessId — той самий підхід, що й для Instagram (routes/integrations.js):
// callback не має JWT (Google не шле кукі/токени нашого бекенду), тож дізнаємось власника
// саме через state.
function getAuthUrl(businessId) {
  return (
    "https://accounts.google.com/o/oauth2/v2/auth" +
    `?client_id=${GOOGLE_CLIENT_ID}` +
    `&redirect_uri=${encodeURIComponent(GOOGLE_REDIRECT_URI)}` +
    "&response_type=code" +
    `&scope=${encodeURIComponent(SCOPE)}` +
    "&access_type=offline" + // потрібен refresh_token — інакше access_token живе лише ~1 год
    "&prompt=consent" + // без цього Google не завжди повторно віддає refresh_token при переавторизації
    `&state=${encodeURIComponent(businessId)}`
  );
}

async function exchangeCodeForTokens(code) {
  const { data } = await axios.post("https://oauth2.googleapis.com/token", null, {
    params: {
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      code,
      grant_type: "authorization_code",
      redirect_uri: GOOGLE_REDIRECT_URI,
    },
    timeout: 20000,
  });
  return data; // { access_token, refresh_token, expires_in }
}

async function refreshAccessToken(refreshToken) {
  const { data } = await axios.post("https://oauth2.googleapis.com/token", null, {
    params: {
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    },
    timeout: 20000,
  });
  return data; // { access_token, expires_in }
}

async function createReportSpreadsheet(accessToken, title) {
  const { data } = await axios.post(
    "https://sheets.googleapis.com/v4/spreadsheets",
    {
      properties: { title },
      sheets: [
        { properties: { title: "Статистика по місяцях" } },
        { properties: { title: "Замовлення" } },
        { properties: { title: "Фінанси" } },
      ],
    },
    { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 20000 }
  );
  return { spreadsheetId: data.spreadsheetId, url: data.spreadsheetUrl };
}

// [заголовки, ...рядки] — простий формат values для Sheets API з тих самих об'єктів, що
// вже йдуть у .xlsx (json_to_sheet).
function toGridValues(rows) {
  if (rows.length === 0) return [[]];
  const headers = Object.keys(rows[0]);
  return [headers, ...rows.map((r) => headers.map((h) => r[h] ?? ""))];
}

async function writeSheetValues(accessToken, spreadsheetId, sheetName, rows) {
  // Спочатку чистимо весь лист (щоб не лишались старі рядки, якщо нова історія коротша за
  // попередню), тоді пишемо заново — той самий підхід "перезаписати все", що й для
  // локального файлу (writeReportToDisk) — простіше й надійніше за точкове дописування.
  await axios.post(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(sheetName)}:clear`,
    {},
    { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 20000 }
  );
  await axios.put(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(sheetName + "!A1")}`,
    { values: toGridValues(rows) },
    { headers: { Authorization: `Bearer ${accessToken}` }, params: { valueInputOption: "RAW" }, timeout: 20000 }
  );
}

// access_token живе ~1 год — оновлюємо через refresh_token заздалегідь (хвилина запасу) і
// зберігаємо новий у credentials, щоб не рефрешити на кожен запис.
async function getValidAccessToken(integration) {
  const { accessToken, refreshToken, expiresAt } = integration.credentials;
  if (accessToken && expiresAt && Date.now() < expiresAt - 60000) return accessToken;
  const refreshed = await refreshAccessToken(refreshToken);
  const newExpiresAt = Date.now() + refreshed.expires_in * 1000;
  await prisma.integration.update({
    where: { id: integration.id },
    data: { credentials: { ...integration.credentials, accessToken: refreshed.access_token, expiresAt: newExpiresAt } },
  });
  return refreshed.access_token;
}

async function writeReportToGoogleSheet(businessId) {
  const [business, integration] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId } }),
    prisma.integration.findFirst({ where: { businessId, type: "google_sheets", connected: true } }),
  ]);
  if (!business || business.autoReportMode !== "sheets" || !integration?.credentials?.spreadsheetId) {
    return { skipped: true };
  }
  const accessToken = await getValidAccessToken(integration);
  const { monthlyRows, ordersRows, transactionsRows } = await buildReportData(businessId);
  await writeSheetValues(accessToken, integration.credentials.spreadsheetId, "Статистика по місяцях", monthlyRows);
  await writeSheetValues(accessToken, integration.credentials.spreadsheetId, "Замовлення", ordersRows);
  await writeSheetValues(accessToken, integration.credentials.spreadsheetId, "Фінанси", transactionsRows);
  return { written: true, url: integration.credentials.spreadsheetUrl };
}

async function writeAllGoogleSheetsReports() {
  const businesses = await prisma.business.findMany({ where: { autoReportMode: "sheets" }, select: { id: true } });
  let written = 0;
  for (const b of businesses) {
    try {
      await writeReportToGoogleSheet(b.id);
      written += 1;
    } catch (err) {
      console.error(`Google Sheets auto-report failed for business ${b.id}:`, err.message);
    }
  }
  return { written };
}

// Лист "Ліди" може бути відсутній у таблиці (нова таблиця створюється лише з трьома
// фінансовими листами) — перед записом перевіряємо наявність і додаємо, якщо треба.
async function ensureSheetExists(accessToken, spreadsheetId, sheetName) {
  const { data } = await axios.get(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
    { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 20000 }
  );
  const titles = (data.sheets || []).map((s) => s.properties?.title);
  if (titles.includes(sheetName)) return;
  await axios.post(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
    { requests: [{ addSheet: { properties: { title: sheetName } } }] },
    { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 20000 }
  );
}

// Звіт по лідах у Google Sheets — лист "Ліди" у тій самій таблиці, що й фінансовий звіт
// (підключення google_sheets спільне для обох). Перезаписує лист наново, як і решту.
async function writeLeadsReportToGoogleSheet(businessId, data) {
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  const integration = await prisma.integration.findFirst({
    where: { businessId, type: "google_sheets", connected: true },
  });
  if (
    !business ||
    !business.leadsReportEnabled ||
    business.leadsReportMode !== "sheets" ||
    !integration?.credentials?.spreadsheetId
  ) {
    return { skipped: true };
  }
  const accessToken = await getValidAccessToken(integration);
  // Один лист "Ліди" — розбивка ПО ДНЯХ (юзер і так знає, яку платформу обрав).
  await ensureSheetExists(accessToken, integration.credentials.spreadsheetId, "Ліди");
  const headers = data.dailyRows && data.dailyRows.length > 0 ? Object.keys(data.dailyRows[0]) : ["Дата", "Написало", "Із них купило"];
  // Ключі a,b,c,... — стільки, скільки колонок у dailyRows (combined=3, perPlatform може бути більше)
  const keys = headers.map((_, i) => String.fromCharCode(97 + i));
  const cell = (row, h) => row[h] ?? "";
  const rows = [
    Object.fromEntries(keys.map((k, i) => [k, i === 0 ? "По днях" : ""])),
    Object.fromEntries(keys.map((k, i) => [k, headers[i] ?? ""])),
    ...(data.dailyRows || []).map((r) => Object.fromEntries(keys.map((k, i) => [k, cell(r, headers[i])]))),
    Object.fromEntries(keys.map((k) => [k, ""])),
    Object.fromEntries(
      keys.map((k, i) => [k, i === 0 ? "Разом" : (data.dailyRows || []).reduce((s, r) => s + (Number(r[headers[i]]) || 0), 0)])
    ),
  ];
  await writeSheetValues(accessToken, integration.credentials.spreadsheetId, "Ліди", rows);
  return { written: true, url: integration.credentials.spreadsheetUrl };
}

async function writeAllGoogleSheetsLeadsReports() {
  const businesses = await prisma.business.findMany({
    where: { leadsReportEnabled: true, leadsReportMode: "sheets" },
    select: { id: true },
  });
  let written = 0;
  for (const b of businesses) {
    try {
      const { buildLeadsReportData } = require("./leadsReport");
      const data = await buildLeadsReportData(b.id);
      const result = await writeLeadsReportToGoogleSheet(b.id, data);
      if (result.written) written += 1;
    } catch (err) {
      console.error(`Google Sheets leads report failed for business ${b.id}:`, err.message);
    }
  }
  return { written };
}

module.exports = {
  isConfigured,
  getAuthUrl,
  exchangeCodeForTokens,
  createReportSpreadsheet,
  writeReportToGoogleSheet,
  writeAllGoogleSheetsReports,
  writeLeadsReportToGoogleSheet,
  writeAllGoogleSheetsLeadsReports,
};
