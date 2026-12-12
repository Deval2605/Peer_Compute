import express from "express";
import fetch from "node-fetch";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import crypto from "crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());

// Only serve the intended frontend HTML pages (avoid exposing server.js, localai_data.json, etc.)
const PUBLIC_PAGES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/login.html": "login.html",
  "/admin.html": "admin.html",
  "/about.html": "about.html",
};
for (const [route, file] of Object.entries(PUBLIC_PAGES)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, file)));
}

// Load .env if present (without overriding existing OS env vars)
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}
loadEnvFile(path.join(__dirname, ".env"));

// ══════════════════════════════════════════════════════════
//  CONFIG
// ══════════════════════════════════════════════════════════
const CONFIG = {
  adminPassword: process.env.ADMIN_PASSWORD || "",
  ollamaUrl: "http://127.0.0.1:11434",
  groqUrl: "https://api.groq.com/openai/v1",
  geminiUrl: "https://generativelanguage.googleapis.com/v1beta",
  defaultModel: "gemma3:1b",
  maxTokens: 300,
  cloudMaxTokens: 2048,
  maxInputLength: 2000,
  maxQueueSize: 20,
  rateLimitPerMinute: 15,
  tokenTTLMs: 24 * 60 * 60 * 1000,
  port: 3000,
  dbFile: "./localai_data.json",
  groqFallbackModels: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  geminiFallbackModels: ["gemini-3.5-flash", "gemini-3.6"],
};

// ══════════════════════════════════════════════════════════
//  JSON "DATABASE"
// ══════════════════════════════════════════════════════════

function loadDb() {
  if (!fs.existsSync(CONFIG.dbFile)) return null;
  try { return JSON.parse(fs.readFileSync(CONFIG.dbFile, "utf8")); } catch { return null; }
}

function saveDb(data) {
  fs.writeFileSync(CONFIG.dbFile, JSON.stringify(data, null, 2), "utf8");
}

let DB = loadDb() || {
  users: {},
  sessions: {},
  conversations: {},
  messages: {},
  settings: { systemPrompt: "You are a helpful, concise AI assistant running locally." },
  _nextUserId: 1,
};

if (!DB.settings) DB.settings = { systemPrompt: "You are a helpful, concise AI assistant running locally." };
if (!DB._nextUserId) DB._nextUserId = Object.keys(DB.users).length + 1;
saveDb(DB);

// ── Helpers ────────────────────────────────────────────────
const hashPw = (pw) => crypto.createHash("sha256").update(pw).digest("hex");
const genToken = () => crypto.randomBytes(32).toString("hex");
const genId = () => crypto.randomBytes(8).toString("hex");
const now = () => Date.now();

// Seed admin user on first run (uses ADMIN_PASSWORD env var or generates a random password)
if (!Object.values(DB.users).find(u => u.username === "admin")) {
  const id = DB._nextUserId++;
  const initialAdminPassword = CONFIG.adminPassword || crypto.randomBytes(9).toString("base64url");
  DB.users[id] = { id, username: "admin", password: hashPw(initialAdminPassword), isAdmin: true, createdAt: now() };
  saveDb(DB);
  console.log(`Admin user created (username: admin, password: ${initialAdminPassword})`);
  if (!CONFIG.adminPassword) {
    console.log("   Save this generated password or change it in admin.html.");
  }
}

// ══════════════════════════════════════════════════════════
//  RATE LIMITER
// ══════════════════════════════════════════════════════════
const rateLimitMap = new Map();

function getRealIp(req) {
  return req.headers["cf-connecting-ip"] || req.ip;
}

function isRateLimited(req) {
  const ip = getRealIp(req);
  const n = now();
  if (!rateLimitMap.has(ip)) rateLimitMap.set(ip, []);
  const timestamps = rateLimitMap.get(ip).filter(t => n - t < 60000);
  if (timestamps.length >= CONFIG.rateLimitPerMinute) return true;
  timestamps.push(n);
  rateLimitMap.set(ip, timestamps);
  return false;
}

