const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const multer = require("multer");
const { WebSocketServer, WebSocket } = require("ws");

const {
  db,
  UPLOADS_DIR,
  TRIP_FIELD_KEYS,
  uid,
  emptyDetails,
  sanitizeDetails,
  applyBalanceCalc,
  countFilled,
  hashPasscode,
  verifyPasscode,
  getSetting,
  setSetting,
  todayDateKey,
  formatTimeLabel,
  listMembers,
  findMember,
  upsertMember,
  mapMember,
  mapMessage,
  getAllTripsWithMessages,
  getTripWithMessages,
  listNotifications,
  addNotification,
  createSession,
  getSession,
  deleteSession,
  deleteAllSessionsExcept,
  pruneExpiredSessions,
  nextTripName,
  getWorkspaceMeta,
  exportBackupObject
} = require("./db");

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const COOKIE_NAME = "teamhub_session";
const PALETTE = ["#0d5c46", "#0284c7", "#7c3aed", "#d97706", "#e11d48", "#4f46e5", "#059669", "#0891b2"];

function memberColor(name) {
  let h = 0;
  const s = String(name || "");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % PALETTE.length;
  return PALETTE[Math.abs(h)];
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { out[key] = decodeURIComponent(val); } catch (e) { out[key] = val; }
  }
  return out;
}

function isSecureRequest(req) {
  if (process.env.FORCE_SECURE_COOKIES === "1") return true;
  if (req.secure) return true;
  const proto = req.headers["x-forwarded-proto"];
  return typeof proto === "string" && proto.split(",")[0].trim() === "https";
}

function setSessionCookie(req, res, token) {
  const maxAge = 30 * 24 * 60 * 60;
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Max-Age=${maxAge}`
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${COOKIE_NAME}=`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Max-Age=0`
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

// Simple in-memory rate limiter for auth endpoints (15 min window, max 12 attempts per IP)
const authAttempts = new Map();
function checkRateLimit(req, res) {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").toString().split(",")[0].trim();
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const entry = authAttempts.get(ip);
  if (!entry || entry.resetAt < now) {
    authAttempts.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= 12) {
    res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });
    return false;
  }
  entry.count += 1;
  return true;
}

function resetRateLimit(req) {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").toString().split(",")[0].trim();
  authAttempts.delete(ip);
}

// Cleanup old rate limit entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of authAttempts) {
    if (v.resetAt < now) authAttempts.delete(k);
  }
  pruneExpiredSessions();
}, 10 * 60 * 1000).unref();

// File upload configuration (images, videos, voice notes)
const ALLOWED_MIME_PREFIXES = ["image/", "video/", "audio/"];
const EXT_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/3gpp": ".3gp",
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/aac": ".aac",
  "audio/x-m4a": ".m4a"
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const baseMime = String(file.mimetype || "").split(";")[0].trim().toLowerCase();
    const mappedExt = EXT_BY_MIME[baseMime];
    const origExt = path.extname(String(file.originalname || "")).toLowerCase().replace(/[^a-z0-9.]/g, "");
    const safeExt = mappedExt || (origExt && origExt.length <= 6 ? origExt : ".bin");
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB max
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || "").toLowerCase();
    if (ALLOWED_MIME_PREFIXES.some(p => mime.startsWith(p))) return cb(null, true);
    cb(new Error("Only image, video, and audio files are allowed."));
  }
});

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Basic security headers
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});

app.use(express.json({ limit: "15mb" }));

// Attach session if cookie present
app.use((req, _res, next) => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[COOKIE_NAME] || "";
  req.sessionToken = token;
  req.session = getSession(token);
  next();
});

function requireAuth(req, res, next) {
  if (!req.session) {
    return res.status(401).json({ error: "Authentication required" });
  }
  next();
}

// WebSocket broadcast registry
const wss = new WebSocketServer({ noServer: true });
function broadcast(event, payload = {}) {
  const msg = JSON.stringify({ event, payload, ts: Date.now() });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(msg); } catch (e) {}
    }
  }
}

function getActiveMemberInfo(session) {
  if (!session) return null;
  const mem = findMember(session.memberName);
  return mem || {
    id: session.memberId || "",
    name: session.memberName,
    phone: session.memberPhone || "",
    notifyText: true,
    notifyNewTrip: true,
    notifyReminder: true,
    lastSeenNotifTs: 0
  };
}

function removeUploadedFileByUrl(mediaUrl) {
  if (!mediaUrl || !mediaUrl.startsWith("/uploads/")) return;
  const name = path.basename(mediaUrl);
  const full = path.join(UPLOADS_DIR, name);
  if (full.startsWith(UPLOADS_DIR + path.sep)) {
    fs.unlink(full, () => {});
  }
}

function seedFirstTripIfEmpty(creatorName) {
  const existing = db.prepare("SELECT COUNT(*) as c FROM trips").get();
  if (existing && existing.c > 0) return null;
  const id = uid("trip");
  const dateKey = todayDateKey();
  const now = Date.now();
  const details = emptyDetails();
  db.prepare(`
    INSERT INTO trips (id, name, date_key, color, details_json, last_edited_by, last_edited_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, "Trip 01", dateKey, PALETTE[0], JSON.stringify(details), creatorName, formatTimeLabel(), now, now);

  db.prepare(`
    INSERT INTO messages (id, trip_id, sender, sender_color, type, text, time_label, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'text', ?, ?, ?, ?)
  `).run(
    uid("m"),
    id,
    creatorName,
    memberColor(creatorName),
    `Created Trip 01. Someone on the team please fill all ${TRIP_FIELD_KEYS.length} mandatory details in the Trip Notepad.`,
    formatTimeLabel(),
    now,
    now
  );
  return getTripWithMessages(id);
}

