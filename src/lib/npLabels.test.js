// node --test src/lib/npLabels.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { labelUrlForOne, labelUrlForMany, fetchLabelPdf } = require("./npLabels");

const serve = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, "127.0.0.1", () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() });
    });
  });

test("посилання друку: одна накладна і кілька", () => {
  assert.equal(labelUrlForOne("ref1", "KEY"), "https://my.novaposhta.ua/orders/printDocument/orders[]/ref1/type/pdf/apiKey/KEY");
  assert.equal(labelUrlForMany(["a", "b"], "KEY"), "https://my.novaposhta.ua/orders/printDocument/orders/a,b/type/pdf/apiKey/KEY");
});

test("fetchLabelPdf: PDF повертається як є", async () => {
  const s = await serve((req, res) => {
    res.writeHead(200, { "Content-Type": "application/pdf" });
    res.end("%PDF-1.4 test");
  });
  const data = await fetchLabelPdf(s.url);
  s.close();
  assert.equal(data.toString(), "%PDF-1.4 test");
});

test("fetchLabelPdf: PDF без правильного заголовка впізнається за сигнатурою", async () => {
  const s = await serve((req, res) => {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end("%PDF-1.7 body");
  });
  const data = await fetchLabelPdf(s.url);
  s.close();
  assert.equal(data.subarray(0, 4).toString(), "%PDF");
});

test("fetchLabelPdf: HTML-сторінка помилки з кодом 200 і статус 500 — 502 без ключа в тексті", async () => {
  const html = await serve((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html>Invalid API key</html>");
  });
  await assert.rejects(fetchLabelPdf(html.url + "apiKey/SECRET"), (err) => err.status === 502 && err.expose && !/SECRET/.test(err.message));
  html.close();
  const down = await serve((req, res) => {
    res.writeHead(500);
    res.end();
  });
  await assert.rejects(fetchLabelPdf(down.url), (err) => err.status === 502);
  down.close();
});

test("fetchLabelPdf: сервер недоступний — 502, URL (з ключем) у повідомлення не потрапляє", async () => {
  await assert.rejects(fetchLabelPdf("http://127.0.0.1:1/apiKey/SECRET"), (err) => err.status === 502 && !/SECRET/.test(err.message));
});