setInterval(() => {
  const n = now();
  for (const [ip, times] of rateLimitMap.entries()) {
    const recent = times.filter(t => n - t < 60000);
    if (!recent.length) rateLimitMap.delete(ip);
    else rateLimitMap.set(ip, recent);
  }
}, 5 * 60 * 1000);

setInterval(() => {
  const n = now();
  let dirty = false;
  for (const token of Object.keys(DB.sessions)) {
    if (DB.sessions[token].expiresAt < n) { delete DB.sessions[token]; dirty = true; }
  }
  if (dirty) saveDb(DB);
}, 60 * 60 * 1000);

// ══════════════════════════════════════════════════════════
//  AUTH MIDDLEWARE
// ══════════════════════════════════════════════════════════
function requireAuth(req, res, next) {
  const token = req.headers["x-session-token"];
  if (!token) return res.status(401).json({ error: "Not authenticated." });

  const session = DB.sessions[token];
  if (!session) return res.status(401).json({ error: "Invalid or expired session." });
  if (session.expiresAt < now()) {
    delete DB.sessions[token];
    saveDb(DB);
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }

  const user = DB.users[session.userId];
  if (!user) return res.status(401).json({ error: "User not found." });
  req.user = { id: user.id, username: user.username, isAdmin: !!user.isAdmin };
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.user.isAdmin) return res.status(403).json({ error: "Admin access required." });
    next();
  });
}

// ══════════════════════════════════════════════════════════
//  QUEUE
// ══════════════════════════════════════════════════════════
let queue = [];
let processing = false;

// ══════════════════════════════════════════════════════════
//  ROUTES — AUTH
// ══════════════════════════════════════════════════════════

app.post("/api/login", (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: "Username and password required." });

  const user = Object.values(DB.users).find(u => u.username === username);
  if (!user || user.password !== hashPw(password))
    return res.status(401).json({ error: "Invalid username or password." });

  const token = genToken();
  DB.sessions[token] = { token, userId: user.id, expiresAt: now() + CONFIG.tokenTTLMs };
  saveDb(DB);
  res.json({ token, username: user.username, isAdmin: !!user.isAdmin });
});

