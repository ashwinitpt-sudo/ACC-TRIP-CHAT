const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const DB_PATH = path.join(DATA_DIR, "teamhub.db");

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec("PRAGMA busy_timeout = 5000;");

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    member_id TEXT,
    member_name TEXT NOT NULL,
    member_phone TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone TEXT NOT NULL DEFAULT '',
    notify_text INTEGER NOT NULL DEFAULT 1,
    notify_new_trip INTEGER NOT NULL DEFAULT 1,
    notify_reminder INTEGER NOT NULL DEFAULT 1,
    last_seen_notif_ts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trips (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    date_key TEXT NOT NULL,
    color TEXT NOT NULL,
    details_json TEXT NOT NULL,
    last_edited_by TEXT NOT NULL DEFAULT '',
    last_edited_at TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_trips_date ON trips(date_key, created_at DESC);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    trip_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    sender_color TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'text',
    text TEXT NOT NULL DEFAULT '',
    caption TEXT NOT NULL DEFAULT '',
    media_url TEXT NOT NULL DEFAULT '',
    media_mime TEXT NOT NULL DEFAULT '',
    duration INTEGER NOT NULL DEFAULT 0,
    bars_json TEXT NOT NULL DEFAULT '[]',
    edited_by TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    time_label TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_messages_trip ON messages(trip_id, created_at ASC);

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    recipients TEXT NOT NULL,
    time_label TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
`);

const TRIP_FIELD_KEYS = [
  "consignor",
  "consignee",
  "from",
  "to",
  "bookingAmount",
  "partyNo",
  "broker",
  "vehicleNo",
  "driverNo",
  "totalHire",
  "advance",
  "mamul",
  "balance",
  "paymentType"
];

function uid(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function emptyDetails() {
  const out = {};
  for (const k of TRIP_FIELD_KEYS) out[k] = "";
  return out;
}

function sanitizeDetails(raw) {
  const out = emptyDetails();
  if (raw && typeof raw === "object") {
    for (const k of TRIP_FIELD_KEYS) {
      if (raw[k] !== undefined && raw[k] !== null) {
        out[k] = String(raw[k]);
      }
    }
  }
  return out;
}

function hashPasscode(passcode) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(passcode), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPasscode(passcode, storedHash) {
  if (!storedHash || typeof storedHash !== "string" || !storedHash.includes(":")) return false;
  const [salt, expectedHex] = storedHash.split(":");
  if (!salt || !expectedHex) return false;
  const actualBuf = crypto.scryptSync(String(passcode), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function getSetting(key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function todayDateKey() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTimeLabel(date = new Date()) {
  return date.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

function parseNum(val) {
  const cleaned = String(val || "").replace(/[,₹\s]/g, "");
  if (!cleaned || isNaN(Number(cleaned))) return null;
  return Number(cleaned);
}

function applyBalanceCalc(details) {
  const th = parseNum(details.totalHire);
  if (th !== null) {
    const adv = parseNum(details.advance) || 0;
    const mam = parseNum(details.mamul) || 0;
    details.balance = String(th - adv - mam);
  }
  return details;
}

function countFilled(details) {
  return TRIP_FIELD_KEYS.filter(k => String(details[k] || "").trim().length > 0).length;
}

function initDefaults() {
  if (getSetting("workspace_name") === null) {
    setSetting("workspace_name", process.env.WORKSPACE_NAME || "TeamHub");
  }
  if (getSetting("reminder_enabled") === null) {
    setSetting("reminder_enabled", "1");
  }
  if (getSetting("reminder_interval_hours") === null) {
    setSetting("reminder_interval_hours", "4");
  }
  if (getSetting("last_reminder_ts") === null) {
    setSetting("last_reminder_ts", String(Date.now()));
  }
  // If TEAM_PASSCODE env var is explicitly set and no passcode exists yet, seed it safely
  if (getSetting("passcode_hash") === null && process.env.TEAM_PASSCODE) {
    const envCode = String(process.env.TEAM_PASSCODE).trim();
    if (envCode.length >= 4) {
      setSetting("passcode_hash", hashPasscode(envCode));
    }
  }
}

initDefaults();

function mapMember(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    notifyText: Boolean(row.notify_text),
    notifyNewTrip: Boolean(row.notify_new_trip),
    notifyReminder: Boolean(row.notify_reminder),
    lastSeenNotifTs: Number(row.last_seen_notif_ts || 0)
  };
}

function mapMessage(row) {
  let bars = [];
  try { bars = JSON.parse(row.bars_json || "[]"); } catch (e) {}
  return {
    id: row.id,
    tripId: row.trip_id,
    sender: row.sender,
    senderColor: row.sender_color,
    type: row.type || "text",
    text: row.text || "",
    caption: row.caption || "",
    src: row.media_url || "",
    mediaMime: row.media_mime || "",
    duration: Number(row.duration || 0),
    bars: Array.isArray(bars) ? bars : [],
    editedBy: row.edited_by || "",
    deleted: Boolean(row.deleted),
    time: row.time_label || "",
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0)
  };
}

function mapTrip(row, messages = []) {
  let details = emptyDetails();
  try { details = sanitizeDetails(JSON.parse(row.details_json || "{}")); } catch (e) {}
  return {
    id: row.id,
    name: row.name,
    dateKey: row.date_key,
    color: row.color,
    details,
    lastEditedBy: row.last_edited_by || "",
    lastEditedAt: row.last_edited_at || "",
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    messages
  };
}

function mapNotification(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    recipients: row.recipients,
    time: row.time_label,
    createdAt: Number(row.created_at || 0)
  };
}

function listMembers() {
  return db.prepare("SELECT * FROM members ORDER BY created_at ASC").all().map(mapMember);
}

function findMember(nameOrPhone) {
  const q = String(nameOrPhone || "").trim();
  if (!q) return null;
  const byName = db.prepare("SELECT * FROM members WHERE name = ? COLLATE NOCASE").get(q);
  if (byName) return mapMember(byName);
  const norm = q.replace(/\s+/g, "");
  if (norm.length >= 6) {
    const all = db.prepare("SELECT * FROM members").all();
    const byPhone = all.find(m => String(m.phone || "").replace(/\s+/g, "") === norm);
    if (byPhone) return mapMember(byPhone);
  }
  return null;
}

function upsertMember({ name, phone = "", notifyText = true, notifyNewTrip = true, notifyReminder = true }) {
  const cleanName = String(name || "").trim();
  const cleanPhone = String(phone || "").trim();
  const existing = db.prepare("SELECT * FROM members WHERE name = ? COLLATE NOCASE").get(cleanName);
  if (existing) {
    db.prepare(`
      UPDATE members
      SET phone = ?, notify_text = ?, notify_new_trip = ?, notify_reminder = ?
      WHERE id = ?
    `).run(cleanPhone || existing.phone, notifyText ? 1 : 0, notifyNewTrip ? 1 : 0, notifyReminder ? 1 : 0, existing.id);
    return mapMember(db.prepare("SELECT * FROM members WHERE id = ?").get(existing.id));
  }
  const id = uid("mem");
  db.prepare(`
    INSERT INTO members (id, name, phone, notify_text, notify_new_trip, notify_reminder, last_seen_notif_ts, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, cleanName, cleanPhone, notifyText ? 1 : 0, notifyNewTrip ? 1 : 0, notifyReminder ? 1 : 0, Date.now(), Date.now());
  return mapMember(db.prepare("SELECT * FROM members WHERE id = ?").get(id));
}