// Health check for hosting platforms
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Public auth status (never leaks member directory or phone numbers when logged out)
app.get("/api/auth/status", (req, res) => {
  const passcodeHash = getSetting("passcode_hash", "");
  const setupRequired = !passcodeHash;
  const meta = getWorkspaceMeta();
  if (req.session && !setupRequired) {
    return res.json({
      setupRequired: false,
      authenticated: true,
      workspaceName: meta.workspaceName,
      currentMember: getActiveMemberInfo(req.session)
    });
  }
  return res.json({
    setupRequired,
    authenticated: false,
    workspaceName: meta.workspaceName,
    currentMember: null
  });
});

// First-time workspace setup
app.post("/api/auth/setup", (req, res) => {
  if (!checkRateLimit(req, res)) return;
  const existingHash = getSetting("passcode_hash", "");
  if (existingHash) {
    return res.status(409).json({ error: "Workspace is already set up. Please sign in." });
  }
  const workspaceName = String(req.body?.workspaceName || "TeamHub").trim() || "TeamHub";
  const name = String(req.body?.name || "").trim();
  const phone = String(req.body?.phone || "").trim();
  const passcode = String(req.body?.passcode || "").trim();

  if (!name) return res.status(400).json({ error: "Please enter your name." });
  if (passcode.length < 6) return res.status(400).json({ error: "Team passcode must be at least 6 characters." });

  setSetting("workspace_name", workspaceName);
  setSetting("passcode_hash", hashPasscode(passcode));
  setSetting("last_reminder_ts", String(Date.now()));

  const member = upsertMember({ name, phone });
  const trip = seedFirstTripIfEmpty(member.name);
  if (trip) {
    addNotification("new_trip", "New Trip Created: Trip 01", `${member.name} created Trip 01. All ${TRIP_FIELD_KEYS.length} mandatory notepad fields need to be completed.`);
  }

  const { token } = createSession(member);
  setSessionCookie(req, res, token);
  resetRateLimit(req);

  res.status(201).json({
    ok: true,
    workspaceName,
    currentMember: member
  });
});

