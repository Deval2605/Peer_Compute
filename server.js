import express from "express";
import fetch from "node-fetch";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import crypto from "crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static("."));

// ══════════════════════════════════════════════════════════
//  CONFIG
// ══════════════════════════════════════════════════════════
const CONFIG = {
  adminPassword: "admin_deval_99",
  ollamaUrl: "http://127.0.0.1:11434",
  defaultModel: "gemma3:1b",
  maxTokens: 300,
  maxInputLength: 2000,
  maxQueueSize: 20,
  rateLimitPerMinute: 15,
  tokenTTLMs: 24 * 60 * 60 * 1000,
  port: 3000,
  dbFile: "./localai_data.json",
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
const hashPw  = (pw) => crypto.createHash("sha256").update(pw).digest("hex");
const genToken = () => crypto.randomBytes(32).toString("hex");
const genId    = () => crypto.randomBytes(8).toString("hex");
const now      = () => Date.now();

// Seed admin user
if (!Object.values(DB.users).find(u => u.username === "admin")) {
  const id = DB._nextUserId++;
  DB.users[id] = { id, username: "admin", password: hashPw(CONFIG.adminPassword), isAdmin: true, createdAt: now() };
  saveDb(DB);
  console.log("Admin user created  (username: admin)");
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

app.get("/api/models", requireAuth, async (req, res) => {
  try {
    const r = await fetch(`${CONFIG.ollamaUrl}/api/tags`);
    const data = await r.json();
    const models = data.models?.map(m => m.name) || [CONFIG.defaultModel];
    res.json({ models });
  } catch {
    res.json({ models: [CONFIG.defaultModel] });
  }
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
  const allUsers    = Object.values(DB.users);
  const allConvos   = Object.values(DB.conversations);
  const allMessages = Object.values(DB.messages).flat();

  const totalMessages = allMessages.length;
  const totalTokens   = allMessages.reduce((s, m) => s + (m.tokens || 0), 0);

  const cutoff24h = now() - 86400000;
  const activeUserIds = new Set(
    allConvos
      .filter(c => (DB.messages[c.id] || []).some(m => m.createdAt > cutoff24h))
      .map(c => c.userId)
  );

  const msgsPerHour = [];
  for (let i = 11; i >= 0; i--) {
    const from  = now() - (i + 1) * 3600000;
    const to    = now() - i * 3600000;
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
async function processQueue() {
  if (processing || queue.length === 0) return;
  processing = true;

  const job = queue.shift();

  try {
    if (!DB.messages[job.conversationId]) DB.messages[job.conversationId] = [];
    DB.messages[job.conversationId].push({ role: "user", content: job.message, tokens: 0, createdAt: now() });

    const history = DB.messages[job.conversationId].slice(-10);
    const systemPrompt = DB.settings.systemPrompt || "";
    let prompt = systemPrompt ? `System: ${systemPrompt}\n\n` : "";
    for (const msg of history) {
      prompt += msg.role === "user" ? `User: ${msg.content}\n` : `Assistant: ${msg.content}\n`;
    }
    prompt += "Assistant:";

    const response = await fetch(`${CONFIG.ollamaUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: job.model,
        prompt,
        stream: false,
        options: { num_predict: CONFIG.maxTokens, temperature: 0.7, stop: ["User:", "\nUser:"] },
      }),
    });

    if (!response.ok) throw new Error(`Ollama status ${response.status}`);

    const text = await response.text();
    const lines = text.trim().split("\n").filter(Boolean);
    const data = JSON.parse(lines[lines.length - 1]);
    if (!data.response) throw new Error("Empty response");

    const reply = data.response.trim();
    const tokensUsed = data.eval_count || 0;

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
  console.log(`   Admin login  : username=admin  password=${CONFIG.adminPassword}`);
  console.log(`   Admin panel  : http://localhost:${CONFIG.port}/admin.html\n`);
});