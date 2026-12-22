# Вебхук Яндекс Алисы (Gemini + Serper на Vercel)

Сервер для навыка Яндекс Диалогов без Redis: история разговора сохраняется в `session_state` (с автоматической обрезкой под лимит ~1 КБ UTF-8), а для актуальных вопросов модель при необходимости вызывает поиск через Serper.

## Структура проекта

```text
alice-gemini/
├── api/
│   └── index.js      # Endpoint /api для Vercel
├── package.json
├── .env.example
├── .gitignore
└── README.md
```

## Деплой на Vercel

### Вариант 1 — через GitHub
1. Создайте новый репозиторий на GitHub (можно приватный).
2. Загрузите туда **содержимое** папки `alice-gemini` (так, чтобы `package.json` и папка `api/` лежали в корне репозитория).
3. В Vercel нажмите **Add New → Project** и импортируйте этот репозиторий.
4. В разделе **Environment Variables** добавьте:
   - `GEMINI_API_KEY` — ключ из Google AI Studio
   - `SERPER_API_KEY` — ключ с serper.dev
   - `GEMINI_MODEL` *(необязательно)* — если хотите указать другую модель вместо `gemini-2.5-flash`
   - `TOTAL_TIMEOUT_MS` *(необязательно)* — общий лимит ожидания в мс (по умолчанию `3800`)
5. Нажмите **Deploy**.

### Вариант 2 — через терминал (Vercel CLI)
Из папки `alice-gemini` выполните:
```bash
npx vercel --prod
```
После первого деплоя добавьте `GEMINI_API_KEY` и `SERPER_API_KEY` в **Settings → Environment Variables** в панели Vercel и сделайте **Redeploy** (или ещё раз `npx vercel --prod`).

## Проверка и подключение к Яндекс Диалогам
1. Откройте в браузере `https://<имя-проекта>.vercel.app/api` — должен вернуться JSON:
   ```json
   {"ok":true,"endpoint":"/api","model":"gemini-2.5-flash"}
   ```
2. В Яндекс Диалогах откройте настройки навыка → **Backend** → **Webhook URL** и вставьте:
   `https://<имя-проекта>.vercel.app/api`
3. Проверьте работу во вкладке **Тестирование**.