// Sign in
app.post("/api/auth/login", (req, res) => {
  if (!checkRateLimit(req, res)) return;
  const storedHash = getSetting("passcode_hash", "");
  if (!storedHash) {
    return res.status(400).json({ error: "Workspace setup is required first." });
  }
  const rawId = String(req.body?.identifier || req.body?.name || "").trim();
  const passcode = String(req.body?.passcode || "").trim();

  if (!rawId) return res.status(400).json({ error: "Please enter your name or mobile number." });
  if (!verifyPasscode(passcode, storedHash)) {
    return res.status(401).json({ error: "Incorrect team passcode." });
  }

  let member = findMember(rawId);
  if (!member) {
    const isPhone = /\d{6,}/.test(rawId);
    const derivedName = isPhone ? `Member (${rawId.replace(/\D/g, "").slice(-4)})` : rawId;
    member = upsertMember({ name: derivedName, phone: isPhone ? rawId : "" });
    broadcast("member:updated", { members: listMembers() });
  }

  const { token } = createSession(member);
  setSessionCookie(req, res, token);
  resetRateLimit(req);

  res.json({
    ok: true,
    currentMember: member
  });
});

// Logout
app.post("/api/auth/logout", (req, res) => {
  if (req.sessionToken) deleteSession(req.sessionToken);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

// Switch active member identity on current authenticated session
app.post("/api/auth/switch", requireAuth, (req, res) => {
  const memberId = String(req.body?.memberId || "").trim();
  const name = String(req.body?.name || "").trim();
  let target = null;
  if (memberId) {
    const row = db.prepare("SELECT * FROM members WHERE id = ?").get(memberId);
    target = mapMember(row);
  }
  if (!target && name) target = findMember(name);
  if (!target) return res.status(404).json({ error: "Team member not found" });

  // Update current session row in DB
  if (req.sessionToken) {
    const tokenHash = crypto.createHash("sha256").update(req.sessionToken).digest("hex");
    db.prepare("UPDATE sessions SET member_id = ?, member_name = ?, member_phone = ? WHERE token_hash = ?")
      .run(target.id, target.name, target.phone || "", tokenHash);
  }
  res.json({ ok: true, currentMember: target });
});

// Authenticated media serving (protects team photos, videos, voice notes)
app.get("/uploads/:filename", requireAuth, (req, res) => {
  const safeName = path.basename(String(req.params.filename || ""));
  if (!safeName || safeName === "." || safeName === "..") {
    return res.status(400).send("Invalid filename");
  }
  const filePath = path.join(UPLOADS_DIR, safeName);
  if (!filePath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(filePath)) {
    return res.status(404).send("File not found");
  }
  res.setHeader("Cache-Control", "private, max-age=86400");
  res.sendFile(filePath);
});

// Bootstrap entire synced workspace state
app.get("/api/bootstrap", requireAuth, (req, res) => {
  const meta = getWorkspaceMeta();
  const members = listMembers();
  const currentMember = getActiveMemberInfo(req.session);
  res.json({
    ...meta,
    currentMember,
    teamMembers: members,
    trips: getAllTripsWithMessages(),
    notifications: listNotifications(80)
  });
});

// Create a trip
app.post("/api/trips", requireAuth, (req, res) => {
  const dateKey = String(req.body?.dateKey || todayDateKey()).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return res.status(400).json({ error: "Invalid date format" });
  }
  const name = String(req.body?.name || "").trim() || nextTripName(dateKey);
  const sameDayCount = db.prepare("SELECT COUNT(*) as c FROM trips WHERE date_key = ?").get(dateKey).c;
  const color = PALETTE[sameDayCount % PALETTE.length];
  const id = uid("trip");
  const now = Date.now();
  const timeLabel = formatTimeLabel();
  const actor = req.session.memberName;

  db.prepare(`
    INSERT INTO trips (id, name, date_key, color, details_json, last_edited_by, last_edited_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, dateKey, color, JSON.stringify(emptyDetails()), actor, timeLabel, now, now);

  db.prepare(`
    INSERT INTO messages (id, trip_id, sender, sender_color, type, text, time_label, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'text', ?, ?, ?, ?)
  `).run(uid("m"), id, actor, memberColor(actor), `${actor} created ${name} for ${dateKey}.`, timeLabel, now, now);

  const trip = getTripWithMessages(id);
  const notif = addNotification(
    "new_trip",
    `🚚 New Trip Created: ${name}`,
    `${actor} created ${name} (${dateKey}). Please fill all ${TRIP_FIELD_KEYS.length} mandatory notepad fields.`
  );

  broadcast("trip:created", { trip });
  broadcast("notification:created", { notification: notif });
  res.status(201).json({ trip, notification: notif });
});

// Update trip metadata (name / dateKey)
app.patch("/api/trips/:id/meta", requireAuth, (req, res) => {
  const tripId = req.params.id;
  const row = db.prepare("SELECT * FROM trips WHERE id = ?").get(tripId);
  if (!row) return res.status(404).json({ error: "Trip not found" });

  const name = req.body?.name !== undefined ? String(req.body.name).trim() : row.name;
  const dateKey = req.body?.dateKey !== undefined ? String(req.body.dateKey).trim() : row.date_key;
  if (!name) return res.status(400).json({ error: "Trip name cannot be empty" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return res.status(400).json({ error: "Invalid date format" });

  const now = Date.now();
  db.prepare("UPDATE trips SET name = ?, date_key = ?, updated_at = ? WHERE id = ?")
    .run(name, dateKey, now, tripId);

  const trip = getTripWithMessages(tripId);
  broadcast("trip:updated", { trip });
  res.json({ trip });
});

// Merge partial notepad field updates atomically so concurrent edits don't overwrite each other
app.patch("/api/trips/:id/details", requireAuth, (req, res) => {
  const tripId = req.params.id;
  const row = db.prepare("SELECT * FROM trips WHERE id = ?").get(tripId);
  if (!row) return res.status(404).json({ error: "Trip not found" });

  let current = emptyDetails();
  try { current = sanitizeDetails(JSON.parse(row.details_json || "{}")); } catch (e) {}

  const patch = req.body?.fields || {};
  const clearAll = Boolean(req.body?.clear);
  let calcTouched = false;

  if (clearAll) {
    current = emptyDetails();
  } else if (patch && typeof patch === "object") {
    for (const key of TRIP_FIELD_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        current[key] = patch[key] === null || patch[key] === undefined ? "" : String(patch[key]);
        if (key === "totalHire" || key === "advance" || key === "mamul") calcTouched = true;
      }
    }
    if (calcTouched && !Object.prototype.hasOwnProperty.call(patch, "balance")) {
      const thRaw = String(current.totalHire || "").replace(/[,₹\s]/g, "");
      if (!thRaw) {
        current.balance = "";
      } else {
        applyBalanceCalc(current);
      }
    }
  }

  const now = Date.now();
  const timeLabel = formatTimeLabel();
  const actor = req.session.memberName;

  db.prepare(`
    UPDATE trips
    SET details_json = ?, last_edited_by = ?, last_edited_at = ?, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(current), actor, timeLabel, now, tripId);

  const payload = {
    tripId,
    details: current,
    lastEditedBy: actor,
    lastEditedAt: timeLabel,
    updatedAt: now
  };
  broadcast("trip:details", payload);
  res.json(payload);
});

// Delete trip
app.delete("/api/trips/:id", requireAuth, (req, res) => {
  const tripId = req.params.id;
  const mediaRows = db.prepare("SELECT media_url FROM messages WHERE trip_id = ? AND media_url != ''").all(tripId);
  const result = db.prepare("DELETE FROM trips WHERE id = ?").run(tripId);
  if (result.changes === 0) return res.status(404).json({ error: "Trip not found" });

  for (const r of mediaRows) removeUploadedFileByUrl(r.media_url);
  broadcast("trip:deleted", { tripId });
  res.json({ ok: true, tripId });
});

// Send text message
app.post("/api/trips/:id/messages", requireAuth, (req, res) => {
  const tripId = req.params.id;
  const tripRow = db.prepare("SELECT id, name FROM trips WHERE id = ?").get(tripId);
  if (!tripRow) return res.status(404).json({ error: "Trip not found" });

  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message text cannot be empty" });

  const id = uid("m");
  const now = Date.now();
  const timeLabel = formatTimeLabel();
  const sender = req.session.memberName;
  const senderColor = memberColor(sender);

  db.prepare(`
    INSERT INTO messages (id, trip_id, sender, sender_color, type, text, time_label, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'text', ?, ?, ?, ?)
  `).run(id, tripId, sender, senderColor, text, timeLabel, now, now);

  const message = mapMessage(db.prepare("SELECT * FROM messages WHERE id = ?").get(id));
  const notif = addNotification("text", `💬 New message in ${tripRow.name}`, `${sender}: ${text}`);

  broadcast("message:created", { tripId, message });
  broadcast("notification:created", { notification: notif });
  res.status(201).json({ message, notification: notif });
});

// Upload image / video / real voice note
app.post("/api/trips/:id/media", requireAuth, (req, res) => {
  const tripId = req.params.id;
  const tripRow = db.prepare("SELECT id, name FROM trips WHERE id = ?").get(tripId);
  if (!tripRow) return res.status(404).json({ error: "Trip not found" });

  upload.single("file")(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || "File upload failed" });
    }
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }
    const mime = String(req.file.mimetype || "").toLowerCase();
    let type = "image";
    if (mime.startsWith("video/")) type = "video";
    else if (mime.startsWith("audio/") || req.body?.kind === "voice") type = "voice";

    const duration = Math.max(0, Math.min(3600, Number(req.body?.duration || 0) || 0));
    let bars = [];
    if (req.body?.bars) {
      try {
        const parsed = JSON.parse(req.body.bars);
        if (Array.isArray(parsed)) bars = parsed.slice(0, 40).map(n => Math.max(10, Math.min(100, Number(n) || 40)));
      } catch (e) {}
    }

    const mediaUrl = `/uploads/${req.file.filename}`;
    const caption = type === "voice" ? "" : String(req.body?.caption || req.file.originalname || "").slice(0, 180);
    const id = uid("m");
    const now = Date.now();
    const timeLabel = formatTimeLabel();
    const sender = req.session.memberName;
    const senderColor = memberColor(sender);

    db.prepare(`
      INSERT INTO messages (id, trip_id, sender, sender_color, type, text, caption, media_url, media_mime, duration, bars_json, time_label, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tripId, sender, senderColor, type, caption, mediaUrl, mime, duration, JSON.stringify(bars), timeLabel, now, now);

    const message = mapMessage(db.prepare("SELECT * FROM messages WHERE id = ?").get(id));
    const kindLabel = type === "voice" ? "voice note" : type;
    const notif = addNotification("text", `💬 New ${kindLabel} in ${tripRow.name}`, `${sender} shared a ${kindLabel}.`);

    broadcast("message:created", { tripId, message });
    broadcast("notification:created", { notification: notif });
    res.status(201).json({ message, notification: notif });
  });
});

// Edit message
app.patch("/api/messages/:id", requireAuth, (req, res) => {
  const msgId = req.params.id;
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId);
  if (!row) return res.status(404).json({ error: "Message not found" });

  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message text cannot be empty" });

  const now = Date.now();
  const editor = req.session.memberName;
  db.prepare("UPDATE messages SET text = ?, edited_by = ?, updated_at = ? WHERE id = ?")
    .run(text, editor, now, msgId);

  const message = mapMessage(db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId));
  broadcast("message:updated", { tripId: message.tripId, message });
  res.json({ message });
});

// Soft-delete message
app.delete("/api/messages/:id", requireAuth, (req, res) => {
  const msgId = req.params.id;
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId);
  if (!row) return res.status(404).json({ error: "Message not found" });

  if (row.media_url) removeUploadedFileByUrl(row.media_url);
  const now = Date.now();
  db.prepare("UPDATE messages SET deleted = 1, text = '', caption = '', media_url = '', updated_at = ? WHERE id = ?")
    .run(now, msgId);

  const message = mapMessage(db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId));
  broadcast("message:deleted", { tripId: message.tripId, message });
  res.json({ message });
});

// Team members CRUD
app.post("/api/members", requireAuth, (req, res) => {
  const name = String(req.body?.name || "").trim();
  const phone = String(req.body?.phone || "").trim();
  if (!name || !phone) return res.status(400).json({ error: "Enter both name and mobile number" });

  const member = upsertMember({ name, phone });
  const members = listMembers();
  broadcast("member:updated", { members });
  res.status(201).json({ member, teamMembers: members });
});

app.patch("/api/members/:id", requireAuth, (req, res) => {
  const id = req.params.id;
  const row = db.prepare("SELECT * FROM members WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Member not found" });

  const notifyText = req.body?.notifyText !== undefined ? (req.body.notifyText ? 1 : 0) : row.notify_text;
  const notifyNewTrip = req.body?.notifyNewTrip !== undefined ? (req.body.notifyNewTrip ? 1 : 0) : row.notify_new_trip;
  const notifyReminder = req.body?.notifyReminder !== undefined ? (req.body.notifyReminder ? 1 : 0) : row.notify_reminder;
  const phone = req.body?.phone !== undefined ? String(req.body.phone).trim() : row.phone;

  db.prepare(`
    UPDATE members SET phone = ?, notify_text = ?, notify_new_trip = ?, notify_reminder = ?
    WHERE id = ?
  `).run(phone, notifyText, notifyNewTrip, notifyReminder, id);

  const members = listMembers();
  broadcast("member:updated", { members });
  res.json({ teamMembers: members });
});

app.delete("/api/members/:id", requireAuth, (req, res) => {
  const total = db.prepare("SELECT COUNT(*) as c FROM members").get().c;
  if (total <= 1) return res.status(400).json({ error: "At least one team member is required" });
  db.prepare("DELETE FROM members WHERE id = ?").run(req.params.id);
  const members = listMembers();
  broadcast("member:updated", { members });
  res.json({ teamMembers: members });
});

// Mark alerts seen for current member
app.post("/api/notifications/seen", requireAuth, (req, res) => {
  const ts = Date.now();
  const mem = findMember(req.session.memberName);
  if (mem) {
    db.prepare("UPDATE members SET last_seen_notif_ts = ? WHERE id = ?").run(ts, mem.id);
  }
  res.json({ lastSeenNotifTs: ts });
});

// Workspace settings
app.patch("/api/settings/workspace", requireAuth, (req, res) => {
  if (req.body?.workspaceName !== undefined) {
    const clean = String(req.body.workspaceName).trim();
    if (clean) setSetting("workspace_name", clean);
  }
  if (req.body?.reminderEnabled !== undefined) {
    setSetting("reminder_enabled", req.body.reminderEnabled ? "1" : "0");
  }
  if (req.body?.reminderIntervalHours !== undefined) {
    const hrs = Math.max(1, Math.min(24, Number(req.body.reminderIntervalHours) || 4));
    setSetting("reminder_interval_hours", String(hrs));
  }
  const meta = getWorkspaceMeta();
  broadcast("workspace:settings", meta);
  res.json(meta);
});

// Change team passcode (verifies current passcode and invalidates other devices)
app.post("/api/settings/passcode", requireAuth, (req, res) => {
  const current = String(req.body?.currentPasscode || "").trim();
  const next = String(req.body?.newPasscode || "").trim();
  const storedHash = getSetting("passcode_hash", "");

  if (!verifyPasscode(current, storedHash)) {
    return res.status(401).json({ error: "Current passcode is incorrect." });
  }
  if (next.length < 6) {
    return res.status(400).json({ error: "New passcode must be at least 6 characters." });
  }

  setSetting("passcode_hash", hashPasscode(next));
  deleteAllSessionsExcept(req.sessionToken);
  res.json({ ok: true });
});

// Manual reminder trigger
function runIncompleteReminder(isManual = false) {
  const trips = getAllTripsWithMessages();
  const incomplete = trips.filter(t => {
    const filled = countFilled(t.details);
    return filled < TRIP_FIELD_KEYS.length;
  });
  setSetting("last_reminder_ts", String(Date.now()));
  if (!incomplete.length) return { notif: null, count: 0 };

  const summary = incomplete
    .slice(0, 12)
    .map(t => `${t.name} (${TRIP_FIELD_KEYS.length - countFilled(t.details)} missing)`)
    .join(", ");
  const extra = incomplete.length > 12 ? ` +${incomplete.length - 12} more` : "";
  const hrs = Number(getSetting("reminder_interval_hours", "4")) || 4;
  const notif = addNotification(
    "reminder",
    isManual ? "⏰ Notepad Reminder" : `⏰ ${hrs}-Hour Notepad Reminder`,
    `Incomplete mandatory fields: ${summary}${extra}. Please fill them now.`
  );
  broadcast("notification:created", { notification: notif });
  return { notif, count: incomplete.length };
}

app.post("/api/reminders/trigger", requireAuth, (_req, res) => {
  const result = runIncompleteReminder(true);
  res.json(result);
});

// Export backup
app.get("/api/backup", requireAuth, (_req, res) => {
  const backup = exportBackupObject();
  res.setHeader("Content-Disposition", `attachment; filename="teamhub-backup-${todayDateKey()}.json"`);
  res.json(backup);
});

// Restore backup (supports both v1 server backups and original single-file backups)
app.post("/api/restore", requireAuth, (req, res) => {
  const data = req.body;
  if (!data || !Array.isArray(data.trips)) {
    return res.status(400).json({ error: "Invalid backup JSON file" });
  }

  db.exec("BEGIN IMMEDIATE TRANSACTION;");
  try {
    db.exec("DELETE FROM messages; DELETE FROM trips; DELETE FROM notifications;");
    if (Array.isArray(data.teamMembers) && data.teamMembers.length) {
      db.exec("DELETE FROM members;");
      for (const m of data.teamMembers) {
        const name = typeof m === "string" ? m : String(m.name || "").trim();
        if (!name) continue;
        upsertMember({
          name,
          phone: typeof m === "object" ? String(m.phone || "") : "",
          notifyText: typeof m === "object" ? m.notifyText !== false : true,
          notifyNewTrip: typeof m === "object" ? m.notifyNewTrip !== false : true,
          notifyReminder: typeof m === "object" ? m.notifyReminder !== false : true
        });
      }
    }

    const baseTime = Date.now() - data.trips.length * 1000;
    data.trips.forEach((t, idx) => {
      const id = String(t.id || uid("trip"));
      const name = String(t.name || `Trip ${idx + 1}`);
      const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(t.dateKey || "")) ? t.dateKey : todayDateKey();
      const color = String(t.color || PALETTE[idx % PALETTE.length]);
      const details = sanitizeDetails(t.details || {});
      const createdAt = Number(t.createdAt || baseTime + idx * 1000);
      db.prepare(`
        INSERT OR REPLACE INTO trips (id, name, date_key, color, details_json, last_edited_by, last_edited_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, name, dateKey, color, JSON.stringify(details), String(t.lastEditedBy || ""), String(t.lastEditedAt || ""), createdAt, createdAt);

      if (Array.isArray(t.messages)) {
        t.messages.forEach((m, mi) => {
          const mid = String(m.id || uid("m"));
          const mcAt = Number(m.createdAt || createdAt + mi);
          const mediaUrl = (m.src && String(m.src).startsWith("/uploads/")) ? m.src : "";
          db.prepare(`
            INSERT OR REPLACE INTO messages (id, trip_id, sender, sender_color, type, text, caption, media_url, media_mime, duration, bars_json, edited_by, deleted, time_label, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            mid,
            id,
            String(m.sender || "Team"),
            String(m.senderColor || memberColor(m.sender)),
            String(m.type || "text"),
            String(m.text || ""),
            String(m.caption || ""),
            mediaUrl,
            String(m.mediaMime || ""),
            Number(m.duration || 0),
            JSON.stringify(Array.isArray(m.bars) ? m.bars : []),
            String(m.editedBy || ""),
            m.deleted ? 1 : 0,
            String(m.time || ""),
            mcAt,
            mcAt
          );
        });
      }
    });

    if (Array.isArray(data.notifications)) {
      data.notifications.slice(0, 80).forEach((n, ni) => {
        db.prepare(`
          INSERT OR REPLACE INTO notifications (id, type, title, body, recipients, time_label, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          String(n.id || uid("n")),
          String(n.type || "text"),
          String(n.title || ""),
          String(n.body || ""),
          String(n.recipients || ""),
          String(n.time || ""),
          Number(n.createdAt || Date.now() - ni * 1000)
        );
      });
    }

    if (data.workspaceName) setSetting("workspace_name", String(data.workspaceName));
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    return res.status(500).json({ error: "Restore failed: " + err.message });
  }

  broadcast("workspace:restored");
  res.json({ ok: true });
});