app.post("/api/logout", requireAuth, (req, res) => {
  delete DB.sessions[req.headers["x-session-token"]];
  saveDb(DB);
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════
//  ROUTES — MODELS
// ══════════════════════════════════════════════════════════

const modelListCache = {
  groq: { at: 0, models: null },
  gemini: { at: 0, models: null },
};
const MODEL_CACHE_TTL_MS = 60 * 1000;

async function fetchGroqModels() {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return CONFIG.groqFallbackModels;
  if (modelListCache.groq.models && now() - modelListCache.groq.at < MODEL_CACHE_TTL_MS) {
    return modelListCache.groq.models;
  }
  try {
    const r = await fetch(`${CONFIG.groqUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return CONFIG.groqFallbackModels;
    const data = await r.json();
    const models = (data.data || [])
      .filter(m => m.active !== false && !/(whisper|orpheus|tts|guard)/i.test(m.id))
      .map(m => m.id)
      .sort();
    if (!models.length) return CONFIG.groqFallbackModels;
    modelListCache.groq = { at: now(), models };
    return models;
  } catch {
    return CONFIG.groqFallbackModels;
  }
}

async function fetchGeminiModels() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return CONFIG.geminiFallbackModels;
  if (modelListCache.gemini.models && now() - modelListCache.gemini.at < MODEL_CACHE_TTL_MS) {
    return modelListCache.gemini.models;
  }
  try {
    const r = await fetch(`${CONFIG.geminiUrl}/models?pageSize=100`, {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return CONFIG.geminiFallbackModels;
    const data = await r.json();
    const models = (data.models || [])
      .filter(m =>
        m.supportedGenerationMethods?.includes("generateContent") &&
        /^models\/gemini-/i.test(m.name) &&
        !/(embedding|imagen|veo|tts|robotics|computer-use|deep-research|-image|audio|aqa)/i.test(m.name)
      )
      .map(m => m.name.replace(/^models\//, ""));
    if (!models.length) return CONFIG.geminiFallbackModels;
    // Put recommended fast/flagship models first
    models.sort((a, b) => {
      const rank = id => (id === "gemini-3.5-flash" ? 0 : id === "gemini-3.6" ? 1 : id.includes("flash") ? 2 : 3);
      return rank(a) - rank(b) || b.localeCompare(a);
    });
    modelListCache.gemini = { at: now(), models };
    return models;
  } catch {
    return CONFIG.geminiFallbackModels;
  }
}

async function fetchOllamaModels() {
  try {
    const r = await fetch(`${CONFIG.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error("Ollama tags error");
    const data = await r.json();
    const raw = data.models || [];
    const local = [];
    const cloud = [];
    for (const m of raw) {
      if (m.remote_host || /[:\-]cloud$/i.test(m.name)) cloud.push(m.name);
      else local.push(m.name);
    }
    // Keep defaultModel first among local models so it works out of the box
    local.sort((a, b) => (a === CONFIG.defaultModel ? -1 : b === CONFIG.defaultModel ? 1 : 0));
    if (!local.length && !cloud.length) local.push(CONFIG.defaultModel);
    return { local, cloud };
  } catch {
    return { local: [CONFIG.defaultModel], cloud: [] };
  }
}

app.get("/api/models", requireAuth, async (req, res) => {
  const [groqModels, geminiModels, ollama] = await Promise.all([
    fetchGroqModels(),
    fetchGeminiModels(),
    fetchOllamaModels(),
  ]);

  const hasGroq = !!process.env.GROQ_API_KEY;
  const hasGemini = !!process.env.GEMINI_API_KEY;

  const groqGroup = {
    label: hasGroq ? "Groq Cloud" : "Groq Cloud (set GROQ_API_KEY in .env)",
    models: groqModels.map(id => ({ id: `groq:${id}`, label: id })),
  };
  const geminiGroup = {
    label: hasGemini ? "Google Gemini" : "Google Gemini (set GEMINI_API_KEY in .env)",
    models: geminiModels.map(id => ({ id: `gemini:${id}`, label: id })),
  };
  const ollamaLocalGroup = ollama.local.length
    ? { label: "Ollama (Local)", models: ollama.local.map(id => ({ id, label: id })) }
    : null;
  const ollamaCloudGroup = ollama.cloud.length
    ? { label: "Ollama (Cloud)", models: ollama.cloud.map(id => ({ id, label: id })) }
    : null;

  // Put configured cloud APIs first, then working local models, then Ollama Cloud, then unconfigured APIs
  const groups = [
    ...(hasGroq ? [groqGroup] : []),
    ...(hasGemini ? [geminiGroup] : []),
    ...(ollamaLocalGroup ? [ollamaLocalGroup] : []),
    ...(ollamaCloudGroup ? [ollamaCloudGroup] : []),
    ...(!hasGroq ? [groqGroup] : []),
    ...(!hasGemini ? [geminiGroup] : []),
  ];

  const models = groups.flatMap(g => g.models.map(m => m.id));
  res.json({ models, groups });
});

// ══════════════════════════════════════════════════════════
//  ROUTES — CONVERSATIONS
// ══════════════════════════════════════════════════════════

app.get("/api/conversations", requireAuth, (req, res) => {
  const convos = Object.values(DB.conversations)
    .filter(c => c.userId === req.user.id)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ conversations: convos });
});

app.post("/api/conversations", requireAuth, (req, res) => {
  const model = req.body.model || CONFIG.defaultModel;
  const id = genId();
  const convo = { id, userId: req.user.id, title: "New conversation", model, createdAt: now(), updatedAt: now() };
  DB.conversations[id] = convo;
  DB.messages[id] = [];
  saveDb(DB);
  res.json({ conversation: convo });
});

app.get("/api/conversations/:id/messages", requireAuth, (req, res) => {
  const convo = DB.conversations[req.params.id];
  if (!convo || convo.userId !== req.user.id)
    return res.status(404).json({ error: "Conversation not found." });
  res.json({ conversation: convo, messages: DB.messages[req.params.id] || [] });
});

app.delete("/api/conversations/:id", requireAuth, (req, res) => {
  const convo = DB.conversations[req.params.id];
  if (!convo || convo.userId !== req.user.id)
    return res.status(404).json({ error: "Conversation not found." });
  delete DB.conversations[req.params.id];
  delete DB.messages[req.params.id];
  saveDb(DB);
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════
//  ROUTES — CHAT
// ══════════════════════════════════════════════════════════

app.post("/api/chat", requireAuth, (req, res) => {
  if (isRateLimited(req))
    return res.status(429).json({ error: "Too many requests. Please wait a moment." });

  const { message, conversationId, model } = req.body;
  if (!message || typeof message !== "string" || !message.trim())
    return res.status(400).json({ error: "Message is required." });
  if (message.length > CONFIG.maxInputLength)
    return res.status(400).json({ error: `Message too long. Max ${CONFIG.maxInputLength} chars.` });
  if (!conversationId)
    return res.status(400).json({ error: "conversationId is required." });

  const convo = DB.conversations[conversationId];
  if (!convo || convo.userId !== req.user.id)
    return res.status(404).json({ error: "Conversation not found." });
  if (queue.length >= CONFIG.maxQueueSize)
    return res.status(503).json({ error: "Server busy. Please try again shortly." });

  const activeModel = model || convo.model;
  if (activeModel !== convo.model) {
    DB.conversations[conversationId].model = activeModel;
    saveDb(DB);
  }

  queue.push({ message, conversationId, model: activeModel, userId: req.user.id, res });
  processQueue();
});

// ══════════════════════════════════════════════════════════
//  ROUTES — ADMIN
// ══════════════════════════════════════════════════════════

app.get("/api/admin/analytics", requireAdmin, (req, res) => {
  const allUsers = Object.values(DB.users);
  const allConvos = Object.values(DB.conversations);
  const allMessages = Object.values(DB.messages).flat();

  const totalMessages = allMessages.length;
  const totalTokens = allMessages.reduce((s, m) => s + (m.tokens || 0), 0);

  const cutoff24h = now() - 86400000;
  const activeUserIds = new Set(
    allConvos
      .filter(c => (DB.messages[c.id] || []).some(m => m.createdAt > cutoff24h))
      .map(c => c.userId)
  );

  const msgsPerHour = [];
  for (let i = 11; i >= 0; i--) {
    const from = now() - (i + 1) * 3600000;
    const to = now() - i * 3600000;
    const label = new Date(to).getHours() + ":00";
    const count = allMessages.filter(m => m.createdAt >= from && m.createdAt < to).length;
    msgsPerHour.push({ label, count });
  }

  const recentConvos = allConvos
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 10)
    .map(c => ({
      id: c.id, title: c.title, model: c.model,
      username: DB.users[c.userId]?.username || "?",
      msg_count: (DB.messages[c.id] || []).length,
      updated_at: c.updatedAt,
    }));

  res.json({
    totalUsers: allUsers.length,
    totalConvos: allConvos.length,
    totalMessages, totalTokens,
    activeUsers: activeUserIds.size,
    avgTokensPerMsg: totalMessages ? Math.round(totalTokens / totalMessages) : 0,
    msgsPerHour, recentConvos,
    model: CONFIG.defaultModel,
  });
});

app.get("/api/admin/users", requireAdmin, (req, res) => {
  const users = Object.values(DB.users)
    .map(({ id, username, isAdmin, createdAt }) => ({ id, username, is_admin: isAdmin ? 1 : 0, created_at: createdAt }))
    .sort((a, b) => b.created_at - a.created_at);
  res.json({ users });
});

app.post("/api/admin/users", requireAdmin, (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: "Username and password required." });
  if (Object.values(DB.users).find(u => u.username === username))
    return res.status(409).json({ error: "Username already exists." });

  const id = DB._nextUserId++;
  DB.users[id] = { id, username, password: hashPw(password), isAdmin: false, createdAt: now() };
  saveDb(DB);
  res.json({ user: { id, username, is_admin: 0, created_at: DB.users[id].createdAt } });
});

app.delete("/api/admin/users/:id", requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: "Cannot delete your own account." });
  if (!DB.users[id]) return res.status(404).json({ error: "User not found." });
  for (const c of Object.values(DB.conversations).filter(c => c.userId === id)) {
    delete DB.messages[c.id];
    delete DB.conversations[c.id];
  }
  for (const [tok, s] of Object.entries(DB.sessions)) {
    if (s.userId === id) delete DB.sessions[tok];
  }
  delete DB.users[id];
  saveDb(DB);
  res.json({ ok: true });
});

