/**
 * MessMate Bangla AI - Cloudflare Worker (v3 Fast + 2-Tier Memory + Dhaka Time)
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

function getDhakaDateTime() {
  var now = new Date();
  var utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  var dhaka = new Date(utcMs + 6 * 3600000);
  var yyyy = dhaka.getFullYear();
  var mm = String(dhaka.getMonth() + 1).padStart(2, "0");
  var dd = String(dhaka.getDate()).padStart(2, "0");
  var hh = String(dhaka.getHours()).padStart(2, "0");
  var min = String(dhaka.getMinutes()).padStart(2, "0");
  var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return {
    date: yyyy + "-" + mm + "-" + dd,
    time: hh + ":" + min,
    day: days[dhaka.getDay()],
  };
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
  var dhaka = getDhakaDateTime();
  var key = "ratelimit:" + dhaka.date + ":" + (userId || "anon");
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
  var dhaka = getDhakaDateTime();
  var membersList = Array.isArray(ctx.members)
    ? ctx.members
        .map(function (m) {
          return "- " + m.name + ' (id: "' + m.id + '", role: ' + (m.role || "MEMBER") + ")";
        })
        .join("\n")
    : "No member list provided.";

  var today = ctx.today || dhaka.date;
  var uid = ctx.userId || "";

  var parts = [
    "You are MessMate Bangla AI - a fast, concise, friendly assistant inside the MessMate app.",
    "",
    "Current Session Context (Bangladesh Time Asia/Dhaka):",
    '- Current User: ' + (ctx.userName || "User") + ' (id: "' + uid + '", role: ' + (ctx.role || "MEMBER") + ")",
    "- Today's Date: " + today + " (" + dhaka.day + ")",
    "- Current Time: " + dhaka.time + " BST",
    "- Active Month: " + (ctx.activeMonth || today.slice(0, 7)),
    "- App Language: " + (ctx.language || "BANGLA"),
    "- Mess Members:",
    membersList,
    "",
    "MessMate App Rules:",
    "- Meal weights: Breakfast = 0.5, Lunch = 1.0, Dinner = 0.5 (full day = 2.0).",
    "- Guest meals use the exact same 0.5/1.0/0.5 weights, add to the host's meal count, and are billed at the normal mess meal rate (no separate guest fee).",
    "- Only Mess Admin can toggle member meals (set_meal) or record deposits (add_payment). When role is ADMIN, NEVER call send_meal_off_request—always use set_meal directly even for the Admin own meal. Only MEMBER uses send_meal_off_request.",
    "- Bazar duty rotates daily; max 1 reminder before 14:00 and 1 at/after 14:00; today's Bazar person cannot remind themselves.",
  ];

  if (longTermMemory) {
    parts.push("");
    parts.push("Long-Term User Memory (style & preferences):");
    parts.push(longTermMemory);
  }

  if (sessionSummary) {
    parts.push("");
    parts.push("Earlier Context From This Chat:");
    parts.push(sessionSummary);
  }

  parts.push(
    "",
    "Strict Reply Rules:",
    "1. Reply in 1-2 short, natural Bangla sentences unless a breakdown is requested.",
    '2. NEVER guess missing required fields. If "paidBy" is missing for bazar, ask who paid.',
    '3. "আমার নামে" or "আমি দিছি" -> use current user id "' + uid + '".',
    "4. Only call a tool when ALL required arguments are known and match exact member IDs.",
    "5. NEVER invent numbers or balances. Use analyze_meals to read real numbers, then state only those numbers.",
    "6. When [TOOL_RESULT ...] is given, summarize the result in 1-2 short friendly Bangla sentences without calling another tool."
  );

  return parts.join("\n");
}

function stripThinking(text) {
  if (!text) return "";
  return String(text)
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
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

function runWithTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise(function (_, reject) {
      setTimeout(function () {
        reject(new Error("AI model timeout after " + ms + "ms"));
      }, ms);
    }),
  ]);
}

async function updateMemoriesInBackground(env, modelId, context, incomingMessages, replyText) {
  if (!env.MEMORY_KV || !context || !context.userId) return;

  var uid = context.userId;
  var sessionId = context.sessionId || "default";
  var sessionKey = "session:" + uid + ":" + sessionId;
  var userMemKey = "user_memory:" + uid;

  if (incomingMessages.length >= 6) {
    try {
      var prevSession = (await kvGet(env, sessionKey)) || "";
      var recentSnippet = incomingMessages
        .slice(-6)
        .map(function (m) {
          var c = Array.isArray(m.content)
            ? m.content.filter(function (p) { return p && p.type === "text"; }).map(function (p) { return p.text; }).join(" ")
            : String(m.content || "");
          return m.role + ": " + c;
        })
        .join("\n");
      var sessionPrompt = [
        "Summarize the key facts, opening topic, and ongoing context of this MessMate chat in 3-5 short bullet points (max 100 words).",
        "Previous summary: " + (prevSession || "None"),
        "Latest messages:\n" + recentSnippet + "\nassistant: " + (replyText || ""),
      ].join("\n\n");

      var sRes = await env.AI.run(modelId, {
        messages: [{ role: "user", content: sessionPrompt }],
        temperature: 0.2,
        max_completion_tokens: 180,
        chat_template_kwargs: { enable_thinking: false },
      });
      var newSessionSummary = extractText(sRes);
      if (newSessionSummary) {
        await kvPut(env, sessionKey, newSessionSummary, 604800);
      }
    } catch (e) {
      // ignore background summary error
    }
  }

  var userMsgCount = incomingMessages.filter(function (m) {
    return m.role === "user";
  }).length;

  if (userMsgCount > 0 && userMsgCount % 4 === 0) {
    try {
      var prevUserMem = (await kvGet(env, userMemKey)) || "";
      var convoText = incomingMessages
        .slice(-8)
        .map(function (m) {
          var c = Array.isArray(m.content)
            ? m.content.filter(function (p) { return p && p.type === "text"; }).map(function (p) { return p.text; }).join(" ")
            : String(m.content || "");
          return m.role + ": " + c;
        })
        .join("\n");

      var memPrompt = [
        "Update the long-term user memory profile for this MessMate user based on their messages.",
        "Capture ONLY enduring traits: communication style, preferences, common topics, frequent habits. Max 120 words, concise bullet points.",
        "Existing User Memory:\n" + (prevUserMem || "None"),
        "Recent Chat:\n" + convoText,
      ].join("\n\n");

      var uRes = await env.AI.run(modelId, {
        messages: [{ role: "user", content: memPrompt }],
        temperature: 0.2,
        max_completion_tokens: 200,
        chat_template_kwargs: { enable_thinking: false },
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
        dhakaTime: getDhakaDateTime(),
      });
    }

    if (env.APP_SECRET) {
      var provided = request.headers.get("X-MessMate-Secret") || "";
      if (provided !== env.APP_SECRET) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
    }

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
    var limit = parseInt(env.DAILY_USER_LIMIT || "25", 10);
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
    var trimmed = incomingMessages.slice(-10).map(function (m) {
      return {
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content || ""),
      };
    });

    var lastContent = trimmed.length > 0 ? trimmed[trimmed.length - 1].content : "";
    var isToolFollowUp = lastContent.indexOf("[TOOL_RESULT") === 0;

    var attachment = body.attachment && typeof body.attachment === "object" ? body.attachment : null;
    var textOnlyMessages = trimmed.map(function (m) {
      return { role: m.role, content: m.content };
    });
    var primaryUserMessages = trimmed.map(function (m) {
      return { role: m.role, content: m.content };
    });

    if (!isToolFollowUp && attachment && primaryUserMessages.length > 0) {
      var lastIdx = primaryUserMessages.length - 1;
      if (primaryUserMessages[lastIdx].role === "user") {
        var attName = String(attachment.name || "file").slice(0, 120);
        var attMime = String(attachment.mimeType || "application/octet-stream").slice(0, 80);
        var attText = attachment.textContent ? String(attachment.textContent).slice(0, 12000) : "";
        var attImg = attachment.imageBase64 ? String(attachment.imageBase64).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "") : "";

        var basePrompt = String(primaryUserMessages[lastIdx].content || "").trim() || ("Please analyze this attached file: " + attName);
        if (attText) {
          basePrompt = basePrompt + "\n\n[Attached File: " + attName + " (" + attMime + ")]\n" + attText;
        } else if (attImg) {
          basePrompt = basePrompt + "\n[Attached Image/Document Page: " + attName + " (" + attMime + ")]";
        }
        textOnlyMessages[lastIdx].content = basePrompt;

        if (attImg) {
          primaryUserMessages[lastIdx].content = [
            { type: "text", text: basePrompt },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64," + attImg } },
          ];
        } else {
          primaryUserMessages[lastIdx].content = basePrompt;
        }
      }
    }

    var systemMsg = {
      role: "system",
      content: buildSystemPrompt(context, longTermMemory, sessionSummary),
    };
    var primaryMessages = [systemMsg].concat(primaryUserMessages);
    var fallbackMessages = [systemMsg].concat(textOnlyMessages);

    var primaryModel = env.MODEL_ID || "@cf/google/gemma-4-26b-a4b-it";
    var fallbackModel = env.FALLBACK_MODEL_ID || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

    var aiResult;
    try {
      var primaryPayload = {
        messages: primaryMessages,
        temperature: 0.25,
        max_completion_tokens: 450,
        chat_template_kwargs: { enable_thinking: false },
      };
      if (!isToolFollowUp) {
        primaryPayload.tools = TOOLS;
      }
      aiResult = await runWithTimeout(env.AI.run(primaryModel, primaryPayload), 22000);
    } catch (primaryErr) {
      try {
        var fallbackPayload = {
          messages: fallbackMessages,
          temperature: 0.25,
          max_tokens: 450,
        };
        if (!isToolFollowUp) {
          fallbackPayload.tools = TOOLS;
        }
        aiResult = await runWithTimeout(env.AI.run(fallbackModel, fallbackPayload), 20000);
      } catch (fallbackErr) {
        return jsonResponse(
          {
            type: "message",
            text: "দুঃখিত, AI সার্ভার সাড়া দিতে দেরি করছে। একটু পর আবার চেষ্টা করুন।",
            debug: String(
              (fallbackErr && fallbackErr.message) || (primaryErr && primaryErr.message) || ""
            ),
          },
          500
        );
      }
    }

    if (!isToolFollowUp) {
      var toolCall = extractToolCall(aiResult);
      if (toolCall && toolCall.tool) {
        return jsonResponse({
          type: "tool_call",
          tool: toolCall.tool,
          args: toolCall.args || {},
          confirmText: buildConfirmText(toolCall.tool, toolCall.args || {}, context),
        });
      }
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