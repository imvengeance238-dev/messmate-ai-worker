/**
 * MessMate Bangla AI - Cloudflare Worker (v4 D1+R2 Persistent Chats & Files + KV Memory)
 * Free-tier AI backend using @cf/google/gemma-4-26b-a4b-it + Cloudflare D1 + R2 + KV
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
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
          date: { type: "string", description: "Purchase date in YYYY-MM-DD format." },
          paidBy: { type: "string", description: "Exact memberId (uid) of the member who paid for the bazar." },
          items: {
            type: "array",
            description: "List of purchased items.",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "Item name in Bangla or English." },
                quantity: { type: "number", description: "Numeric quantity." },
                unit: { type: "string", description: "Unit such as kg, pc, L, g, packet." },
                unitPrice: { type: "number", description: "Price per single unit in BDT." },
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
      description: "Turn a member's meal ON or OFF for a specific date and meal period. Only Admins can change meals.",
      parameters: {
        type: "object",
        properties: {
          memberId: { type: "string", description: "Exact memberId (uid) of the member." },
          date: { type: "string", description: "Date in YYYY-MM-DD format." },
          meals: {
            type: "array",
            items: { type: "string", enum: ["BREAKFAST", "LUNCH", "DINNER"] },
          },
          status: { type: "string", enum: ["ON", "OFF"] },
        },
        required: ["memberId", "date", "meals", "status"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_meal_off_request",
      description: "Submit a meal-off request to the Mess Admin (for regular members only).",
      parameters: {
        type: "object",
        properties: {
          fromDate: { type: "string", description: "Start date in YYYY-MM-DD format." },
          toDate: { type: "string", description: "End date in YYYY-MM-DD format." },
          meals: {
            type: "array",
            items: { type: "string", enum: ["BREAKFAST", "LUNCH", "DINNER"] },
          },
          reason: { type: "string", description: "Short reason in Bangla or English." },
        },
        required: ["fromDate", "meals"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_payment",
      description: "Record a deposit/payment from a mess member. Only Admins can record payments.",
      parameters: {
        type: "object",
        properties: {
          memberId: { type: "string", description: "Exact memberId (uid) of the member." },
          amount: { type: "number", description: "Amount in BDT." },
          method: { type: "string", enum: ["CASH", "BKASH", "NAGAD", "BANK_TRANSFER"] },
        },
        required: ["memberId", "amount"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "change_setting",
      description: "Update app settings such as theme, language, or pull-to-refresh animation.",
      parameters: {
        type: "object",
        properties: {
          setting: { type: "string", enum: ["theme", "language", "pull_refresh_animation"] },
          value: { type: "string" },
        },
        required: ["setting", "value"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "analyze_meals",
      description: "Fetch and analyze mess meal counts, bazar costs, meal rate, or member meal details for a date range.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "Start date YYYY-MM-DD." },
          to: { type: "string", description: "End date YYYY-MM-DD." },
          memberId: { type: "string", description: "Optional memberId (uid)." },
        },
        required: ["from", "to"],
      },
    },
  },
];

let dbInitialized = false;

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS_HEADERS),
  });
}

function getDhakaNowInfo() {
  const now = new Date();
  const dhakaTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  const dhakaDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const dhakaWeekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Dhaka",
    weekday: "long",
  }).format(now);
  return { dhakaDate, dhakaTime, dhakaWeekday };
}

async function ensureDbSchema(env) {
  if (!env.DB || dbInitialized) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS ai_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, mess_id TEXT, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_ai_sessions_user ON ai_sessions(user_id, updated_at DESC)"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS ai_messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, attachments_json TEXT, created_at INTEGER NOT NULL)"
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_ai_messages_session ON ai_messages(session_id, created_at ASC)"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS ai_files (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, r2_key TEXT NOT NULL, created_at INTEGER NOT NULL)"
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_ai_files_session ON ai_files(session_id, created_at ASC)"
    ),
  ]);
  dbInitialized = true;
}

function sanitizeFileName(name) {
  return String(name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "file";
}

function decodeBase64ToUint8Array(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function makeChatTitle(promptText) {
  const clean = String(promptText || "").replace(/\s+/g, " ").trim();
  if (!clean) return "নতুন চ্যাট";
  return clean.length > 44 ? clean.slice(0, 44) + "..." : clean;
}

async function persistChatTurn(env, userId, messId, sessionId, userPrompt, assistantReply, attachments) {
  if (!userId || !sessionId) return;
  const now = Date.now();
  const title = makeChatTitle(userPrompt || assistantReply);
  const attJson = Array.isArray(attachments) && attachments.length > 0 ? JSON.stringify(attachments) : null;

  if (env.DB) {
    try {
      await ensureDbSchema(env);
      const existing = await env.DB.prepare("SELECT id, title FROM ai_sessions WHERE id = ? AND user_id = ?")
        .bind(sessionId, userId)
        .first();
      if (!existing) {
        await env.DB.prepare(
          "INSERT INTO ai_sessions (id, user_id, mess_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
        )
          .bind(sessionId, userId, messId || "", title, now, now)
          .run();
      } else {
        await env.DB.prepare("UPDATE ai_sessions SET updated_at = ? WHERE id = ? AND user_id = ?")
          .bind(now, sessionId, userId)
          .run();
      }
      const stmts = [];
      if (userPrompt) {
        stmts.push(
          env.DB.prepare(
            "INSERT INTO ai_messages (id, session_id, user_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
          ).bind(crypto.randomUUID(), sessionId, userId, "user", userPrompt, attJson, now)
        );
      }
      if (assistantReply) {
        stmts.push(
          env.DB.prepare(
            "INSERT INTO ai_messages (id, session_id, user_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
          ).bind(crypto.randomUUID(), sessionId, userId, "assistant", assistantReply, null, now + 1)
        );
      }
      if (stmts.length > 0) await env.DB.batch(stmts);
      return;
    } catch (_) {}
  }

  if (env.MEMORY_KV) {
    try {
      const idxKey = "chat_index:" + userId;
      const msgKey = "chat_msgs:" + userId + ":" + sessionId;
      const idxRaw = await env.MEMORY_KV.get(idxKey);
      const idxList = idxRaw ? JSON.parse(idxRaw) : [];
      const found = idxList.find(function (s) { return s.id === sessionId; });
      if (!found) {
        idxList.unshift({ id: sessionId, title: title, messId: messId || "", createdAt: now, updatedAt: now, messageCount: 0 });
      } else {
        found.updatedAt = now;
      }
      const msgRaw = await env.MEMORY_KV.get(msgKey);
      const msgList = msgRaw ? JSON.parse(msgRaw) : [];
      if (userPrompt) {
        msgList.push({ id: crypto.randomUUID(), role: "user", content: userPrompt, attachments: attachments || [], createdAt: now });
      }
      if (assistantReply) {
        msgList.push({ id: crypto.randomUUID(), role: "assistant", content: assistantReply, attachments: [], createdAt: now + 1 });
      }
      const target = idxList.find(function (s) { return s.id === sessionId; });
      if (target) target.messageCount = msgList.length;
      idxList.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
      await env.MEMORY_KV.put(msgKey, JSON.stringify(msgList));
      await env.MEMORY_KV.put(idxKey, JSON.stringify(idxList.slice(0, 60)));
    } catch (_) {}
  }
}

async function listUserChats(env, userId) {
  if (!userId) return [];
  if (env.DB) {
    await ensureDbSchema(env);
    const res = await env.DB.prepare(
      "SELECT s.id, s.title, s.mess_id AS messId, s.created_at AS createdAt, s.updated_at AS updatedAt, (SELECT COUNT(*) FROM ai_messages m WHERE m.session_id = s.id) AS messageCount FROM ai_sessions s WHERE s.user_id = ? ORDER BY s.updated_at DESC LIMIT 60"
    )
      .bind(userId)
      .all();
    return res.results || [];
  }
  if (env.MEMORY_KV) {
    const raw = await env.MEMORY_KV.get("chat_index:" + userId);
    return raw ? JSON.parse(raw) : [];
  }
  return [];
}

async function getUserChatDetail(env, userId, sessionId) {
  if (!userId || !sessionId) return { session: null, messages: [] };
  if (env.DB) {
    await ensureDbSchema(env);
    const session = await env.DB.prepare(
      "SELECT id, title, mess_id AS messId, created_at AS createdAt, updated_at AS updatedAt FROM ai_sessions WHERE id = ? AND user_id = ?"
    )
      .bind(sessionId, userId)
      .first();
    if (!session) return { session: null, messages: [] };
    const msgsRes = await env.DB.prepare(
      "SELECT id, role, content, attachments_json AS attachmentsJson, created_at AS createdAt FROM ai_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC"
    )
      .bind(sessionId, userId)
      .all();
    const messages = (msgsRes.results || []).map(function (m) {
      let attachments = [];
      if (m.attachmentsJson) {
        try { attachments = JSON.parse(m.attachmentsJson); } catch (_) {}
      }
      return {
        id: m.id,
        role: m.role,
        content: m.content,
        attachments: attachments,
        createdAt: m.createdAt,
      };
    });
    return { session: session, messages: messages };
  }
  if (env.MEMORY_KV) {
    const idxRaw = await env.MEMORY_KV.get("chat_index:" + userId);
    const idxList = idxRaw ? JSON.parse(idxRaw) : [];
    const session = idxList.find(function (s) { return s.id === sessionId; }) || null;
    const msgRaw = await env.MEMORY_KV.get("chat_msgs:" + userId + ":" + sessionId);
    const messages = msgRaw ? JSON.parse(msgRaw) : [];
    return { session: session, messages: messages };
  }
  return { session: null, messages: [] };
}

async function deleteUserChat(env, userId, sessionId) {
  if (!userId || !sessionId) return;
  if (env.DB) {
    await ensureDbSchema(env);
    const filesRes = await env.DB.prepare("SELECT r2_key AS r2Key FROM ai_files WHERE session_id = ? AND user_id = ?")
      .bind(sessionId, userId)
      .all();
    if (env.CHAT_BUCKET && filesRes.results) {
      for (const f of filesRes.results) {
        if (f.r2Key) {
          try { await env.CHAT_BUCKET.delete(f.r2Key); } catch (_) {}
        }
      }
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM ai_files WHERE session_id = ? AND user_id = ?").bind(sessionId, userId),
      env.DB.prepare("DELETE FROM ai_messages WHERE session_id = ? AND user_id = ?").bind(sessionId, userId),
      env.DB.prepare("DELETE FROM ai_sessions WHERE id = ? AND user_id = ?").bind(sessionId, userId),
    ]);
  }
  if (env.MEMORY_KV) {
    try {
      await env.MEMORY_KV.delete("chat_msgs:" + userId + ":" + sessionId);
      await env.MEMORY_KV.delete("session:" + userId + ":" + sessionId);
      const idxRaw = await env.MEMORY_KV.get("chat_index:" + userId);
      if (idxRaw) {
        const filtered = JSON.parse(idxRaw).filter(function (s) { return s.id !== sessionId; });
        await env.MEMORY_KV.put("chat_index:" + userId, JSON.stringify(filtered));
      }
    } catch (_) {}
  }
}

async function loadMemories(env, userId, sessionId) {
  const result = { sessionSummary: "", userProfileMemory: "" };
  if (!env.MEMORY_KV || !userId) return result;
  try {
    const keys = [];
    if (sessionId) keys.push(env.MEMORY_KV.get("session:" + userId + ":" + sessionId));
    else keys.push(Promise.resolve(null));
    keys.push(env.MEMORY_KV.get("user_memory:" + userId));
    const vals = await Promise.all(keys);
    result.sessionSummary = vals[0] || "";
    result.userProfileMemory = vals[1] || "";
  } catch (_) {}
  return result;
}

async function updateMemories(env, userId, sessionId, prevSummary, prevProfile, recentTurns) {
  if (!env.MEMORY_KV || !userId || !Array.isArray(recentTurns) || recentTurns.length === 0) return;
  try {
    const transcript = recentTurns
      .slice(-6)
      .map(function (m) {
        return String(m.role || "user").toUpperCase() + ": " + String(m.content || "").slice(0, 300);
      })
      .join("\n");

    const memPrompt = [
      "Extract compact memory in JSON ONLY with two keys: sessionSummary and userProfileMemory.",
      "sessionSummary: <= 450 chars summarizing this chat session.",
      "userProfileMemory: <= 450 chars of durable user preferences/habits only. Keep existing facts unless updated.",
      "Previous sessionSummary: " + (prevSummary || "(none)"),
      "Previous userProfileMemory: " + (prevProfile || "(none)"),
      "Recent turns:\n" + transcript,
    ].join("\n");

    const modelId = env.FALLBACK_MODEL_ID || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const resp = await env.AI.run(modelId, {
      messages: [
        { role: "system", content: "Return strictly valid minified JSON with keys sessionSummary and userProfileMemory." },
        { role: "user", content: memPrompt },
      ],
      max_completion_tokens: 260,
      temperature: 0.1,
    });

    const raw = (resp && (resp.response || (resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content))) || "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return;
    const parsed = JSON.parse(jsonMatch[0]);
    if (sessionId && parsed.sessionSummary) {
      await env.MEMORY_KV.put("session:" + userId + ":" + sessionId, String(parsed.sessionSummary).slice(0, 600), {
        expirationTtl: 60 * 60 * 24 * 30,
      });
    }
    if (parsed.userProfileMemory) {
      await env.MEMORY_KV.put("user_memory:" + userId, String(parsed.userProfileMemory).slice(0, 600));
    }
  } catch (_) {}
}

function buildSystemPrompt(context, memories) {
  const ctx = context || {};
  const nowInfo = getDhakaNowInfo();
  const today = ctx.today || nowInfo.dhakaDate;
  const membersList = Array.isArray(ctx.members)
    ? ctx.members.map(function (m) { return m.name + " (id: " + m.id + ", role: " + m.role + ")"; }).join("; ")
    : "No members list provided";

  return [
    "You are MessMate Bangla AI (বাংলা এআই), the intelligent assistant inside the MessMate mess management app.",
    "Always reply in warm, concise, natural Bengali (1-2 short sentences for casual chat, or well-structured Markdown with # / ## / ### headings and bullet points for explanations, plans, or meal/file analysis).",
    "Do NOT force headings, lists, or UI blocks on simple greetings, short Q&A, or quick confirmations.",
    "Dynamic UI Blocks (Optional — use ONLY when genuinely helpful for plans, comparisons, checklists, charts, or workflows):",
    "Write clean, modern Bangla/English responses without cluttered emojis in headings and NEVER use ####/#####/###### hashtags (use ## for major sections and ### for subsections).",
    "Proactively choose Dynamic UI blocks (table, checklist, chart, flowchart, timeline, summary_card, accordion) whenever visual structure genuinely makes the answer clearer—even when the user did not explicitly ask for one. Do NOT force cards on casual greetings.",
    "Whenever the user asks for a table or comparison (even for a short/concise reply), ALWAYS emit a valid table :::ui-block with exact keys: title, headers (string array), rows (array of string arrays).",
    "When a visual component makes the answer much clearer, embed one or more fenced blocks using exact delimiters :::ui-block and ::: containing valid JSON:",
    "- Interactive Checklist (for tasks/shopping/todo): :::ui-block\n{\"type\":\"checklist\",\"title\":\"Title\",\"items\":[\"Item 1\",\"Item 2\"]}\n:::",
    "- Comparison Table (for comparing options/prices/members): :::ui-block\n{\"type\":\"table\",\"title\":\"Title\",\"headers\":[\"Col1\",\"Col2\"],\"rows\":[[\"A\",\"B\"]]}\n:::",
    "- Chart/Graph (for numeric trends or expense/meal breakdown): :::ui-block\n{\"type\":\"chart\",\"chartType\":\"bar\",\"title\":\"Title\",\"unit\":\"৳\",\"labels\":[\"A\",\"B\"],\"values\":[100,200]}\n:::",
    "- Flowchart/Workflow (for step-by-step process): :::ui-block\n{\"type\":\"flowchart\",\"title\":\"Title\",\"steps\":[{\"title\":\"Step 1\",\"detail\":\"Desc\"}]}\n:::",
    "- Timeline (for schedules/plans): :::ui-block\n{\"type\":\"timeline\",\"title\":\"Title\",\"items\":[{\"time\":\"Day 1\",\"title\":\"Task\",\"detail\":\"Desc\"}]}\n:::",
    "- Summary Card (for key stats): :::ui-block\n{\"type\":\"summary_card\",\"title\":\"Title\",\"items\":[{\"label\":\"Total\",\"value\":\"৳500\"}]}\n:::",
    "- Expandable Sections (for long guides): :::ui-block\n{\"type\":\"accordion\",\"title\":\"Title\",\"sections\":[{\"title\":\"Section\",\"content\":\"Details\"}]}\n:::",
    "Keep JSON strictly valid inside :::ui-block ... ::: and write natural Bengali explanation outside the block.",
    "Current Bangladesh Time (BST, Asia/Dhaka): " + today + " (" + nowInfo.dhakaWeekday + "), " + nowInfo.dhakaTime + ".",
    "Active User: " + (ctx.userName || "User") + " (id: " + (ctx.userId || "") + ", role: " + (ctx.role || "MEMBER") + ").",
    "Active Month: " + (ctx.activeMonth || today.slice(0, 7)) + ".",
    "Mess Members: " + membersList + ".",
    memories.userProfileMemory ? "Long-Term User Memory: " + memories.userProfileMemory : "",
    memories.sessionSummary ? "Session Summary: " + memories.sessionSummary : "",
    "Domain Rules:",
    "- Meal weights: BREAKFAST = 0.5, LUNCH = 1.0, DINNER = 0.5. Guest meals are billed at normal mess meal rate.",
    "- Only Mess Admin can toggle member meals (set_meal) or record deposits (add_payment). When role is ADMIN, NEVER call send_meal_off_request—always use set_meal directly even for the Admin own meal. Only MEMBER uses send_meal_off_request.",
    "- For bazar entries (add_bazar), if the user says আমি/আমার নামে/নিজের নামে, set paidBy to Active User id. If paid from mess fund, use MESS_FUND if present or ask.",
    "- NEVER invent member IDs, prices, or meal counts. If required info is missing, ask briefly in Bengali.",
    "- If the user asks about meals, bazar totals, or balances, call analyze_meals first, then answer clearly in Bengali from the [TOOL_RESULT].",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildConfirmText(toolName, args, context) {
  const members = Array.isArray(context && context.members) ? context.members : [];
  function memberName(uid) {
    if (uid === "MESS_FUND") return "মেস ফান্ড";
    const found = members.find(function (m) { return m.id === uid; });
    return found ? found.name : uid || "সদস্য";
  }

  switch (toolName) {
    case "add_bazar": {
      const items = Array.isArray(args.items) ? args.items : [];
      const lines = items
        .map(function (it) {
          const qty = Number(it.quantity || 1);
          const up = Number(it.unitPrice || 0);
          return "• " + (it.name || "বাজার") + " (" + qty + " " + (it.unit || "pc") + ") — ৳" + (qty * up).toFixed(2);
        })
        .join("\n");
      return "বাজার এন্ট্রি যোগ করবেন?\nতারিখ: " + (args.date || "আজ") + "\nপরিশোধ করেছেন: " + memberName(args.paidBy) + "\n" + lines;
    }
    case "set_meal": {
      const meals = Array.isArray(args.meals) ? args.meals.join(", ") : "";
      const st = args.status === "ON" ? "চালু (ON)" : "বন্ধ (OFF)";
      return memberName(args.memberId) + "-এর " + (args.date || "আজ") + " তারিখের " + meals + " মিল " + st + " করবেন?";
    }
    case "send_meal_off_request": {
      const meals = Array.isArray(args.meals) ? args.meals.join(", ") : "";
      return (args.fromDate || "আজ") + " থেকে " + (args.toDate || args.fromDate || "আজ") + " পর্যন্ত (" + meals + ") মিল বন্ধের রিকোয়েস্ট পাঠাবেন?";
    }
    case "add_payment": {
      return memberName(args.memberId) + "-এর নামে ৳" + Number(args.amount || 0).toFixed(2) + " (" + (args.method || "CASH") + ") জমা রেকর্ড করবেন?";
    }
    case "change_setting": {
      return "অ্যাপের সেটিংস (" + args.setting + " -> " + args.value + ") পরিবর্তন করবেন?";
    }
    default:
      return "আপনি কি এই কাজটি নিশ্চিত করতে চান?";
  }
}

async function runWithTimeout(promise, ms) {
  let timerId;
  const timeoutPromise = new Promise(function (_, reject) {
    timerId = setTimeout(function () {
      reject(new Error("AI_TIMEOUT"));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

async function invokeModel(env, modelId, payload) {
  return await runWithTimeout(env.AI.run(modelId, payload), 18000);
}

function extractAiResult(aiResponse) {
  if (!aiResponse) return { text: "", toolCalls: [] };
  if (Array.isArray(aiResponse.tool_calls) && aiResponse.tool_calls.length > 0) {
    return { text: aiResponse.response || "", toolCalls: aiResponse.tool_calls };
  }
  if (aiResponse.choices && aiResponse.choices[0] && aiResponse.choices[0].message) {
    const msg = aiResponse.choices[0].message;
    return {
      text: msg.content || "",
      toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    };
  }
  return { text: aiResponse.response || "", toolCalls: [] };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/health") {
      return jsonResponse({
        ok: true,
        service: "messmate-bangla-ai",
        dualAi: true,
        model: env.MODEL_ID || "@cf/google/gemma-4-26b-a4b-it",
        fallbackModel: env.FALLBACK_MODEL_ID || "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        voiceModel: env.VOICE_MODEL_ID || "@cf/openai/whisper-large-v3-turbo",
        hasDb: !!env.DB,
        hasR2: !!env.CHAT_BUCKET,
        hasKv: !!env.MEMORY_KV,
        dhaka: getDhakaNowInfo(),
      });
    }

    const expectedSecret = env.APP_SECRET || "";
    const providedSecret = request.headers.get("X-MessMate-Secret") || "";
    if (expectedSecret && providedSecret !== expectedSecret) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    if (request.method === "GET" && path === "/memory") {
      const userId = url.searchParams.get("userId") || "";
      const sessionId = url.searchParams.get("sessionId") || "";
      const mem = await loadMemories(env, userId, sessionId);
      return jsonResponse(mem);
    }

    if (request.method === "GET" && path === "/chats") {
      const userId = url.searchParams.get("userId") || "";
      if (!userId) return jsonResponse({ error: "Missing userId" }, 400);
      const sessions = await listUserChats(env, userId);
      return jsonResponse({ sessions: sessions });
    }

    if (path.indexOf("/chats/") === 0) {
      const sessionId = decodeURIComponent(path.slice("/chats/".length));
      const userId = url.searchParams.get("userId") || "";
      if (!userId || !sessionId) return jsonResponse({ error: "Missing userId or sessionId" }, 400);
      if (request.method === "GET") {
        const detail = await getUserChatDetail(env, userId, sessionId);
        return jsonResponse(detail);
      }
      if (request.method === "DELETE") {
        await deleteUserChat(env, userId, sessionId);
        return jsonResponse({ ok: true });
      }
    }

    if (request.method === "POST" && path === "/files") {
      try {
        if (!env.CHAT_BUCKET) {
          return jsonResponse({ error: "Cloudflare R2 bucket (CHAT_BUCKET) not configured." }, 500);
        }
        const body = await request.json();
        const userId = String(body.userId || "").trim();
        const sessionId = String(body.sessionId || "default").trim();
        const fileName = sanitizeFileName(body.fileName || "attachment");
        const mimeType = String(body.mimeType || "application/octet-stream");
        const bytes = decodeBase64ToUint8Array(body.base64Data || "");
        if (!userId || bytes.length === 0) {
          return jsonResponse({ error: "Missing userId or file data" }, 400);
        }
        if (bytes.length > 6 * 1024 * 1024) {
          return jsonResponse({ error: "File size exceeds 6 MB limit" }, 400);
        }
        const fileId = crypto.randomUUID();
        const r2Key = "attachments/" + userId + "/" + sessionId + "/" + fileId + "_" + fileName;
        await env.CHAT_BUCKET.put(r2Key, bytes, {
          httpMetadata: { contentType: mimeType },
        });
        if (env.DB) {
          await ensureDbSchema(env);
          await env.DB.prepare(
            "INSERT INTO ai_files (id, session_id, user_id, file_name, mime_type, size_bytes, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
          )
            .bind(fileId, sessionId, userId, fileName, mimeType, bytes.length, r2Key, Date.now())
            .run();
        }
        return jsonResponse({
          ok: true,
          file: {
            id: fileId,
            name: fileName,
            mimeType: mimeType,
            sizeBytes: bytes.length,
            r2Key: r2Key,
          },
        });
      } catch (err) {
        return jsonResponse({ error: (err && err.message) || "File upload failed" }, 500);
      }
    }

    if (request.method === "GET" && path.indexOf("/files/") === 0) {
      try {
        if (!env.CHAT_BUCKET) return jsonResponse({ error: "R2 not configured" }, 500);
        const fileId = decodeURIComponent(path.slice("/files/".length));
        const userId = url.searchParams.get("userId") || "";
        if (!fileId || !userId) return jsonResponse({ error: "Missing fileId or userId" }, 400);
        let r2Key = "";
        let fileName = "attachment";
        let mimeType = "application/octet-stream";
        if (env.DB) {
          await ensureDbSchema(env);
          const row = await env.DB.prepare(
            "SELECT r2_key AS r2Key, file_name AS fileName, mime_type AS mimeType FROM ai_files WHERE id = ? AND user_id = ?"
          )
            .bind(fileId, userId)
            .first();
          if (!row) return jsonResponse({ error: "File not found" }, 404);
          r2Key = row.r2Key;
          fileName = row.fileName;
          mimeType = row.mimeType || mimeType;
        } else {
          return jsonResponse({ error: "D1 metadata not bound" }, 500);
        }
        const obj = await env.CHAT_BUCKET.get(r2Key);
        if (!obj) return jsonResponse({ error: "File object missing in R2" }, 404);
        const headers = new Headers(CORS_HEADERS);
        headers.set("Content-Type", mimeType);
        headers.set("Content-Disposition", "inline; filename=\"" + fileName + "\"");
        return new Response(obj.body, { status: 200, headers: headers });
      } catch (err) {
        return jsonResponse({ error: (err && err.message) || "File download failed" }, 500);
      }
    }

    if (request.method === "POST" && path === "/transcribe") {
      try {
        const body = await request.json();
        const rawB64 = String(body.audioBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
        if (!rawB64) {
          return jsonResponse({ error: "Missing audioBase64" }, 400);
        }
        const mimeType = String(body.mimeType || "audio/wav").trim() || "audio/wav";
        const requestedLang = String(body.language || "bn").trim().toLowerCase();
        const sttLang = requestedLang === "en" ? "en" : "bn";
        const bin = atob(rawB64);
        const audioBytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) audioBytes[i] = bin.charCodeAt(i);

        const extractTranscript = (res) => {
          if (!res) return "";
          const dg = res.results && res.results.channels && res.results.channels[0] &&
            res.results.channels[0].alternatives && res.results.channels[0].alternatives[0] &&
            res.results.channels[0].alternatives[0].transcript;
          if (dg && String(dg).trim()) return String(dg).trim();
          if (res.text && String(res.text).trim()) return String(res.text).trim();
          return "";
        };

        let text = "";
        let usedVoiceModel = "";
        let groqError = "";

        // 1. Primary: Groq Whisper Large v3 (1.55B) — free tier, fast, high accuracy
        const groqKey = String(env.GROQ_API_KEY || "").trim();
        if (groqKey) {
          const groqModel = env.GROQ_VOICE_MODEL || "whisper-large-v3";
          try {
            const ext = mimeType.includes("m4a") || mimeType.includes("mp4") ? "m4a"
              : mimeType.includes("ogg") ? "ogg"
              : mimeType.includes("webm") ? "webm"
              : mimeType.includes("mpeg") || mimeType.includes("mp3") ? "mp3"
              : "wav";
            const form = new FormData();
            form.append("file", new Blob([audioBytes], { type: mimeType }), "voice." + ext);
            form.append("model", groqModel);
            form.append("language", sttLang);
            form.append("response_format", "json");
            form.append("temperature", "0");
            form.append(
              "prompt",
              sttLang === "bn"
                ? "বাংলাদেশি বাংলা ও ইংরেজি মিশ্র কথোপকথন। মেস, বাজার, আলু, চাল, ডাল, ডিম, তেল, মিল, জমা, হিসাব, meal rate, cost।"
                : "Clear English speech about MessMate meal and expense tracking."
            );

            const gResp = await runWithTimeout(
              fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
                method: "POST",
                headers: {
                  Authorization: "Bearer " + groqKey,
                },
                body: form,
              }),
              25000
            );
            if (gResp.ok) {
              const gJson = await gResp.json();
              text = String((gJson && gJson.text) || "").trim();
              if (text) usedVoiceModel = "groq:" + groqModel;
            } else {
              groqError = "Groq HTTP " + gResp.status;
            }
          } catch (errG) {
            groqError = (errG && errG.message) || "Groq failed";
          }
        }

        // 2. Fallback: Cloudflare Deepgram Nova-3
        if (!text) {
          const cfPrimary = env.VOICE_MODEL_ID || "@cf/deepgram/nova-3";
          usedVoiceModel = cfPrimary;
          try {
            const res1 = await runWithTimeout(
              env.AI.run(cfPrimary, {
                audio: { body: new Response(audioBytes).body, contentType: mimeType },
                language: sttLang,
                smart_format: true,
                punctuate: true,
                numerals: true,
              }),
              25000
            );
            text = extractTranscript(res1);
          } catch (_) {
            text = "";
          }
        }

        // 3. Fallback: Cloudflare Whisper Large v3 Turbo
        if (!text) {
          usedVoiceModel = "@cf/openai/whisper-large-v3-turbo";
          try {
            const res2 = await runWithTimeout(
              env.AI.run(usedVoiceModel, {
                audio: rawB64,
                language: sttLang,
                task: "transcribe",
                vad_filter: false,
                initial_prompt: sttLang === "bn"
                  ? "বাংলা অক্ষরে লিখুন: বাজার, আলু, চাল, ডিম, মিল চালু বা বন্ধ, জমা টাকা, হিসাব।"
                  : "Clear English speech.",
              }),
              25000
            );
            text = extractTranscript(res2);
          } catch (_) {
            text = "";
          }
        }

        // 4. Fallback: Legacy Cloudflare Whisper
        if (!text) {
          usedVoiceModel = "@cf/openai/whisper";
          const arr = Array.from(audioBytes);
          const res3 = await runWithTimeout(
            env.AI.run(usedVoiceModel, { audio: arr }),
            20000
          );
          text = extractTranscript(res3);
        }

        // Unified Bengali spelling, conjunct (যুক্তবর্ণ), punctuation & Devanagari script polish
        if (text && sttLang === "bn") {
          try {
            const fixModel = env.MODEL_ID || "@cf/google/gemma-4-26b-a4b-it";
            const fixRes = await runWithTimeout(
              env.AI.run(fixModel, {
                messages: [
                  {
                    role: "system",
                    content: [
                      "You are a fast Bangladeshi Bangla speech-to-text spelling & punctuation corrector.",
                      "Fix ONLY phonetic Whisper mistakes—especially wrong conjuncts (যুক্তবর্ণ) like 'এক্টু'->'একটু', 'জান্তে'->'জানতে', 'কর্ছো'->'করছো', 'বোলতে'->'বলতে', 'হোয়েছে'->'হয়েছে'—and fix natural Bangla punctuation (?, ।, ,).",
                      "If any Hindi/Devanagari words appear, rewrite them into natural Bengali script (বাংলা হরফ).",
                      "Keep the exact meaning, speaker tone (e.g., তুই/তুমি/আপনি), all English words, and all numbers unchanged.",
                      "Never answer the message, never add extra words, and return ONLY the corrected sentence with no quotes."
                    ].join(" ")
                  },
                  { role: "user", content: text }
                ],
                max_completion_tokens: 256,
                temperature: 0.0
              }),
              9000
            );
            const cleaned = extractAssistantText(fixRes);
            if (cleaned && cleaned.trim() && !/[\u0900-\u097F]/.test(cleaned)) {
              text = cleaned.trim().replace(/^["']|["']$/g, "").trim();
            }
          } catch (_) {
            // Keep raw transcript safely if cleanup times out or fails
          }
        }

        return jsonResponse({
          ok: true,
          text: text,
          modelUsed: usedVoiceModel,
          language: sttLang,
          ...(groqError ? { groqFallbackReason: groqError } : {})
        });
      } catch (err) {
        return jsonResponse({ error: (err && err.message) || "Voice transcription failed" }, 500);
      }
    }

    if (request.method !== "POST" || path !== "/chat") {
      return jsonResponse({ error: "Not found" }, 404);
    }

    try {
      const body = await request.json();
      const rawMessages = Array.isArray(body.messages) ? body.messages : [];
      const context = body.context || {};
      const attachments = Array.isArray(body.attachments)
        ? body.attachments
        : (body.attachment ? [body.attachment] : []);
      const userId = String(context.userId || "");
      const messId = String(context.messId || "");
      const sessionId = String(context.sessionId || "default");

      const memories = await loadMemories(env, userId, sessionId);
      const systemPrompt = buildSystemPrompt(context, memories);

      const trimmedHistory = rawMessages.slice(-8).map(function (m) {
        return {
          role: m.role === "assistant" ? "assistant" : "user",
          content: String(m.content || ""),
        };
      });

      const lastMsg = trimmedHistory.length > 0 ? trimmedHistory[trimmedHistory.length - 1] : null;
      const isPostToolResult = !!(lastMsg && lastMsg.role === "user" && lastMsg.content.indexOf("[TOOL_RESULT") === 0);

      let promptForSave = "";
      if (lastMsg && lastMsg.role === "user" && !isPostToolResult) {
        promptForSave = lastMsg.content;
      }

      if (attachments.length > 0 && lastMsg && lastMsg.role === "user" && !isPostToolResult) {
        const attNames = attachments.map(function (a) { return a.name || "file"; }).join(", ");
        lastMsg.content = lastMsg.content + "\n[Attached files: " + attNames + "]";
      }

      const aiPayload = {
        messages: [{ role: "system", content: systemPrompt }].concat(trimmedHistory),
        max_completion_tokens: 1200,
        temperature: 0.25,
        chat_template_kwargs: { enable_thinking: false },
      };

      if (!isPostToolResult) {
        aiPayload.tools = TOOLS;
      }

      const primaryModel = env.MODEL_ID || "@cf/google/gemma-4-26b-a4b-it";
      const fallbackModel = env.FALLBACK_MODEL_ID || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

      let rawAi;
      let usedModel = primaryModel;
      let engineLabel = "Gemma 4 26B";
      try {
        rawAi = await invokeModel(env, primaryModel, aiPayload);
      } catch (e) {
        usedModel = fallbackModel;
        engineLabel = "Llama 3.3 70B";
        const fallbackPayload = {
          messages: aiPayload.messages,
          max_completion_tokens: 1000,
          temperature: 0.25,
        };
        if (!isPostToolResult) fallbackPayload.tools = TOOLS;
        rawAi = await invokeModel(env, fallbackModel, fallbackPayload);
      }

      const parsed = extractAiResult(rawAi);

      if (parsed.toolCalls && parsed.toolCalls.length > 0) {
        const call = parsed.toolCalls[0];
        const fnName = (call.function && call.function.name) || call.name || "";
        let fnArgs = {};
        const rawArgs = (call.function && call.function.arguments) || call.arguments;
        if (typeof rawArgs === "string") {
          try { fnArgs = JSON.parse(rawArgs); } catch (_) {}
        } else if (rawArgs && typeof rawArgs === "object") {
          fnArgs = rawArgs;
        }

        if (promptForSave) {
          ctx.waitUntil(persistChatTurn(env, userId, messId, sessionId, promptForSave, "", attachments));
        }

        return jsonResponse({
          type: "tool_call",
          tool: fnName,
          args: fnArgs,
          confirmText: buildConfirmText(fnName, fnArgs, context),
          modelUsed: usedModel,
          engineLabel: engineLabel,
        });
      }

      const finalText = String(parsed.text || "আমি ঠিক বুঝতে পারিনি, আবার বলবেন?").trim();

      ctx.waitUntil(
        Promise.all([
          persistChatTurn(env, userId, messId, sessionId, promptForSave, finalText, attachments),
          updateMemories(
            env,
            userId,
            sessionId,
            memories.sessionSummary,
            memories.userProfileMemory,
            trimmedHistory.concat([{ role: "assistant", content: finalText }])
          ),
        ])
      );

      return jsonResponse({ type: "message", text: finalText, modelUsed: usedModel, engineLabel: engineLabel });
    } catch (err) {
      return jsonResponse(
        {
          type: "message",
          text: "দুঃখিত, AI সার্ভারে এখন একটু চাপ আছে। কয়েক সেকেন্ড পর আবার চেষ্টা করুন।",
          error: (err && err.message) || "Worker error",
        },
        200
      );
    }
  },
};