app.put("/api/admin/users/:id/password", requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: "Password required." });
  if (!DB.users[id]) return res.status(404).json({ error: "User not found." });
  DB.users[id].password = hashPw(password);
  saveDb(DB);
  res.json({ ok: true });
});

app.get("/api/admin/conversations", requireAdmin, (req, res) => {
  const convos = Object.values(DB.conversations)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 50)
    .map(c => ({
      id: c.id, title: c.title, model: c.model,
      username: DB.users[c.userId]?.username || "?",
      msg_count: (DB.messages[c.id] || []).length,
      updated_at: c.updatedAt,
    }));
  res.json({ conversations: convos });
});

app.get("/api/admin/conversations/:id", requireAdmin, (req, res) => {
  const convo = DB.conversations[req.params.id];
  if (!convo) return res.status(404).json({ error: "Not found." });
  res.json({
    conversation: { ...convo, username: DB.users[convo.userId]?.username || "?" },
    messages: DB.messages[req.params.id] || [],
  });
});

app.get("/api/admin/settings", requireAdmin, (req, res) => {
  res.json({ systemPrompt: DB.settings.systemPrompt || "" });
});

app.put("/api/admin/settings", requireAdmin, (req, res) => {
  const { systemPrompt } = req.body;
  if (typeof systemPrompt !== "string")
    return res.status(400).json({ error: "systemPrompt must be a string." });
  DB.settings.systemPrompt = systemPrompt;
  saveDb(DB);
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════
//  HEALTH CHECK (public)
// ══════════════════════════════════════════════════════════
app.get("/health", async (req, res) => {
  try {
    const r = await fetch(`${CONFIG.ollamaUrl}/api/tags`);
    const data = await r.json();
    res.json({ status: "ok", queue: queue.length, availableModels: data.models?.map(m => m.name) || [] });
  } catch {
    res.status(503).json({ status: "ollama_unreachable" });
  }
});

// ══════════════════════════════════════════════════════════
//  QUEUE PROCESSOR
// ══════════════════════════════════════════════════════════

class ProviderError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.statusCode = statusCode;
  }
}

