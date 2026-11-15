const axios = require("axios");
const { RequestError } = require("./requestGuards");

// Друк маркування ЕН. Нова Пошта віддає PDF лише за посиланням, у яке вшитий API-ключ
// кабінету (my.novaposhta.ua/orders/printDocument/.../apiKey/<ключ>). Раніше це посилання
// віддавалось на фронт як є — тобто будь-який менеджер із доступом до розділу "Нова Пошта"
// бачив у адресному рядку ключ власника, а з ключем можна створювати й видаляти накладні
// поза CRM. Тепер файл завантажує сам бекенд і віддає лише PDF.
const PRINT_BASE = "https://my.novaposhta.ua/orders/printDocument";

const labelUrlForOne = (docRef, apiKey) => `${PRINT_BASE}/orders[]/${docRef}/type/pdf/apiKey/${apiKey}`;
const labelUrlForMany = (docRefs, apiKey) => `${PRINT_BASE}/orders/${docRefs.join(",")}/type/pdf/apiKey/${apiKey}`;

async function fetchLabelPdf(url) {
  let response;
  try {
    response = await axios.get(url, { responseType: "arraybuffer", timeout: 60000, validateStatus: () => true });
  } catch (err) {
    // err.message axios-а містить URL запиту (з ключем) — у лог і у відповідь його не пускаємо.
    console.error("[npLabels] запит до Нової Пошти не вдався:", err.code || "network error");
    throw new RequestError(502, "Нова Пошта не відповіла на запит друку — спробуй ще раз за хвилину");
  }
  const type = String(response.headers["content-type"] || "");
  const data = Buffer.from(response.data);
  // На помилку (невірний ключ, видалена ЕН) НП віддає HTML-сторінку з кодом 200, а не PDF.
  if (response.status !== 200 || !(type.includes("pdf") || data.subarray(0, 4).toString() === "%PDF")) {
    console.error(`[npLabels] Нова Пошта віддала не PDF: статус ${response.status}, тип "${type}"`);
    throw new RequestError(502, "Нова Пошта не віддала файл для друку — перевір, що накладні не видалені в кабінеті, і спробуй ще раз");
  }
  return data;
}

function sendPdf(res, data, filename) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  res.send(data);
}

module.exports = { labelUrlForOne, labelUrlForMany, fetchLabelPdf, sendPdf };
