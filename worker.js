/**
 * MessMate Bangla AI - Cloudflare Worker (v2 with 2-Tier Memory)
 * Free-tier AI backend using @cf/google/gemma-4-26b-a4b-it + Cloudflare KV Memory
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-MessMate-Secret",
};

const TOOLS = [
  {
    type: "function",
    function: {
      name: "add_bazar",
      description:
        "Add one or more market/bazar items purchased on a specific date, paid by a specific mess member. ONLY call when date, items (with unitPrice), and paidBy memberId are all known.",
      parameters: {
        type: "object",
        properties: {
          date: {
            type: "string",
            description: "Purchase date in YYYY-MM-DD format.",
          },
          paidBy: {
            type: "string",
            description:
              "Exact memberId (uid) of the member who paid for the bazar. Never invent an ID.",
          },
          items: {
            type: "array",
            description: "List of purchased items.",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "Item name in Bangla or English." },
                quantity: { type: "number", description: "Numeric quantity (e.g., 1, 2.5)." },
                unit: { type: "string", description: "Unit such as kg, pc, L, g, packet." },
                unitPrice: {
                  type: "number",
                  description:
                    "Price per single unit in BDT. If user gave total price for quantity, divide total by quantity.",
                },
              },
              required: ["name", "quantity", "unit", "unitPrice"],
            },
          },
        },
        required: ["date", "paidBy", "items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_meal",
      description:
        "Turn a member's meal ON or OFF for a specific date and meal period. Only Admins can change meals for members.",
      parameters: {
        type: "object",
        properties: {
          memberId: {
            type: "string",
            description: "Exact memberId (uid) of the target member.",
          },
          date: {
            type: "string",
            description: "Date in YYYY-MM-DD format.",
          },
          meal: {
            type: "string",
            enum: ["BREAKFAST", "LUNCH", "DINNER"],
            description: "Meal period: BREAKFAST, LUNCH, or DINNER.",
          },
          on: {
            type: "boolean",
            description: "true to turn meal ON (PRESENT), false to turn OFF (ABSENT).",
          },
        },
        required: ["memberId", "date", "meal", "on"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_meal_off_request",
      description:
        "Send a meal-off / cancellation request to the Mess Admin for a date or date range and one or more meals.",
      parameters: {
        type: "object",
        properties: {
          fromDate: {
            type: "string",
            description: "Start date in YYYY-MM-DD format.",
          },
          toDate: {
            type: "string",
            description: "End date in YYYY-MM-DD format (same as fromDate for single day).",
          },
          meals: {
            type: "array",
            items: {
              type: "string",
              enum: ["BREAKFAST", "LUNCH", "DINNER"],
            },
            description: "List of meals to request off.",
          },
          reason: {
            type: "string",
            description: "Short reason in Bangla or English.",
          },
        },
        required: ["fromDate", "toDate", "meals"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_payment",
      description:
        "Record a cash/mobile-banking deposit payment from a mess member. Only Admins should record payments.",
      parameters: {
        type: "object",
        properties: {
          memberId: {
            type: "string",
            description: "Exact memberId (uid) of the member.",
          },
          amount: {
            type: "number",
            description: "Positive payment amount in BDT.",
          },
          paymentMethod: {
            type: "string",
            enum: ["CASH", "BKASH", "NAGAD", "ROCKET", "BANK_TRANSFER", "OTHER"],
            description: "Payment method. Default CASH if not specified.",
          },
          note: {
            type: "string",
            description: "Optional short note.",
          },
        },
        required: ["memberId", "amount"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "change_setting",
      description: "Change an app UI/UX preference for the current user.",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            enum: ["theme", "language", "pull_refresh_animation"],
            description: "Setting key to update.",
          },
          value: {
            type: "string",
            description:
              "For theme: SYSTEM|LIGHT|DARK. For language: ENGLISH|BANGLA. For pull_refresh_animation: SHIMMER_WAVE|HEADER_MORPH|LIQUID_DROP|AURORA_RIM.",
          },
        },
        required: ["key", "value"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "analyze_meals",
      description:
        "Fetch and calculate meal counts, market totals, and balances from the app's local database for a date range (and optional memberId).",
      parameters: {
        type: "object",
        properties: {
          memberId: {
            type: "string",
            description: "Optional memberId (uid) to filter for one member. Omit for whole mess.",
          },
          from: {
            type: "string",
            description: "Start date in YYYY-MM-DD format.",
          },
          to: {
            type: "string",
            description: "End date in YYYY-MM-DD format.",
          },
        },
        required: ["from", "to"],
      },
    },
  },
];

const memoryFallback = new Map();

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

async function kvGet(env, key) {
  if (env.MEMORY_KV) {
    try {
      return await env.MEMORY_KV.get(key);
    } catch (e) {
      return null;
    }
  }
  return memoryFallback.get(key) || null;
}

async function kvPut(env, key, value, ttlSeconds) {
  if (env.MEMORY_KV) {
    try {
      var opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
      await env.MEMORY_KV.put(key, String(value), opts);
      return;
    } catch (e) {
      // ignore KV write errors
    }
  }
  memoryFallback.set(key, String(value));
}

async function checkRateLimit(env, userId, maxPerDay) {
  var todayPrefix = new Date().toISOString().slice(0, 10);
  var key = "ratelimit:" + todayPrefix + ":" + (userId || "anon");
  var raw = await kvGet(env, key);
  var count = raw ? parseInt(raw, 10) || 0 : 0;
  if (count >= maxPerDay) {
    return false;
  }
  await kvPut(env, key, String(count + 1), 172800);
  return true;
}

function buildSystemPrompt(context, longTermMemory, sessionSummary) {
  var ctx = context || {};
  var membersList = Array.isArray(ctx.members)
    ? ctx.members
        .map(function (m) {
          return "- " + m.name + ' (id: "' + m.id + '", role: ' + (m.role || "MEMBER") + ")";
        })
        .join("\n")
    : "No member list provided.";

  var today = ctx.today || new Date().toISOString().slice(0, 10);
  var uid = ctx.userId || "";

  var parts = [
    "You are MessMate Bangla AI - a concise, friendly, accurate assistant inside the MessMate Android app.",
    "",
    "Current Session Context:",
    '- Current User: ' + (ctx.userName || "User") + ' (id: "' + uid + '", role: ' + (ctx.role || "MEMBER") + ")",
    "- Today's Date: " + today,
    "- Active Month: " + (ctx.activeMonth || ""),
    "- App Language: " + (ctx.language || "BANGLA"),
    "- Mess Members:",
    membersList,
  ];

  if (longTermMemory) {
    parts.push("");
    parts.push("Long-Term User Memory (style, preferences, past habits across chats):");
    parts.push(longTermMemory);
  }

  if (sessionSummary) {
    parts.push("");
    parts.push("Earlier Context From This Chat Session:");
    parts.push(sessionSummary);
  }

  parts.push(
    "",
    "Strict Rules:",
    "1. Reply in short, natural, easy-to-read Bangla matching the user's preferred style (unless user writes strictly in English).",
    '2. NEVER guess missing required fields. If the user says "আজকে ১০০ টাকার আলু কিনছি" without saying who paid, ask clearly: কে টাকা দিয়েছেন (আপনি নিজে নাকি অন্য কোনো মেম্বার)?',
    '3. If the user says "আমার নামে" or "আমি দিছি", use current user id "' + uid + '".',
    "4. Permission awareness:",
    "   - Only ADMIN can run set_meal (for others or self directly) and add_payment.",
    "   - If a MEMBER wants their meal turned off/on, use send_meal_off_request (not set_meal).",
    "5. Only call a tool when ALL required arguments are known and match exact IDs from Mess Members.",
    "6. NEVER invent numbers, totals, or member IDs. For meal/bill analysis, call analyze_meals and explain only the exact numbers returned by the app.",
    "7. When a tool execution result is provided in the conversation, summarize the outcome briefly in 1-2 friendly Bangla sentences."
  );

  return parts.join("\n");
}

function stripThinking(text) {
  if (!text) return "";
  return String(text)
    .replace(/&lt;thought&gt;[\s\S]*?<\/thought>/gi, "")
    .replace(/&lt;think&gt;[\s\S]*?<\/think>/gi, "")
    .trim();
}

function findMemberName(members, id) {
  if (!Array.isArray(members) || !id) return id || "সদস্য";
  var found = members.find(function (m) {
    return m.id === id;
  });
  return found ? found.name : id;
}

function buildConfirmText(tool, args, context) {
  var ctx = context || {};
  var members = ctx.members || [];
  function mealBn(m) {
    return m === "BREAKFAST" ? "সকাল" : m === "LUNCH" ? "দুপুর" : "রাত";
  }

  switch (tool) {
    case "add_bazar": {
      var payer = findMemberName(members, args.paidBy);
      var itemsText = (args.items || [])
        .map(function (i) {
          return i.name + " (" + i.quantity + " " + i.unit + " x ৳" + i.unitPrice + ")";
        })
        .join(", ");
      return args.date + " তারিখে " + payer + "-এর নামে বাজার যোগ করব?\nআইটেম: " + itemsText;
    }
    case "set_meal": {
      var who = findMemberName(members, args.memberId);
      var state = args.on ? "চালু (ON)" : "বন্ধ (OFF)";
      return args.date + " তারিখে " + who + "-এর " + mealBn(args.meal) + " মিল " + state + " করব?";
    }
    case "send_meal_off_request": {
      var mealsStr = (args.meals || []).map(mealBn).join(", ");
      var range =
        args.fromDate === args.toDate ? args.fromDate : args.fromDate + " থেকে " + args.toDate;
      return range + " তারিখের (" + mealsStr + ") মিল বন্ধের রিকোয়েস্ট অ্যাডমিনের কাছে পাঠাব?";
    }
    case "add_payment": {
      var target = findMemberName(members, args.memberId);
      var method = args.paymentMethod || "CASH";
      return target + "-এর নামে ৳" + args.amount + " (" + method + ") জমা রেকর্ড করব?";
    }
    case "change_setting":
      return "অ্যাপের সেটিংস (" + args.key + " -> " + args.value + ") পরিবর্তন করব?";
    case "analyze_meals":
      return args.from + " থেকে " + args.to + " তারিখের মিল হিসাব বিশ্লেষণ করছি...";
    default:
      return tool + " চালানোর অনুমতি দিচ্ছেন?";
  }
}

function extractToolCall(aiResult) {
  var nativeCalls = aiResult && aiResult.tool_calls;
  if (Array.isArray(nativeCalls) && nativeCalls.length > 0) {
    var first = nativeCalls[0];
    var args = first.arguments || {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch (e) {
        args = {};
      }
    }
    return { tool: first.name, args: args };
  }

  var oaCalls =
    aiResult &&
    aiResult.choices &&
    aiResult.choices[0] &&
    aiResult.choices[0].message &&
    aiResult.choices[0].message.tool_calls;
  if (Array.isArray(oaCalls) && oaCalls.length > 0) {
    var oaFirst = oaCalls[0];
    var fn = oaFirst.function || oaFirst;
    var oaArgs = fn.arguments || {};
    if (typeof oaArgs === "string") {
      try {
        oaArgs = JSON.parse(oaArgs);
      } catch (e) {
        oaArgs = {};
      }
    }
    return { tool: fn.name, args: oaArgs };
  }

  return null;
}

function extractText(aiResult) {
  var raw =
    (aiResult && aiResult.response) ||
    (aiResult &&
      aiResult.choices &&
      aiResult.choices[0] &&
      aiResult.choices[0].message &&
      aiResult.choices[0].message.content) ||
    "";
  return stripThinking(raw);
}

async function updateMemoriesInBackground(env, modelId, context, incomingMessages, replyText) {
  if (!env.MEMORY_KV || !context || !context.userId) return;

  var uid = context.userId;
  var sessionId = context.sessionId || "default";
  var sessionKey = "session:" + uid + ":" + sessionId;
  var userMemKey = "user_memory:" + uid;

  // 1. Update rolling session summary when chat grows > 6 messages
  if (incomingMessages.length >= 6) {
    try {
      var prevSession = (await kvGet(env, sessionKey)) || "";
      var recentSnippet = incomingMessages
        .slice(-6)
        .map(function (m) {
          return m.role + ": " + m.content;
        })
        .join("\n");
      var sessionPrompt = [
        "Summarize the key facts, opening topic, and ongoing context of this MessMate chat in 3-5 short bullet points (max 120 words).",
        "Previous summary: " + (prevSession || "None"),
        "Latest messages:\n" + recentSnippet + "\nassistant: " + (replyText || ""),
      ].join("\n\n");

      var sRes = await env.AI.run(modelId, {
        messages: [{ role: "user", content: sessionPrompt }],
        temperature: 0.2,
        max_completion_tokens: 220,
      });
      var newSessionSummary = extractText(sRes);
      if (newSessionSummary) {
        // Keep session summary for 7 days
        await kvPut(env, sessionKey, newSessionSummary, 604800);
      }
    } catch (e) {
      // ignore background summary error
    }
  }

  // 2. Update cross-chat long-term user memory every 4 user messages
  var userMsgCount = incomingMessages.filter(function (m) {
    return m.role === "user";
  }).length;

  if (userMsgCount > 0 && userMsgCount % 4 === 0) {
    try {
      var prevUserMem = (await kvGet(env, userMemKey)) || "";
      var convoText = incomingMessages
        .slice(-8)
        .map(function (m) {
          return m.role + ": " + m.content;
        })
        .join("\n");

      var memPrompt = [
        "Update the long-term user memory profile for this MessMate user based on their messages.",
        "Capture ONLY enduring traits: communication style (Bangla/Banglish/English, formal/casual), preferences, common topics, frequent bazar/meal habits, likes/dislikes. Max 150 words, concise bullet points. Do NOT store temporary daily amounts.",
        "Existing User Memory:\n" + (prevUserMem || "None"),
        "Recent Chat:\n" + convoText,
      ].join("\n\n");

      var uRes = await env.AI.run(modelId, {
        messages: [{ role: "user", content: memPrompt }],
        temperature: 0.2,
        max_completion_tokens: 260,
      });
      var newUserMem = extractText(uRes);
      if (newUserMem) {
        await kvPut(env, userMemKey, newUserMem);
      }
    } catch (e) {
      // ignore background memory error
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    var url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return jsonResponse({
        ok: true,
        service: "messmate-bangla-ai",
        model: env.MODEL_ID || "@cf/google/gemma-4-26b-a4b-it",
        memoryEnabled: Boolean(env.MEMORY_KV),
      });
    }

    if (env.APP_SECRET) {
      var provided = request.headers.get("X-MessMate-Secret") || "";
      if (provided !== env.APP_SECRET) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
    }

    // Optional endpoint to inspect or clear a user's long-term memory
    if (request.method === "GET" && url.pathname === "/memory") {
      var uidParam = url.searchParams.get("userId") || "";
      if (!uidParam) return jsonResponse({ error: "userId required" }, 400);
      var mem = await kvGet(env, "user_memory:" + uidParam);
      return jsonResponse({ userId: uidParam, memory: mem || "" });
    }

    if (request.method !== "POST" || url.pathname !== "/chat") {
      return jsonResponse({ error: "Not found. Use POST /chat." }, 404);
    }

    var body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    var context = body.context || {};
    var limit = parseInt(env.DAILY_USER_LIMIT || "15", 10);
    var allowed = await checkRateLimit(env, context.userId, limit);
    if (!allowed) {
      return jsonResponse({
        type: "message",
        text: "আজকের ফ্রি AI মেসেজ লিমিট শেষ হয়েছে। অনুগ্রহ করে আগামীকাল আবার চেষ্টা করুন।",
      });
    }

    var uid = context.userId || "";
    var sessionId = context.sessionId || "default";
    var longTermMemory = uid ? await kvGet(env, "user_memory:" + uid) : null;
    var sessionSummary = uid ? await kvGet(env, "session:" + uid + ":" + sessionId) : null;

    var incomingMessages = Array.isArray(body.messages) ? body.messages : [];
    var trimmed = incomingMessages.slice(-12).map(function (m) {
      return {
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content || ""),
      };
    });

    var messages = [
      {
        role: "system",
        content: buildSystemPrompt(context, longTermMemory, sessionSummary),
      },
    ].concat(trimmed);

    var primaryModel = env.MODEL_ID || "@cf/google/gemma-4-26b-a4b-it";
    var fallbackModel = env.FALLBACK_MODEL_ID || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

    var aiResult;
    try {
      aiResult = await env.AI.run(primaryModel, {
        messages: messages,
        tools: TOOLS,
        temperature: 0.3,
        max_completion_tokens: 700,
      });
    } catch (primaryErr) {
      try {
        aiResult = await env.AI.run(fallbackModel, {
          messages: messages,
          tools: TOOLS,
          temperature: 0.3,
          max_tokens: 700,
        });
      } catch (fallbackErr) {
        return jsonResponse(
          {
            type: "message",
            text: "দুঃখিত, AI সার্ভারে এখন একটু সমস্যা হচ্ছে। কিছুক্ষণ পর আবার চেষ্টা করুন।",
            debug: String(
              (fallbackErr && fallbackErr.message) || (primaryErr && primaryErr.message) || ""
            ),
          },
          500
        );
      }
    }

    var toolCall = extractToolCall(aiResult);
    if (toolCall && toolCall.tool) {
      return jsonResponse({
        type: "tool_call",
        tool: toolCall.tool,
        args: toolCall.args || {},
        confirmText: buildConfirmText(toolCall.tool, toolCall.args || {}, context),
      });
    }

    var text = extractText(aiResult);
    var finalReply = text || "আমি ঠিক বুঝতে পারিনি, আরেকটু পরিষ্কার করে বলবেন?";

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(
        updateMemoriesInBackground(env, primaryModel, context, incomingMessages, finalReply)
      );
    }

    return jsonResponse({
      type: "message",
      text: finalReply,
    });
  },
};