// Reset trips & start fresh with Trip 01 (keeps team members and passcode!)
app.post("/api/reset", requireAuth, (req, res) => {
  const mediaRows = db.prepare("SELECT media_url FROM messages WHERE media_url != ''").all();
  db.exec("DELETE FROM messages; DELETE FROM trips; DELETE FROM notifications;");
  for (const r of mediaRows) removeUploadedFileByUrl(r.media_url);
  seedFirstTripIfEmpty(req.session.memberName);
  setSetting("last_reminder_ts", String(Date.now()));
  broadcast("workspace:restored");
  res.json({ ok: true });
});

// Static public assets
app.use(express.static(path.join(__dirname, "public"), {
  maxAge: 0,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html") || filePath.endsWith("sw.js") || filePath.endsWith("manifest.json")) {
      res.setHeader("Cache-Control", "no-cache");
    }
  }
}));

// Fallback to index.html for SPA routes (Express 5 compatible)
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api/") || req.path.startsWith("/uploads/")) {
    return next();
  }
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const server = http.createServer(app);

// WebSocket upgrade authentication
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  const cookies = parseCookies(req.headers.cookie);
  const session = getSession(cookies[COOKIE_NAME] || "");
  if (!session) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.memberName = session.memberName;
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ event: "connected", ts: Date.now() }));
});

// Heartbeat to drop dead mobile connections cleanly
const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeatInterval.unref();

// Server-side incomplete-trip reminder checker
const reminderInterval = setInterval(() => {
  const meta = getWorkspaceMeta();
  if (!meta.reminderEnabled) return;
  const intervalMs = meta.reminderIntervalHours * 60 * 60 * 1000;
  if (Date.now() - meta.lastReminderTs >= intervalMs) {
    runIncompleteReminder(false);
  }
}, 60000);
reminderInterval.unref();

server.listen(PORT, HOST, () => {
  console.log(`TeamHub server listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  clearInterval(heartbeatInterval);
  clearInterval(reminderInterval);
  wss.close(() => {
    server.close(() => {
      try { db.close(); } catch (e) {}
      process.exit(0);
    });
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
