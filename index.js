const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const MAX_SESSION_BYTES = 950; // Лимит session_state в Яндекс Диалогах — ~1 КБ (UTF-8)
const TOTAL_TIMEOUT_MS = Number(process.env.TOTAL_TIMEOUT_MS) || 3800; // Запас под таймаут вебхука Алисы

function buildSystemInstruction() {
  const today = new Date().toLocaleDateString("ru-RU", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  return (
    "Ты голосовой ассистент внутри Яндекс Алисы. " +
    `Сегодняшняя дата (МСК): ${today}. ` +
    "Отвечай кратко, живо и по делу — обычно 1–3 предложения без markdown, списков, эмодзи и ссылок, " +
    "чтобы текст хорошо звучал вслух. " +
    "Если вопрос касается актуальных событий, погоды, курсов, новостей, расписаний, цен или фактов, " +
    "в которых ты не уверен, сначала вызови функцию web_search. " +
    "Для обычных разговоров и общих знаний отвечай сразу без поиска."
  );
}

const SEARCH_TOOL = [
  {
    functionDeclarations: [
      {
        name: "web_search",
        description:
          "Поиск актуальной информации в интернете через Google (новости, погода, курсы, цены, свежие события).",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Короткий поисковый запрос на русском или английском языке.",
            },
          },
          required: ["query"],
        },
      },
    ],
  },
];