function extractErrorMessage(rawText, fallback) {
  try {
    const parsed = JSON.parse(rawText);
    return parsed.error?.message || (typeof parsed.error === "string" ? parsed.error : "") || parsed.message || fallback;
  } catch {
    return rawText?.trim() || fallback;
  }
}

async function callGroq(model, systemPrompt, history) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new ProviderError("Groq API key not configured. Add GROQ_API_KEY to .env and restart the server.", 503);

  const messages = [
    ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
    ...history.map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
  ];

  const response = await fetch(`${CONFIG.groqUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: CONFIG.cloudMaxTokens,
      temperature: 0.7,
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new ProviderError(`Groq error (${response.status}): ${extractErrorMessage(text, response.statusText)}`);
  }

  const data = JSON.parse(text);
  const reply = data.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new ProviderError("Groq returned an empty response.");
  const tokensUsed = data.usage?.completion_tokens || data.usage?.total_tokens || 0;
  return { reply, tokensUsed };
}

async function callGemini(model, systemPrompt, history) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new ProviderError("Gemini API key not configured. Add GEMINI_API_KEY to .env and restart the server.", 503);

  const body = {
    ...(systemPrompt ? { system_instruction: { parts: [{ text: systemPrompt }] } } : {}),
    contents: history.map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
    generationConfig: {
      maxOutputTokens: CONFIG.cloudMaxTokens,
      temperature: 0.7,
    },
  };

  const response = await fetch(`${CONFIG.geminiUrl}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new ProviderError(`Gemini error (${response.status}): ${extractErrorMessage(text, response.statusText)}`);
  }

  const data = JSON.parse(text);
  const parts = data.candidates?.[0]?.content?.parts || [];
  const reply = parts.filter(p => !p.thought && p.text).map(p => p.text).join("").trim();
  if (!reply) {
    const finishReason = data.candidates?.[0]?.finishReason;
    throw new ProviderError(finishReason ? `Gemini returned no text (${finishReason}).` : "Gemini returned an empty response.");
  }
  const tokensUsed = data.usageMetadata?.candidatesTokenCount || data.usageMetadata?.totalTokenCount || 0;
  return { reply, tokensUsed };
}

