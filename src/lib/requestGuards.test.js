// node --test src/lib/requestGuards.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { RequestError, withLock, once, idempotencyKey, nonNegativeInt, optionalDate } = require("./requestGuards");

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

test("withLock: другий паралельний виклик з тим самим ключем отримує 409 і дію не виконує", async () => {
  const gate = deferred();
  let created = 0;
  const first = withLock("create-ttn:1", async () => {
    created += 1;
    await gate.promise;
    return "ttn";
  });
  await assert.rejects(
    withLock("create-ttn:1", async () => {
      created += 1;
    }),
    (err) => err instanceof RequestError && err.status === 409 && err.expose === true
  );
  gate.resolve();
  assert.equal(await first, "ttn");
  assert.equal(created, 1);
});

test("withLock: замок знімається після помилки; інший ключ не блокується", async () => {
  await assert.rejects(withLock("k", async () => { throw new Error("np down"); }), /np down/);
  assert.equal(await withLock("k", async () => "ok"), "ok");
  const gate = deferred();
  const a = withLock("a", () => gate.promise);
  assert.equal(await withLock("b", async () => "b"), "b");
  gate.resolve();
  await a;
});

test("once: повтор з тим самим ключем повертає перший результат і не виконує дію вдруге", async () => {
  let sales = 0;
  const run = () => once("biz:sale:abcdefgh", async () => ({ status: 201, n: ++sales }), (r) => r.status === 201);
  const [a, b] = await Promise.all([run(), run()]);
  const c = await run();
  assert.equal(sales, 1);
  assert.deepEqual([a.n, b.n, c.n], [1, 1, 1]);
});

test("once: невдалий результат і виняток не запамʼятовуються; без ключа виконує щоразу", async () => {
  let calls = 0;
  const bad = () => once("biz:sale:validation", async () => ({ status: 400, n: ++calls }), (r) => r.status === 201);
  await bad();
  await bad();
  assert.equal(calls, 2);
  let thrown = 0;
  const boom = () => once("biz:sale:throws", async () => { thrown += 1; throw new Error("db"); });
  await assert.rejects(boom(), /db/);
  await assert.rejects(boom(), /db/);
  assert.equal(thrown, 2);
  let plain = 0;
  await once(null, async () => { plain += 1; });
  await once(null, async () => { plain += 1; });
  assert.equal(plain, 2);
});

test("idempotencyKey: привʼязаний до бізнесу й дії, сміття ігнорується", () => {
  assert.equal(idempotencyKey({ businessId: "b1", body: { clientRequestId: "12345678" } }, "sale"), "b1:sale:12345678");
  assert.equal(idempotencyKey({ businessId: "b1", body: {} }, "sale"), null);
  assert.equal(idempotencyKey({ businessId: "b1", body: { clientRequestId: "short" } }, "sale"), null);
  assert.equal(idempotencyKey({ businessId: "b1", body: { clientRequestId: 12345678 } }, "sale"), null);
});

test("nonNegativeInt / optionalDate: сміття — 400 з назвою поля, а не NaN у базу", () => {
  assert.equal(nonNegativeInt("12", "x"), 12);
  assert.equal(nonNegativeInt(0, "x"), 0);
  assert.equal(nonNegativeInt("2.6", "x"), 3);
  for (const bad of ["abc", "", "  ", -1, NaN, undefined]) {
    assert.throws(() => nonNegativeInt(bad, "stock"), (err) => err.status === 400 && /stock/.test(err.message));
  }
  const fallback = new Date(0);
  assert.equal(optionalDate(undefined, "d", fallback), fallback);
  assert.equal(optionalDate("", "d", fallback), fallback);
  assert.equal(optionalDate("2026-10-03", "d").toISOString().slice(0, 10), "2026-10-03");
  assert.throws(() => optionalDate("не дата", "occurredAt"), (err) => err.status === 400);
});