function getAllTripsWithMessages() {
  const tripRows = db.prepare("SELECT * FROM trips ORDER BY created_at DESC").all();
  const msgRows = db.prepare("SELECT * FROM messages ORDER BY created_at ASC").all();
  const byTrip = new Map();
  for (const m of msgRows) {
    if (!byTrip.has(m.trip_id)) byTrip.set(m.trip_id, []);
    byTrip.get(m.trip_id).push(mapMessage(m));
  }
  return tripRows.map(t => mapTrip(t, byTrip.get(t.id) || []));
}

function getTripWithMessages(tripId) {
  const row = db.prepare("SELECT * FROM trips WHERE id = ?").get(tripId);
  if (!row) return null;
  const msgs = db.prepare("SELECT * FROM messages WHERE trip_id = ? ORDER BY created_at ASC").all(tripId).map(mapMessage);
  return mapTrip(row, msgs);
}

function listNotifications(limit = 80) {
  return db.prepare("SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?").all(limit).map(mapNotification);
}

function addNotification(type, title, body) {
  const members = listMembers();
  const key = type === "new_trip" ? "notifyNewTrip" : (type === "reminder" ? "notifyReminder" : "notifyText");
  const targets = members.filter(m => m[key] !== false);
  const recipients = targets.length
    ? targets.map(m => m.phone ? `${m.name} (${m.phone})` : m.name).join(", ")
    : "No members subscribed";

  const id = uid("n");
  const now = Date.now();
  const timeLabel = formatTimeLabel();
  db.prepare(`
    INSERT INTO notifications (id, type, title, body, recipients, time_label, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, type, String(title), String(body), recipients, timeLabel, now);

  // Keep last 120 notifications
  db.prepare(`
    DELETE FROM notifications WHERE id NOT IN (
      SELECT id FROM notifications ORDER BY created_at DESC LIMIT 120
    )
  `).run();

  return mapNotification(db.prepare("SELECT * FROM notifications WHERE id = ?").get(id));
}

function createSession(member) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  const now = Date.now();
  const expiresAt = now + 30 * 24 * 60 * 60 * 1000; // 30 days
  db.prepare(`
    INSERT INTO sessions (token_hash, member_id, member_name, member_phone, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tokenHash, member.id || null, member.name, member.phone || "", now, expiresAt);
  return { token, expiresAt };
}

function getSession(token) {
  if (!token) return null;
  const row = db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(hashToken(token));
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(row.token_hash);
    return null;
  }
  return {
    memberId: row.member_id,
    memberName: row.member_name,
    memberPhone: row.member_phone,
    expiresAt: Number(row.expires_at)
  };
}