async function callOllama(model, systemPrompt, history) {
  let prompt = systemPrompt ? `System: ${systemPrompt}\n\n` : "";
  for (const msg of history) {
    prompt += msg.role === "user" ? `User: ${msg.content}\n` : `Assistant: ${msg.content}\n`;
  }
  prompt += "Assistant:";

  const response = await fetch(`${CONFIG.ollamaUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      stream: false,
      options: { num_predict: CONFIG.maxTokens, temperature: 0.7, stop: ["User:", "\nUser:"] },
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new ProviderError(`Ollama (${response.status}): ${extractErrorMessage(text, `status ${response.status}`)}`);
  }

  const lines = text.trim().split("\n").filter(Boolean);
  const data = JSON.parse(lines[lines.length - 1]);
  if (!data.response) throw new ProviderError("Empty response from Ollama.");

  return { reply: data.response.trim(), tokensUsed: data.eval_count || 0 };
}

async function processQueue() {
  if (processing || queue.length === 0) return;
  processing = true;

  const job = queue.shift();

  try {
    if (!DB.messages[job.conversationId]) DB.messages[job.conversationId] = [];
    DB.messages[job.conversationId].push({ role: "user", content: job.message, tokens: 0, createdAt: now() });

    const history = DB.messages[job.conversationId].slice(-10);
    const systemPrompt = DB.settings.systemPrompt || "";

    let result;
    if (job.model.startsWith("groq:")) {
      result = await callGroq(job.model.slice(5), systemPrompt, history);
    } else if (job.model.startsWith("gemini:")) {
      result = await callGemini(job.model.slice(7), systemPrompt, history);
    } else {
      result = await callOllama(job.model, systemPrompt, history);
    }

    const { reply, tokensUsed } = result;
    DB.messages[job.conversationId].push({ role: "assistant", content: reply, tokens: tokensUsed, createdAt: now() });

    const convo = DB.conversations[job.conversationId];
    if (convo.title === "New conversation") {
      convo.title = job.message.slice(0, 50) + (job.message.length > 50 ? "\u2026" : "");
    }
    convo.updatedAt = now();
    saveDb(DB);

    job.res.json({ reply, model: job.model, tokens: tokensUsed });

  } catch (err) {
    console.error("[ERROR]", err.message);
    if (err.message.includes("ECONNREFUSED")) {
      job.res.status(503).json({ error: "AI model offline. Start Ollama first." });
    } else if (err instanceof ProviderError) {
      job.res.status(err.statusCode).json({ error: err.message });
    } else if (err.message.includes("model not found") || err.message.includes("404")) {
      job.res.status(503).json({ error: `Model not found. Run: ollama pull ${job.model}` });
    } else {
      job.res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  }

  processing = false;
  processQueue();
}

// ══════════════════════════════════════════════════════════
//  START
// ══════════════════════════════════════════════════════════
app.listen(CONFIG.port, () => {
  console.log(`\n✅ Server → http://localhost:${CONFIG.port}`);
  console.log(`   Admin login  : username=admin`);
  console.log(`   Admin panel  : http://localhost:${CONFIG.port}/admin.html`);
  console.log(`   Providers    : Ollama=${CONFIG.ollamaUrl} | Groq=${process.env.GROQ_API_KEY ? "configured" : "not set"} | Gemini=${process.env.GEMINI_API_KEY ? "configured" : "not set"}\n`);
});