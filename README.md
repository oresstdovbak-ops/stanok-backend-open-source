# Stanok — бекенд

Express + PostgreSQL (Prisma). Обслуговує дашборд (`/api/...`) і приймає вебхуки
від Telegram та Instagram, а також синхронізує статуси Нової Пошти.

## 1. Встановлення

```bash
npm install
cp .env.example .env
```

Відкрий `.env` і заповни `DATABASE_URL` своєю базою PostgreSQL. Якщо бази ще
немає — найпростіше підняти безкоштовну на [neon.tech](https://neon.tech) або
[supabase.com](https://supabase.com), скопіювати звідти connection string.

## 2. Створення таблиць у базі

```bash
npm run prisma:migrate
```

Це створить усі таблиці зі схеми `prisma/schema.prisma` (Product, Chat,
Message, Order, Integration).

## 3. Запуск сервера

```bash
npm run dev
```

Сервер підніметься на `http://localhost:4000`. Перевір: `GET /health` має
повернути `{ ok: true }`.

## 4. Підключення Telegram

1. Напиши `/newbot` боту [@BotFather](https://t.me/BotFather), отримай токен.
2. Встав токен у `.env` (`TELEGRAM_BOT_TOKEN`) і в дашборді на вкладці
   «Інтеграції» → Telegram.
3. Для локальної розробки Telegram не може достукатись до `localhost` —
   потрібен публічний URL. Найпростіше через [ngrok](https://ngrok.com):
   ```bash
   ngrok http 4000
   ```
4. Скажи Telegram, куди слати повідомлення (заміни значення на свої):
   ```bash
   curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://<твій-ngrok-домен>/webhooks/telegram"
   ```
5. Напиши боту що-небудь — повідомлення має зʼявитись у таблиці `Chat`.

## 5. Підключення Instagram

Найдовший і найбюрократичніший крок, закладай на нього кілька днів:

1. Instagram-акаунт має бути **Business** і привʼязаний до Facebook-сторінки.
2. Створи застосунок на [developers.facebook.com](https://developers.facebook.com),
   додай продукт **Messenger** з підтримкою Instagram.
3. У розділі Webhooks вкажи URL `https://<твій-домен>/webhooks/instagram` і
   `Verify Token` — будь-який рядок, який також запиши в
   `.env` → `INSTAGRAM_VERIFY_TOKEN`.
4. Підпишись на подію `messages`.
5. Отримай `Page Access Token`, встав у `.env` → `INSTAGRAM_PAGE_ACCESS_TOKEN`.
6. Поки застосунок не пройшов Meta App Review — DM бачитимуть тільки
   тестові акаунти, додані як Testers у налаштуваннях застосунку. Це нормально
   для розробки, App Review потрібен тільки перед публічним запуском.

## 6. Підключення Нової Пошти

1. Особистий кабінет Нової Пошти → Налаштування → **API ключі** → створити ключ.
2. Встав його в дашборді на вкладці «Інтеграції» → Нова Пошта (зберігається як
   `credentials.apiKey` у таблиці `Integration`).
3. Синхронізація статусів ТТН відбувається автоматично що 15 хв (див.
   `cron.schedule` в `src/index.js`), або запусти вручну:
   ```bash
   curl -X POST http://localhost:4000/api/novaposhta/sync
   ```

## Структура проєкту

```
src/
  index.js              — точка входу, підключає всі роути
  routes/
    products.js          — CRUD товарів (собівартість/ціна/маржа)
    chats.js              — список чатів + ручна зміна тегу
    orders.js             — накладні + /stats (агрегація для "Огляду")
    integrations.js       — підключення/відключення IG, TG, НП
  webhooks/
    telegram.js           — приймає вхідні повідомлення бота
    instagram.js          — верифікація + прийом Direct-повідомлень
  services/
    novaposhta.js         — синхронізація статусів ТТН
```

## Далі варто додати (поза MVP)

- Авторизацію (зараз усі `/api/...` роути відкриті — ок для одного власника
  бізнесу на своєму сервері, але не для публічного продукту).
- Шифрування `credentials` в таблиці `Integration` (зараз токени лежать у
  відкритому JSON).
- Реальну відправку повідомлень з дашборду назад клієнту (зараз є тільки
  прийом вхідних).