function deleteSession(token) {
  if (!token) return;
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
}

function deleteAllSessionsExcept(keepToken) {
  if (keepToken) {
    db.prepare("DELETE FROM sessions WHERE token_hash != ?").run(hashToken(keepToken));
  } else {
    db.exec("DELETE FROM sessions;");
  }
}

function pruneExpiredSessions() {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
}

function nextTripName(dateKey) {
  const rows = db.prepare("SELECT name FROM trips WHERE date_key = ?").all(dateKey);
  let maxNum = 0;
  for (const r of rows) {
    const m = String(r.name || "").match(/^Trip\s+(\d+)$/i);
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }
  return `Trip ${pad2(maxNum + 1)}`;
}

function getWorkspaceMeta() {
  return {
    workspaceName: getSetting("workspace_name", "TeamHub"),
    reminderEnabled: getSetting("reminder_enabled", "1") === "1",
    reminderIntervalHours: Number(getSetting("reminder_interval_hours", "4")) || 4,
    lastReminderTs: Number(getSetting("last_reminder_ts", String(Date.now())))
  };
}

function exportBackupObject() {
  const meta = getWorkspaceMeta();
  return {
    format: "teamhub_backup_v1",
    exportedAt: new Date().toISOString(),
    workspaceName: meta.workspaceName,
    reminderEnabled: meta.reminderEnabled,
    reminderIntervalHours: meta.reminderIntervalHours,
    teamMembers: listMembers(),
    trips: getAllTripsWithMessages(),
    notifications: listNotifications(120)
  };
}

module.exports = {
  db,
  DATA_DIR,
  UPLOADS_DIR,
  DB_PATH,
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
  mapTrip,
  mapNotification,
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
};