function cleanForVoice(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|[*_#~>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
}

function buildAliceResponse(text, sessionState, endSession = false, version = "1.0") {
  const safeText = cleanForVoice(text) || "Извините, не получилось сформировать ответ.";
  return {
    version,
    response: {
      text: safeText,
      tts: safeText,
      end_session: endSession,
    },
    session_state: sessionState,
  };
}

function trimHistory(history) {
  const trimmed = history
    .filter((item) => item && (item.r === "u" || item.r === "m") && item.t)
    .map((item) => ({
      r: item.r,
      t: String(item.t).slice(0, item.r === "u" ? 180 : 220),
    }))
    .slice(-8);

  while (trimmed.length > 0 && trimmed[0].r !== "u") {
    trimmed.shift();
  }

  while (
    trimmed.length > 0 &&
    Buffer.byteLength(JSON.stringify({ h: trimmed }), "utf8") > MAX_SESSION_BYTES
  ) {
    trimmed.shift();
    while (trimmed.length > 0 && trimmed[0].r !== "u") {
      trimmed.shift();
    }
  }

  return trimmed;
}

function extractText(candidate) {
  const parts = candidate?.content?.parts || [];
  return parts
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join(" ")
    .trim();
}

async function fetchWithTimeout(url, options, timeoutMs) {
  if (timeoutMs <= 200) {
    throw new Error("TIMEOUT_BUDGET_EXCEEDED");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callSerper(query, apiKey, timeoutMs) {
  if (!apiKey) {
    return { error: "SERPER_API_KEY не задан, поиск недоступен." };
  }

  const res = await fetchWithTimeout(
    "https://google.serper.dev/search",
    {
      method: "POST",
      headers: {
        "X-API-KEY": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 4 }),
    },
    timeoutMs
  );

  if (!res.ok) {
    return { error: `Serper HTTP ${res.status}` };
  }

  const data = await res.json();
  const answerBox = data.answerBox
    ? {
        title: data.answerBox.title || "",
        answer: data.answerBox.answer || data.answerBox.snippet || "",
      }
    : undefined;

  const organic = (data.organic || []).slice(0, 4).map((item) => ({
    title: item.title || "",
    snippet: (item.snippet || "").slice(0, 220),
  }));

  return { answerBox, organic };
}

async function callGemini({ contents, apiKey, allowTools, timeoutMs }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const body = {
    systemInstruction: {
      parts: [{ text: buildSystemInstruction() }],
    },
    contents,
    tools: SEARCH_TOOL,
    toolConfig: {
      functionCallingConfig: {
        mode: allowTools ? "AUTO" : "NONE",
      },
    },
    generationConfig: {
      temperature: 0.5,
      maxOutputTokens: 500,
    },
  };

  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
    },
    timeoutMs
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  return data?.candidates?.[0] || null;
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, endpoint: "/api", model: GEMINI_MODEL });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
  } catch {
    return res.status(400).json({ error: "Invalid JSON" });
  }

  const version = body.version || "1.0";
  const prevHistory = Array.isArray(body.state?.session?.h) ? body.state.session.h : [];
  const prevState = { h: trimHistory(prevHistory) };
  const utterance = String(
    body.request?.original_utterance || body.request?.command || ""
  ).trim();

  if (utterance.toLowerCase() === "ping") {
    return res.status(200).json(buildAliceResponse("pong", prevState, false, version));
  }

  if (body.session?.new && !utterance) {
    return res
      .status(200)
      .json(buildAliceResponse("Привет! Чем помочь?", { h: [] }, false, version));
  }

  if (!utterance) {
    return res
      .status(200)
      .json(
        buildAliceResponse(
          "Я не расслышал вопрос, повторите, пожалуйста.",
          prevState,
          false,
          version
        )
      );
  }

  if (/^(стоп|выход|хватит|пока|закройся)$/i.test(utterance)) {
    return res
      .status(200)
      .json(buildAliceResponse("До связи!", { h: [] }, true, version));
  }

  const geminiKey = process.env.GEMINI_API_KEY;
  const serperKey = process.env.SERPER_API_KEY;

  if (!geminiKey) {
    return res
      .status(200)
      .json(
        buildAliceResponse(
          "Не задана переменная GEMINI_API_KEY в настройках Vercel.",
          prevState,
          false,
          version
        )
      );
  }

  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const remaining = () => deadline - Date.now();

  const contents = [
    ...prevState.h.map((item) => ({
      role: item.r === "u" ? "user" : "model",
      parts: [{ text: item.t }],
    })),
    { role: "user", parts: [{ text: utterance }] },
  ];

  try {
    const firstCandidate = await callGemini({
      contents,
      apiKey: geminiKey,
      allowTools: true,
      timeoutMs: Math.min(2000, remaining()),
    });

    const parts = firstCandidate?.content?.parts || [];
    const fnCallPart = parts.find((p) => p.functionCall);
    let replyText = "";

    if (fnCallPart?.functionCall?.name === "web_search") {
      const searchQuery = String(fnCallPart.functionCall.args?.query || utterance).trim();
      const searchResults = await callSerper(
        searchQuery,
        serperKey,
        Math.min(1000, remaining())
      );

      contents.push(firstCandidate.content);
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "web_search",
              response: { results: searchResults },
            },
          },
        ],
      });

      const secondCandidate = await callGemini({
        contents,
        apiKey: geminiKey,
        allowTools: false,
        timeoutMs: remaining(),
      });
      replyText = extractText(secondCandidate);
    } else {
      replyText = extractText(firstCandidate);
    }

    const cleanReply = cleanForVoice(replyText);
    const nextState = {
      h: cleanReply
        ? trimHistory([
            ...prevState.h,
            { r: "u", t: utterance },
            { r: "m", t: cleanReply },
          ])
        : prevState.h,
    };

    return res.status(200).json(buildAliceResponse(cleanReply, nextState, false, version));
  } catch (err) {
    const isTimeout =
      err?.name === "AbortError" || err?.message === "TIMEOUT_BUDGET_EXCEEDED";
    console.error("Webhook error:", err?.message || err);

    const fallback = isTimeout
      ? "Не успел быстро получить ответ. Попробуйте спросить чуть короче."
      : "Произошла ошибка при обращении к сервису. Попробуйте ещё раз.";

    return res.status(200).json(buildAliceResponse(fallback, prevState, false, version));
  }
}
