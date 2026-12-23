(function () {
  const UI_PREFS_KEY = "teamhub_ui_prefs_v1";
  const PALETTE = ["#0d5c46", "#0284c7", "#7c3aed", "#d97706", "#e11d48", "#4f46e5", "#059669", "#0891b2"];

  const TRIP_FIELDS = [
    { key: "consignor", label: "Consignor :", placeholder: "Enter consignor name", type: "text" },
    { key: "consignee", label: "Consignee :", placeholder: "Enter consignee name", type: "text" },
    { key: "from", label: "From :", placeholder: "Origin city / point", type: "text" },
    { key: "to", label: "To :", placeholder: "Destination city / point", type: "text" },
    { key: "bookingAmount", label: "Booking amount :", placeholder: "e.g. 28000", type: "text" },
    { key: "partyNo", label: "Party no :", placeholder: "Party contact number", type: "text" },
    { key: "broker", label: "Broker :", placeholder: "Broker name", type: "text" },
    { key: "vehicleNo", label: "Vehicle no :", placeholder: "e.g. TN 37 AB 1234", type: "text" },
    { key: "driverNo", label: "Driver no :", placeholder: "Driver contact number", type: "text" },
    { key: "totalHire", label: "Total hire :", placeholder: "e.g. 26000", type: "text", calc: true },
    { key: "advance", label: "Advance :", placeholder: "e.g. 15000", type: "text", calc: true },
    { key: "mamul", label: "Mamul :", placeholder: "e.g. 500", type: "text", calc: true },
    { key: "balance", label: "Balance :", placeholder: "Auto-calculated (Total hire - Advance - Mamul)", type: "text" },
    { key: "paymentType", label: "Payment status :", type: "select", options: ["Paid", "To Pay"] }
  ];

  // Client UI preferences (non-sensitive, device-local)
  let uiPrefs = loadUiPrefs();
  function loadUiPrefs() {
    try {
      const raw = localStorage.getItem(UI_PREFS_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return { theme: "light", lastIdentifier: "", lastSeenNotifTs: 0 };
  }
  function saveUiPrefs() {
    try { localStorage.setItem(UI_PREFS_KEY, JSON.stringify(uiPrefs)); } catch (e) {}
  }

  // Server-synced state
  const state = {
    authenticated: false,
    setupRequired: false,
    workspaceName: "TeamHub",
    currentMember: null,
    teamMembers: [],
    trips: [],
    notifications: [],
    reminderEnabled: true,
    reminderIntervalHours: 4,
    lastReminderTs: Date.now(),
    activeTab: "trips",
    selectedDateKey: offsetDateKey(0),
    historyDateKey: offsetDateKey(0),
    customDateKey: "",
    search: "",
    activeTripId: null
  };

  let editingMsgId = null;
  let infoDrawerOpen = false;
  let toastTimer = null;
  let notifBannerTimer = null;

  // WebSocket live sync
  let ws = null;
  let wsReconnectDelay = 1000;
  let wsReconnectTimer = null;
  let wsManuallyClosed = false;

  // Per-trip pending notepad patch debounce
  const pendingPatches = new Map(); // tripId -> { timer, fields: {} }

  // Real voice note recording state
  let mediaRecorder = null;
  let mediaStream = null;
  let audioChunks = [];
  let recordingInterval = null;
  let recordingSeconds = 0;
  let recordingCancelled = false;
  let audioLevels = [];
  let activeAudio = null;
  let playingVoiceId = null;
  let playingTimer = null;

  function pad2(n) { return String(n).padStart(2, "0"); }
  function toDateKey(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
  function offsetDateKey(days) { const d = new Date(); d.setDate(d.getDate() + days); return toDateKey(d); }
  function parseDateKey(key) { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d); }
  function formatShortDate(key) { return parseDateKey(key).toLocaleDateString("en-IN", { day: "numeric", month: "short" }); }
  function formatDateHeading(key) {
    const today = offsetDateKey(0), yest = offsetDateKey(-1), tom = offsetDateKey(1);
    const short = formatShortDate(key);
    if (key === today) return `Today · ${short}`;
    if (key === yest) return `Yesterday · ${short}`;
    if (key === tom) return `Tomorrow · ${short}`;
    return parseDateKey(key).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  }
  function nowTime() { return new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }); }
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function safeUrl(url) {
    const s = String(url || "");
    if (s.startsWith("/uploads/")) return s;
    return "";
  }
  function memberColor(name) {
    let h = 0;
    const s = String(name || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % PALETTE.length;
    return PALETTE[Math.abs(h)];
  }
  function countFilled(details) {
    if (!details) return 0;
    return TRIP_FIELDS.filter(f => String(details[f.key] || "").trim().length > 0).length;
  }
  function parseNum(val) {
    const cleaned = String(val || "").replace(/[,₹\s]/g, "");
    if (!cleaned || isNaN(Number(cleaned))) return null;
    return Number(cleaned);
  }
  function activeDateKey() {
    if (!state.selectedDateKey) state.selectedDateKey = offsetDateKey(0);
    return state.selectedDateKey;
  }
  function countTripsForDate(dateKey) {
    return state.trips.filter(t => t.dateKey === dateKey).length;
  }
  function getActiveTrip() {
    return state.trips.find(t => t.id === state.activeTripId) || null;
  }
  function currentMemberName() {
    return state.currentMember ? state.currentMember.name : "Team";
  }
  function nextTripLabel(dateKey) {
    const target = dateKey || activeDateKey();
    const sameDayTrips = state.trips.filter(t => t.dateKey === target);
    let maxNum = 0;
    sameDayTrips.forEach(t => {
      const m = String(t.name || "").match(/^Trip\s+(\d+)$/i);
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    });
    return `Trip ${pad2(maxNum + 1)}`;
  }

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", uiPrefs.theme || "light");
  }
  function toggleTheme() {
    uiPrefs.theme = uiPrefs.theme === "dark" ? "light" : "dark";
    saveUiPrefs();
    applyTheme();
    if (state.activeTab === "settings") renderSidebar();
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function showNotifBanner(title, body, recipients, isWarn) {
    const el = document.getElementById("notifBanner");
    if (!el) return;
    el.className = `notif-banner ${isWarn ? "warn" : ""}`;
    el.innerHTML = `
      <div class="notif-banner-top">
        <span>${esc(title)}</span>
        <button id="closeNotifBannerBtn" style="font-size:14px; color:var(--text-muted);">✕</button>
      </div>
      <div class="notif-banner-body">${esc(body)}</div>
      <div class="notif-banner-meta">Queued for: ${esc(recipients)}</div>
    `;
    document.getElementById("closeNotifBannerBtn")?.addEventListener("click", () => el.classList.add("hidden"));
    clearTimeout(notifBannerTimer);
    notifBannerTimer = setTimeout(() => el.classList.add("hidden"), 4500);
  }

  function setLiveStatus(online, label) {
    const pill = document.getElementById("liveStatusPill");
    const txt = document.getElementById("liveStatusText");
    if (!pill || !txt) return;
    pill.classList.toggle("online", online);
    pill.classList.toggle("offline", !online);
    txt.textContent = label || (online ? "Live" : "Offline");
  }

  async function api(url, options = {}) {
    const init = {
      credentials: "same-origin",
      headers: { ...(options.headers || {}) },
      ...options
    };
    if (init.body && typeof init.body === "object" && !(init.body instanceof FormData)) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(init.body);
    }
    const res = await fetch(url, init);
    if (res.status === 401 && url !== "/api/auth/login" && url !== "/api/settings/passcode") {
      state.authenticated = false;
      closeWebSocket();
      renderAuthScreen();
      throw new Error("Session expired. Please sign in again.");
    }
    const isJson = (res.headers.get("content-type") || "").includes("application/json");
    const data = isJson ? await res.json() : await res.text();
    if (!res.ok) {
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    return data;
  }

  /* Auth & Setup */
  function renderAuthScreen() {
    const lock = document.getElementById("lockScreen");
    const loading = document.getElementById("lockLoading");
    const setupForm = document.getElementById("setupForm");
    const loginForm = document.getElementById("loginForm");
    const title = document.getElementById("lockTitle");
    const subtitle = document.getElementById("lockSubtitle");

    if (state.authenticated) {
      lock.classList.add("hidden");
      return;
    }
    lock.classList.remove("hidden");
    loading.classList.add("hidden");

    if (state.setupRequired) {
      title.textContent = "Set Up Team Workspace";
      subtitle.textContent = "Create a private passcode once. Share it only with approved team members.";
      setupForm.classList.remove("hidden");
      loginForm.classList.add("hidden");
    } else {
      title.textContent = state.workspaceName || "Private Team Workspace";
      subtitle.textContent = "Sign in with your name or mobile number and your private team passcode.";
      setupForm.classList.add("hidden");
      loginForm.classList.remove("hidden");
      const nameInp = document.getElementById("lockNameInput");
      if (nameInp && !nameInp.value && uiPrefs.lastIdentifier) {
        nameInp.value = uiPrefs.lastIdentifier;
      }
    }
  }

  async function checkAuthAndBoot() {
    try {
      const status = await api("/api/auth/status");
      state.setupRequired = Boolean(status.setupRequired);
      state.authenticated = Boolean(status.authenticated);
      state.workspaceName = status.workspaceName || "TeamHub";
      state.currentMember = status.currentMember || null;
      document.title = `${state.workspaceName} — Private Trip Manager`;

      if (state.authenticated) {
        await bootstrapWorkspace();
        connectWebSocket();
      }
    } catch (err) {
      document.getElementById("lockLoading").textContent = "Unable to connect to server. Retrying...";
      setTimeout(checkAuthAndBoot, 2500);
      return;
    }
    renderAuthScreen();
  }

  async function bootstrapWorkspace() {
    const data = await api("/api/bootstrap");
    state.workspaceName = data.workspaceName || "TeamHub";
    document.title = `${state.workspaceName} — Private Trip Manager`;
    state.currentMember = data.currentMember;
    if (state.currentMember && state.currentMember.lastSeenNotifTs) {
      uiPrefs.lastSeenNotifTs = Math.max(uiPrefs.lastSeenNotifTs || 0, state.currentMember.lastSeenNotifTs);
      saveUiPrefs();
    }
    state.teamMembers = data.teamMembers || [];
    state.trips = data.trips || [];
    state.notifications = data.notifications || [];
    state.reminderEnabled = data.reminderEnabled !== false;
    state.reminderIntervalHours = data.reminderIntervalHours || 4;
    state.lastReminderTs = data.lastReminderTs || Date.now();

    // Pick sensible active trip if current doesn't exist
    if (!state.activeTripId || !state.trips.some(t => t.id === state.activeTripId)) {
      const todayMatches = state.trips.filter(t => t.dateKey === activeDateKey());
      state.activeTripId = todayMatches[0] ? todayMatches[0].id : (state.trips[0] ? state.trips[0].id : null);
      if (state.activeTripId) {
        const picked = getActiveTrip();
        if (picked) state.selectedDateKey = picked.dateKey;
      }
    }
    renderAll();
  }

  /* WebSocket Live Sync */
  function connectWebSocket() {
    wsManuallyClosed = false;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(wsReconnectTimer);

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws`);

    ws.addEventListener("open", () => {
      wsReconnectDelay = 1000;
      setLiveStatus(true, "Live");
    });

    ws.addEventListener("message", (evt) => {
      let data;
      try { data = JSON.parse(evt.data); } catch (e) { return; }
      handleRealtimeEvent(data.event, data.payload || {});
    });

    ws.addEventListener("close", () => {
      setLiveStatus(false, "Offline");
      if (wsManuallyClosed || !state.authenticated) return;
      wsReconnectTimer = setTimeout(async () => {
        wsReconnectDelay = Math.min(15000, wsReconnectDelay * 1.6);
        try {
          await bootstrapWorkspace();
        } catch (e) {}
        if (state.authenticated) connectWebSocket();
      }, wsReconnectDelay);
    });

    ws.addEventListener("error", () => {
      try { ws.close(); } catch (e) {}
    });
  }

  function closeWebSocket() {
    wsManuallyClosed = true;
    clearTimeout(wsReconnectTimer);
    if (ws) {
      try { ws.close(); } catch (e) {}
      ws = null;
    }
    setLiveStatus(false, "Offline");
  }

  function handleRealtimeEvent(event, payload) {
    if (event === "trip:created" && payload.trip) {
      if (!state.trips.some(t => t.id === payload.trip.id)) {
        state.trips.unshift(payload.trip);
      }
      renderSidebar();
      return;
    }

    if (event === "trip:updated" && payload.trip) {
      const idx = state.trips.findIndex(t => t.id === payload.trip.id);
      if (idx !== -1) state.trips[idx] = payload.trip;
      else state.trips.unshift(payload.trip);
      renderSidebar();
      if (state.activeTripId === payload.trip.id) {
        updateHeaderOnly(payload.trip);
        if (infoDrawerOpen) renderInfoDrawer();
      }
      return;
    }

    if (event === "trip:details" && payload.tripId) {
      const trip = state.trips.find(t => t.id === payload.tripId);
      if (!trip) return;
      const pending = pendingPatches.get(payload.tripId);
      // Merge server fields while keeping any unsent local fields we are actively editing
      const merged = { ...(payload.details || {}) };
      if (pending && pending.fields) {
        for (const [k, v] of Object.entries(pending.fields)) {
          merged[k] = v;
        }
      }
      trip.details = merged;
      trip.lastEditedBy = payload.lastEditedBy;
      trip.lastEditedAt = payload.lastEditedAt;
      syncTripBadgesAndSidebar(trip);

      if (state.activeTripId === trip.id) {
        const focusedEl = document.activeElement;
        const focusedKey = focusedEl?.dataset?.fieldKey || null;
        TRIP_FIELDS.forEach(f => {
          if (f.key === focusedKey) return;
          if (f.type === "select") {
            const val = trip.details[f.key] || "";
            document.querySelectorAll("[data-pay-opt]").forEach(b => {
              b.classList.toggle("active-paid", b.dataset.payOpt === "Paid" && val === "Paid");
              b.classList.toggle("active-topay", b.dataset.payOpt === "To Pay" && val === "To Pay");
            });
          } else {
            const inp = document.getElementById(`np_${f.key}`);
            if (inp && inp.value !== (trip.details[f.key] || "")) {
              inp.value = trip.details[f.key] || "";
            }
            const hasVal = String(trip.details[f.key] || "").trim().length > 0;
            if (inp) {
              inp.classList.toggle("filled", hasVal);
              inp.classList.toggle("missing", !hasVal);
            }
          }
          const hasVal = String(trip.details[f.key] || "").trim().length > 0;
          const chk = document.getElementById(`chk_${f.key}`);
          if (chk) { chk.textContent = hasVal ? "✓" : "•"; chk.className = `field-check ${hasVal ? "ok" : "miss"}`; }
        });
        const le = document.getElementById("notepadLastEdited");
        if (le) {
          le.innerHTML = trip.lastEditedBy
            ? `Last updated by <strong>${esc(trip.lastEditedBy)}</strong> at ${esc(trip.lastEditedAt)}`
            : "Not yet filled";
        }
      }
      return;
    }

    if (event === "trip:deleted" && payload.tripId) {
      state.trips = state.trips.filter(t => t.id !== payload.tripId);
      if (state.activeTripId === payload.tripId) {
        const sameDate = state.trips.filter(t => t.dateKey === activeDateKey());
        state.activeTripId = sameDate[0] ? sameDate[0].id : null;
        infoDrawerOpen = false;
      }
      renderAll();
      return;
    }

    if ((event === "message:created" || event === "message:updated" || event === "message:deleted") && payload.tripId && payload.message) {
      const trip = state.trips.find(t => t.id === payload.tripId);
      if (!trip) return;
      if (!Array.isArray(trip.messages)) trip.messages = [];
      const idx = trip.messages.findIndex(m => m.id === payload.message.id);
      if (idx !== -1) trip.messages[idx] = payload.message;
      else trip.messages.push(payload.message);

      if (state.activeTripId === trip.id) {
        const sc = document.getElementById("unifiedScroll");
        const nearBottom = sc ? (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140) : false;
        document.getElementById("chatCountBadge").textContent = trip.messages.filter(m => !m.deleted).length;
        renderChat(trip);
        if (event === "message:created" && nearBottom && sc) {
          sc.scrollTop = sc.scrollHeight;
        }
      }
      return;
    }

    if (event === "member:updated" && Array.isArray(payload.members)) {
      state.teamMembers = payload.members;
      if (state.currentMember) {
        const refreshed = state.teamMembers.find(m => m.id === state.currentMember.id || m.name === state.currentMember.name);
        if (refreshed) state.currentMember = refreshed;
      }
      if (state.activeTab === "settings") renderSidebar();
      return;
    }

    if (event === "notification:created" && payload.notification) {
      const n = payload.notification;
      if (!state.notifications.some(x => x.id === n.id)) {
        state.notifications.unshift(n);
        if (state.notifications.length > 80) state.notifications = state.notifications.slice(0, 80);
      }
      updateNotifBadge();
      if (state.activeTab === "notifications") {
        markAlertsSeen();
        renderSidebar();
      } else {
        showNotifBanner(n.title, n.body, n.recipients, n.type === "reminder");
      }
      try {
        if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.hidden) {
          new Notification(n.title, { body: n.body, icon: "/icon.svg" });
        }
      } catch (e) {}
      return;
    }

    if (event === "workspace:settings") {
      if (payload.workspaceName) {
        state.workspaceName = payload.workspaceName;
        document.title = `${state.workspaceName} — Private Trip Manager`;
      }
      if (typeof payload.reminderEnabled === "boolean") state.reminderEnabled = payload.reminderEnabled;
      if (payload.reminderIntervalHours) state.reminderIntervalHours = payload.reminderIntervalHours;
      if (payload.lastReminderTs) state.lastReminderTs = payload.lastReminderTs;
      if (state.activeTab === "notifications" || state.activeTab === "settings") renderSidebar();
      return;
    }

    if (event === "workspace:restored") {
      bootstrapWorkspace().catch(() => {});
    }
  }

  /* Notifications helpers */
  function unreadNotifCount() {
    const seen = uiPrefs.lastSeenNotifTs || 0;
    return state.notifications.filter(n => (n.createdAt || 0) > seen).length;
  }

  function updateNotifBadge() {
    const badge = document.getElementById("railNotifBadge");
    if (!badge) return;
    const count = unreadNotifCount();
    if (count > 0) {
      badge.textContent = count > 99 ? "99+" : count;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  function markAlertsSeen() {
    uiPrefs.lastSeenNotifTs = Date.now();
    saveUiPrefs();
    updateNotifBadge();
    api("/api/notifications/seen", { method: "POST" }).catch(() => {});
  }

  function formatReminderCountdown() {
    const intervalMs = (state.reminderIntervalHours || 4) * 60 * 60 * 1000;
    const remaining = Math.max(0, intervalMs - (Date.now() - (state.lastReminderTs || Date.now())));
    const hrs = Math.floor(remaining / 3600000);
    const mins = Math.floor((remaining % 3600000) / 60000);
    return `${hrs}h ${String(mins).padStart(2, "0")}m`;
  }

  /* Trip UI Sync helper (keeps header, card badge, pill, AND sidebar row badge perfectly in sync!) */
  function syncTripBadgesAndSidebar(trip) {
    const filled = countFilled(trip.details);
    const rem = TRIP_FIELDS.length - filled;
    const isOk = rem === 0;

    // Sidebar row badge + preview text
    const row = document.querySelector(`.chat-row[data-trip-id="${CSS.escape(trip.id)}"]`);
    if (row) {
      const rowBadge = row.querySelector(".status-badge");
      if (rowBadge) {
        rowBadge.textContent = `${filled}/${TRIP_FIELDS.length}`;
        rowBadge.className = `status-badge ${isOk ? "ok" : "warn"}`;
      }
      const preview = row.querySelector(".chat-preview");
      if (preview) {
        preview.textContent = (trip.details.from && trip.details.to)
          ? `${trip.details.from} → ${trip.details.to}`
          : (trip.details.consignor || trip.details.vehicleNo || "Tap to fill mandatory details");
      }
    }

    if (state.activeTripId === trip.id) {
      const b1 = document.getElementById("notepadProgressBadge");
      const b2 = document.getElementById("cardStatusBadge");
      if (b1) {
        b1.textContent = `${filled}/${TRIP_FIELDS.length}`;
        b1.className = `status-badge ${isOk ? "ok" : "warn"}`;
      }
      if (b2) {
        b2.textContent = isOk ? `✓ Complete (${TRIP_FIELDS.length}/${TRIP_FIELDS.length})` : `${rem} remaining`;
        b2.className = `status-badge ${isOk ? "ok" : "warn"}`;
      }
      const hs = document.getElementById("headerStatus");
      if (hs) {
        hs.textContent = isOk
          ? `All ${TRIP_FIELDS.length} mandatory details filled · Editable by team`
          : `${rem} mandatory field${rem === 1 ? "" : "s"} remaining · Editable by team`;
      }
    }
  }

  function updateHeaderOnly(trip) {
    const shortNum = trip.name.replace(/[^\d]/g, "") || trip.name.slice(0, 2).toUpperCase();
    const av = document.getElementById("headerAvatar");
    av.style.background = trip.color;
    av.textContent = `T${shortNum}`;
    document.getElementById("headerName").textContent = trip.name;
    document.getElementById("activeDateChip").textContent = `📅 ${formatDateHeading(trip.dateKey)}`;
    syncTripBadgesAndSidebar(trip);
  }

  /* Create Instant Trip */
  async function createInstantTrip() {
    const targetDate = activeDateKey();
    try {
      const res = await api("/api/trips", {
        method: "POST",
        body: { dateKey: targetDate }
      });
      if (!state.trips.some(t => t.id === res.trip.id)) {
        state.trips.unshift(res.trip);
      }
      state.activeTripId = res.trip.id;
      state.activeTab = "trips";
      infoDrawerOpen = false;
      editingMsgId = null;
      renderAll();
      if (res.notification && !state.notifications.some(n => n.id === res.notification.id)) {
        state.notifications.unshift(res.notification);
        updateNotifBadge();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  /* Debounced partial notepad save */
  function queueDetailsPatch(trip, fieldUpdates, immediate = false) {
    let entry = pendingPatches.get(trip.id);
    if (!entry) {
      entry = { timer: null, fields: {} };
      pendingPatches.set(trip.id, entry);
    }
    Object.assign(entry.fields, fieldUpdates);
    clearTimeout(entry.timer);

    const flush = async () => {
      const fieldsToSend = { ...entry.fields };
      pendingPatches.delete(trip.id);
      try {
        const res = await api(`/api/trips/${encodeURIComponent(trip.id)}/details`, {
          method: "PATCH",
          body: { fields: fieldsToSend }
        });
        trip.lastEditedBy = res.lastEditedBy;
        trip.lastEditedAt = res.lastEditedAt;
        const le = document.getElementById("notepadLastEdited");
        if (le && state.activeTripId === trip.id) {
          le.innerHTML = `Last updated by <strong>${esc(trip.lastEditedBy)}</strong> at ${esc(trip.lastEditedAt)}`;
        }
      } catch (err) {
        showToast("Sync error: " + err.message);
      }
    };

    if (immediate) return flush();
    entry.timer = setTimeout(flush, 320);
  }

  /* Date Pill Strip */
  function renderDateStrip() {
    const strip = document.getElementById("dateStrip");
    if (!strip) return;
    const yest = offsetDateKey(-1), today = offsetDateKey(0), tom = offsetDateKey(1);
    const sel = activeDateKey();
    const isCustomActive = state.customDateKey && sel === state.customDateKey && ![yest, today, tom].includes(sel);

    const items = [
      { key: yest, label: "Yesterday", sub: formatShortDate(yest), count: countTripsForDate(yest) },
      { key: today, label: "Today", sub: formatShortDate(today), count: countTripsForDate(today) },
      { key: tom, label: "Tomorrow", sub: formatShortDate(tom), count: countTripsForDate(tom) }
    ];

    strip.innerHTML = items.map(it => `
      <button class="date-pill ${sel === it.key ? "active" : ""}" data-date-key="${it.key}" title="Filter &amp; add trips for ${it.label}">
        <span class="date-pill-text">
          <span class="date-pill-title">${it.label}</span>
          <span class="date-pill-sub">${esc(it.sub)}</span>
        </span>
        <span class="date-pill-count">${it.count}</span>
      </button>
    `).join("") + (isCustomActive ? `
      <button class="date-pill pick-date active" id="pickDateBtn" title="Change selected date">
        <span class="date-pill-text">
          <span class="date-pill-title">${esc(formatShortDate(state.customDateKey))}</span>
          <span class="date-pill-sub">${esc(parseDateKey(state.customDateKey).toLocaleDateString("en-IN", { weekday: "short" }))}</span>
        </span>
        <span class="date-pill-count">${countTripsForDate(state.customDateKey)}</span>
      </button>
    ` : `
      <button class="date-pill pick-date" id="pickDateBtn" title="Pick a custom date">+ Pick Date</button>
    `);

    strip.querySelectorAll("[data-date-key]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.selectedDateKey = btn.dataset.dateKey;
        const matching = state.trips.filter(t => t.dateKey === state.selectedDateKey);
        state.activeTripId = matching[0] ? matching[0].id : null;
        editingMsgId = null;
        renderAll();
      });
    });

    document.getElementById("pickDateBtn").addEventListener("click", () => openDatePickerModal(sel));
  }

  /* Sidebar */
  function renderSidebar() {
    const titleEl = document.getElementById("sidebarTitle");
    const controlsEl = document.getElementById("groupsControls");
    const actionsEl = document.getElementById("sidebarActions");
    const livePill = document.getElementById("liveStatusPill");
    const listEl = document.getElementById("sidebarList");

    const nextLabel = `+ ${nextTripLabel(activeDateKey())}`;
    const newTripBtn = document.getElementById("instantNewTripBtn");
    if (newTripBtn) newTripBtn.textContent = nextLabel;
    const welcomeBtn = document.getElementById("welcomeCreateBtn");
    if (welcomeBtn) welcomeBtn.textContent = nextLabel;

    const badge = document.getElementById("railCountBadge");
    if (state.trips.length > 0) {
      badge.textContent = state.trips.length;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
    updateNotifBadge();
    document.querySelectorAll(".rail-btn[data-tab]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
    });

    if (state.activeTab === "trips") {
      titleEl.textContent = state.workspaceName || "Trips";
      if (livePill) livePill.classList.remove("hidden");
      controlsEl.classList.remove("hidden");
      actionsEl.classList.remove("hidden");
      renderDateStrip();

      const selDate = activeDateKey();
      const q = (state.search || "").trim().toLowerCase();
      const filtered = state.trips.filter(t => {
        if (t.dateKey !== selDate) return false;
        if (!q) return true;
        if (t.name.toLowerCase().includes(q)) return true;
        return Object.values(t.details || {}).some(v => String(v || "").toLowerCase().includes(q));
      });

      if (!filtered.length) {
        listEl.innerHTML = `<div style="padding:36px 20px; text-align:center; color:var(--text-muted); font-size:14px;">No trips on ${esc(formatDateHeading(selDate))}.<br/><br/><button class="btn btn-primary btn-sm" id="emptyCreateTripBtn">${esc(nextLabel)}</button></div>`;
        document.getElementById("emptyCreateTripBtn")?.addEventListener("click", createInstantTrip);
        return;
      }

      listEl.innerHTML = filtered.map(t => {
        const filled = countFilled(t.details);
        const route = (t.details.from && t.details.to)
          ? `${t.details.from} → ${t.details.to}`
          : (t.details.consignor || t.details.vehicleNo || "Tap to fill mandatory details");
        const badgeCls = filled === TRIP_FIELDS.length ? "ok" : "warn";
        const shortNum = t.name.replace(/[^\d]/g, "") || t.name.slice(0, 2).toUpperCase();
        return `
          <div class="chat-row ${t.id === state.activeTripId ? "active" : ""}" data-trip-id="${esc(t.id)}">
            <div class="avatar" style="background:${esc(t.color)}">T${esc(shortNum)}</div>
            <div class="chat-row-body">
              <div class="chat-row-top">
                <span class="chat-name">${esc(t.name)}</span>
                <span class="status-badge ${badgeCls}">${filled}/${TRIP_FIELDS.length}</span>
              </div>
              <div class="chat-row-bottom">
                <span class="chat-preview">${esc(route)}</span>
              </div>
            </div>
          </div>`;
      }).join("");

      listEl.querySelectorAll(".chat-row").forEach(row => {
        row.addEventListener("click", () => {
          state.activeTripId = row.dataset.tripId;
          editingMsgId = null;
          renderAll();
        });
      });
    } else if (state.activeTab === "notifications") {
      titleEl.textContent = "Alerts & Reminders";
      if (livePill) livePill.classList.add("hidden");
      controlsEl.classList.add("hidden");
      actionsEl.classList.add("hidden");
      markAlertsSeen();

      const seenTs = uiPrefs.lastSeenNotifTs || 0;
      listEl.innerHTML = `
        <div class="reminder-card">
          <div class="reminder-card-row">
            <strong>Auto Reminder (${state.reminderIntervalHours}h)</strong>
            <button type="button" class="switch ${state.reminderEnabled ? "on" : ""}" id="toggleReminderSwitch" aria-label="Toggle auto reminder"></button>
          </div>
          <div class="reminder-card-row" style="color:var(--text-secondary); font-size:12px;">
            <span>Next check: ${state.reminderEnabled ? formatReminderCountdown() : "Paused"}</span>
            <button type="button" class="btn btn-outline btn-sm" id="sendReminderNowBtn">Remind Now</button>
          </div>
        </div>
        ${state.notifications.length ? state.notifications.map(n => `
          <div class="notif-item ${(n.createdAt || 0) > seenTs ? "unread" : ""}">
            <div class="notif-item-head">
              <span>${esc(n.title)}</span>
              <span style="font-size:11px; color:var(--text-muted); font-weight:500;">${esc(n.time)}</span>
            </div>
            <div class="notif-item-body">${esc(n.body)}</div>
            <div class="notif-item-foot">Queued for: ${esc(n.recipients)}</div>
          </div>
        `).join("") : `<div style="padding:36px 20px; text-align:center; color:var(--text-muted); font-size:14px;">No notifications yet.</div>`}
      `;

      document.getElementById("toggleReminderSwitch").addEventListener("click", async () => {
        try {
          const res = await api("/api/settings/workspace", {
            method: "PATCH",
            body: { reminderEnabled: !state.reminderEnabled }
          });
          state.reminderEnabled = res.reminderEnabled;
          renderSidebar();
          showToast(state.reminderEnabled ? "Auto reminders enabled" : "Auto reminders paused");
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById("sendReminderNowBtn").addEventListener("click", async () => {
        try {
          const res = await api("/api/reminders/trigger", { method: "POST" });
          if (res.count === 0) showToast(`All trips have ${TRIP_FIELD_KEYS_LENGTH()}/${TRIP_FIELD_KEYS_LENGTH()} fields filled!`);
          else showToast(`Sent reminder for ${res.count} incomplete trip(s)`);
        } catch (err) {
          showToast(err.message);
        }
      });
    } else {
      titleEl.textContent = "Team Settings";
      if (livePill) livePill.classList.add("hidden");
      controlsEl.classList.add("hidden");
      actionsEl.classList.add("hidden");

      const activeName = currentMemberName();
      const activePhone = state.currentMember ? state.currentMember.phone : "";

      listEl.innerHTML = `
        <div style="padding:16px; display:flex; align-items:center; gap:12px; border-bottom:8px solid var(--bg-search);">
          <div class="avatar" style="background:${memberColor(activeName)}">${esc(activeName.slice(0, 2).toUpperCase())}</div>
          <div style="flex:1; min-width:0;">
            <div style="font-size:16px; font-weight:700;">${esc(activeName)}</div>
            <div style="font-size:12.5px; color:var(--text-secondary);">${esc(activePhone || "Team member")}</div>
          </div>
          <button class="btn btn-ghost btn-sm" id="switchMemberBtn" style="color:var(--accent-dark);">Switch</button>
        </div>

        <div style="padding:14px 16px; border-bottom:8px solid var(--bg-search);">
          <div class="field" style="margin-bottom:0;">
            <label>Workspace Name</label>
            <div style="display:flex; gap:8px;">
              <input type="text" id="settingWorkspaceInput" value="${esc(state.workspaceName)}" />
              <button class="btn btn-primary btn-sm" id="saveWorkspaceBtn">Save</button>
            </div>
          </div>
        </div>

        <div style="padding:14px 16px; border-bottom:8px solid var(--bg-search);">
          <div class="field">
            <label>Add Team Member by Mobile Number</label>
            <div style="display:flex; flex-direction:column; gap:7px;">
              <input type="text" id="addMemberNameInp" placeholder="Member name (e.g. Surya)" />
              <div style="display:flex; gap:7px;">
                <input type="tel" id="addMemberPhoneInp" placeholder="Mobile no (e.g. +91 98450 11223)" />
                <button class="btn btn-primary btn-sm" id="addMemberBtn">Add</button>
              </div>
            </div>
          </div>
          <div style="margin-top:10px;">
            <div style="font-size:12px; font-weight:700; color:var(--text-secondary); margin-bottom:6px;">Members &amp; Alerts (${state.teamMembers.length})</div>
            ${state.teamMembers.map(m => `
              <div class="member-dir-row">
                <div class="avatar sm" style="width:34px; height:34px; min-width:34px; font-size:12px; background:${memberColor(m.name)}">${esc(m.name.slice(0, 2).toUpperCase())}</div>
                <div class="member-dir-info">
                  <div class="member-dir-name">${esc(m.name)}</div>
                  <div class="member-dir-phone">${esc(m.phone || "No mobile added")}</div>
                  <div class="member-dir-tags">
                    <button type="button" class="mini-tag ${m.notifyText !== false ? "on" : ""}" data-mid="${esc(m.id)}" data-mkey="notifyText">Texts</button>
                    <button type="button" class="mini-tag ${m.notifyNewTrip !== false ? "on" : ""}" data-mid="${esc(m.id)}" data-mkey="notifyNewTrip">New Trip</button>
                    <button type="button" class="mini-tag ${m.notifyReminder !== false ? "on" : ""}" data-mid="${esc(m.id)}" data-mkey="notifyReminder">${state.reminderIntervalHours}h Remind</button>
                  </div>
                </div>
                ${state.teamMembers.length > 1 ? `<button class="icon-btn" style="width:28px; height:28px; color:var(--danger);" data-remove-member="${esc(m.id)}" title="Remove">✕</button>` : ""}
              </div>
            `).join("")}
          </div>
        </div>

        <div style="padding:4px 16px; border-bottom:8px solid var(--bg-search);">
          <button class="drawer-action" id="openHistoryPageBtn">
            <div style="display:flex; flex-direction:column; gap:2px;">
              <span style="font-weight:600;">History</span>
              <span style="font-size:12px; color:var(--text-muted);">Filter &amp; open past trips by date</span>
            </div>
            <span style="color:var(--text-muted); font-size:18px;">›</span>
          </button>
        </div>

        <div style="padding:14px 16px; border-bottom:8px solid var(--bg-search);">
          <div class="field" style="margin-bottom:0;">
            <label>Change Team Passcode</label>
            <div style="display:flex; flex-direction:column; gap:7px;">
              <input type="password" id="settingCurrentPassInput" placeholder="Current passcode" />
              <div style="display:flex; gap:8px;">
                <input type="password" id="settingNewPassInput" placeholder="New passcode (min 6 chars)" />
                <button class="btn btn-primary btn-sm" id="savePasscodeBtn">Update</button>
              </div>
            </div>
          </div>
        </div>

        <div style="padding:8px 16px;">
          <button class="drawer-action" id="enableBrowserAlertsBtn">
            <span>Enable browser push alerts</span>
            <span style="font-size:12px; color:var(--accent-dark); font-weight:600;">Allow</span>
          </button>
          <button class="drawer-action" id="settingDarkToggle">
            <span>Dark theme</span>
            <span class="switch ${uiPrefs.theme === "dark" ? "on" : ""}"></span>
          </button>
          <button class="drawer-action" id="exportBackupBtn"><span>Export data backup (.json)</span><span style="font-size:12px; color:var(--accent-dark); font-weight:600;">Download</span></button>
          <button class="drawer-action" id="importBackupBtn"><span>Restore data backup (.json)</span><span style="font-size:12px; color:var(--accent-dark); font-weight:600;">Import</span></button>
          <input type="file" id="importBackupFile" accept="application/json,.json" class="hidden" />
          <button class="drawer-action" id="settingLockBtn"><span>Sign out / lock workspace</span></button>
          <button class="drawer-action danger" id="settingResetData"><span>Reset all trips</span></button>
        </div>
      `;

      document.getElementById("switchMemberBtn").addEventListener("click", openSwitchMemberModal);
      document.getElementById("saveWorkspaceBtn").addEventListener("click", async () => {
        const val = document.getElementById("settingWorkspaceInput").value.trim();
        if (!val) return showToast("Workspace name cannot be empty");
        try {
          const res = await api("/api/settings/workspace", { method: "PATCH", body: { workspaceName: val } });
          state.workspaceName = res.workspaceName;
          document.title = `${state.workspaceName} — Private Trip Manager`;
          showToast("Workspace name saved");
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById("savePasscodeBtn").addEventListener("click", async () => {
        const currentPasscode = document.getElementById("settingCurrentPassInput").value.trim();
        const newPasscode = document.getElementById("settingNewPassInput").value.trim();
        if (!currentPasscode || newPasscode.length < 6) return showToast("Enter current passcode and new passcode (6+ chars)");
        try {
          await api("/api/settings/passcode", { method: "POST", body: { currentPasscode, newPasscode } });
          document.getElementById("settingCurrentPassInput").value = "";
          document.getElementById("settingNewPassInput").value = "";
          showToast("Passcode updated — other devices signed out");
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById("addMemberBtn").addEventListener("click", async () => {
        const name = document.getElementById("addMemberNameInp").value.trim();
        const phone = document.getElementById("addMemberPhoneInp").value.trim();
        if (!name || !phone) return showToast("Enter both name and mobile number");
        try {
          const res = await api("/api/members", { method: "POST", body: { name, phone } });
          state.teamMembers = res.teamMembers;
          renderSidebar();
          showToast(`${name} added`);
        } catch (err) {
          showToast(err.message);
        }
      });

      listEl.querySelectorAll("[data-mid]").forEach(btn => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.mid;
          const k = btn.dataset.mkey;
          const m = state.teamMembers.find(x => x.id === id);
          if (!m) return;
          try {
            const res = await api(`/api/members/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: { [k]: m[k] === false }
            });
            state.teamMembers = res.teamMembers;
            renderSidebar();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      listEl.querySelectorAll("[data-remove-member]").forEach(btn => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.removeMember;
          try {
            const res = await api(`/api/members/${encodeURIComponent(id)}`, { method: "DELETE" });
            state.teamMembers = res.teamMembers;
            renderSidebar();
            showToast("Member removed");
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.getElementById("openHistoryPageBtn").addEventListener("click", openHistoryPage);
      document.getElementById("enableBrowserAlertsBtn").addEventListener("click", () => {
        try {
          if (typeof Notification === "undefined") return showToast("Browser alerts unavailable on this device");
          Notification.requestPermission().then(res => showToast(res === "granted" ? "Browser alerts enabled!" : "Permission not granted"));
        } catch (e) { showToast("Browser alerts unavailable"); }
      });
      document.getElementById("settingDarkToggle").addEventListener("click", toggleTheme);

      document.getElementById("exportBackupBtn").addEventListener("click", async () => {
        try {
          const res = await fetch("/api/backup", { credentials: "same-origin" });
          if (!res.ok) throw new Error("Export failed");
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `teamhub-backup-${offsetDateKey(0)}.json`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          showToast("Backup downloaded!");
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById("importBackupBtn").addEventListener("click", () => {
        document.getElementById("importBackupFile").click();
      });
      document.getElementById("importBackupFile").addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async () => {
          try {
            const parsed = JSON.parse(reader.result);
            await api("/api/restore", { method: "POST", body: parsed });
            await bootstrapWorkspace();
            showToast("Backup restored across team!");
          } catch (err) {
            showToast(err.message || "Invalid backup JSON file");
          }
        };
        reader.readAsText(file);
        e.target.value = "";
      });

      document.getElementById("settingLockBtn").addEventListener("click", signOut);
      document.getElementById("settingResetData").addEventListener("click", () => {
        openConfirmModal("Reset all trips?", "This removes all trips and chats for the entire team and starts fresh with Trip 01. Team members and passcode stay intact.", "Reset All Trips", async () => {
          try {
            await api("/api/reset", { method: "POST" });
            infoDrawerOpen = false;
            editingMsgId = null;
            await bootstrapWorkspace();
            showToast("Trips reset");
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }
  }

  function TRIP_FIELD_KEYS_LENGTH() { return TRIP_FIELDS.length; }

  /* Active Trip Workspace */
  function renderTripWorkspace() {
    const trip = getActiveTrip();
    const app = document.getElementById("app");
    const welcome = document.getElementById("welcomeView");
    const activeView = document.getElementById("activeTripView");

    if (state.activeTab !== "trips" && window.innerWidth <= 820) {
      app.classList.remove("trip-open");
      return;
    }

    if (!trip) {
      welcome.classList.remove("hidden");
      activeView.classList.add("hidden");
      app.classList.remove("trip-open");
      return;
    }

    welcome.classList.add("hidden");
    activeView.classList.remove("hidden");
    app.classList.add("trip-open");

    updateHeaderOnly(trip);
    document.getElementById("chatCountBadge").textContent = (trip.messages || []).filter(m => !m.deleted).length;

    renderNotepad(trip);
    renderChat(trip);
    renderInfoDrawer();
  }

  function renderNotepad(trip) {
    const panel = document.getElementById("notepadPanel");
    const filled = countFilled(trip.details);
    const remaining = TRIP_FIELDS.length - filled;

    panel.innerHTML = `
      <div class="notepad-card">
        <div class="notepad-card-head">
          <div>
            <h3>📝 ${esc(trip.name)} — Mandatory Trip Details</h3>
            <div class="notepad-meta-sub">All ${TRIP_FIELDS.length} fields must be filled by someone on the team. Balance auto-calculates from Total hire, Advance &amp; Mamul.</div>
          </div>
          <span class="status-badge ${remaining === 0 ? "ok" : "warn"}" id="cardStatusBadge">
            ${remaining === 0 ? `✓ Complete (${TRIP_FIELDS.length}/${TRIP_FIELDS.length})` : `${remaining} remaining`}
          </span>
        </div>
        <div class="notepad-list" id="notepadFieldsList">
          ${TRIP_FIELDS.map(f => {
            const val = trip.details[f.key] || "";
            const hasVal = String(val).trim().length > 0;
            if (f.type === "select") {
              return `
                <div class="notepad-row">
                  <label class="notepad-label">
                    <span>${esc(f.label)}</span>
                    <span class="req-star" title="Mandatory field">*</span>
                  </label>
                  <div class="notepad-input-wrap">
                    <div class="pay-toggle-group">
                      <button type="button" class="pay-option-btn ${val === "Paid" ? "active-paid" : ""}" data-pay-opt="Paid">Paid</button>
                      <button type="button" class="pay-option-btn ${val === "To Pay" ? "active-topay" : ""}" data-pay-opt="To Pay">To Pay</button>
                    </div>
                    <span class="field-check ${hasVal ? "ok" : "miss"}" id="chk_${f.key}">${hasVal ? "✓" : "•"}</span>
                  </div>
                </div>
              `;
            }
            return `
              <div class="notepad-row">
                <label class="notepad-label" for="np_${f.key}">
                  <span>${esc(f.label)}</span>
                  <span class="req-star" title="Mandatory field">*</span>
                </label>
                <div class="notepad-input-wrap">
                  <input
                    id="np_${f.key}"
                    data-field-key="${f.key}"
                    class="notepad-input ${hasVal ? "filled" : "missing"} ${f.key === "balance" ? "balance-highlight" : ""}"
                    type="text"
                    value="${esc(val)}"
                    placeholder="${esc(f.placeholder)}"
                  />
                  <span class="field-check ${hasVal ? "ok" : "miss"}" id="chk_${f.key}">${hasVal ? "✓" : "•"}</span>
                </div>
              </div>
            `;
          }).join("")}
        </div>
        <div class="notepad-footer">
          <span class="last-edited" id="notepadLastEdited">
            ${trip.lastEditedBy ? `Last updated by <strong>${esc(trip.lastEditedBy)}</strong> at ${esc(trip.lastEditedAt)}` : "Not yet filled"}
          </span>
          <div style="display:flex; gap:8px;">
            <button class="btn btn-outline btn-sm" id="clearNotepadBtn">Clear</button>
            <button class="btn btn-primary btn-sm" id="saveNotepadBtn">Save Details</button>
          </div>
        </div>
      </div>
    `;

    panel.querySelectorAll("[data-field-key]").forEach(inp => {
      inp.addEventListener("input", () => {
        const key = inp.dataset.fieldKey;
        trip.details[key] = inp.value;
        const patch = { [key]: inp.value };

        if (["totalHire", "advance", "mamul"].includes(key)) {
          const th = parseNum(trip.details.totalHire);
          const balInp = document.getElementById("np_balance");
          const balChk = document.getElementById("chk_balance");
          if (th !== null) {
            const adv = parseNum(trip.details.advance) || 0;
            const mam = parseNum(trip.details.mamul) || 0;
            const bal = String(th - adv - mam);
            trip.details.balance = bal;
            patch.balance = bal;
            if (balInp) {
              balInp.value = bal;
              balInp.classList.add("filled");
              balInp.classList.remove("missing");
            }
            if (balChk) { balChk.textContent = "✓"; balChk.className = "field-check ok"; }
          } else {
            trip.details.balance = "";
            patch.balance = "";
            if (balInp) {
              balInp.value = "";
              balInp.classList.remove("filled");
              balInp.classList.add("missing");
            }
            if (balChk) { balChk.textContent = "•"; balChk.className = "field-check miss"; }
          }
        }

        const hasVal = inp.value.trim().length > 0;
        inp.classList.toggle("filled", hasVal);
        inp.classList.toggle("missing", !hasVal);
        const chk = document.getElementById(`chk_${key}`);
        if (chk) { chk.textContent = hasVal ? "✓" : "•"; chk.className = `field-check ${hasVal ? "ok" : "miss"}`; }

        trip.lastEditedBy = currentMemberName();
        trip.lastEditedAt = nowTime();
        syncTripBadgesAndSidebar(trip);
        document.getElementById("notepadLastEdited").innerHTML = `Last updated by <strong>${esc(trip.lastEditedBy)}</strong> at ${esc(trip.lastEditedAt)}`;
        queueDetailsPatch(trip, patch, false);
      });

      inp.addEventListener("blur", () => {
        if (pendingPatches.has(trip.id)) queueDetailsPatch(trip, {}, true);
      });
    });

    panel.querySelectorAll("[data-pay-opt]").forEach(btn => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.payOpt;
        trip.details.paymentType = val;
        trip.lastEditedBy = currentMemberName();
        trip.lastEditedAt = nowTime();

        panel.querySelectorAll("[data-pay-opt]").forEach(b => {
          b.classList.toggle("active-paid", b.dataset.payOpt === "Paid" && val === "Paid");
          b.classList.toggle("active-topay", b.dataset.payOpt === "To Pay" && val === "To Pay");
        });
        const chk = document.getElementById("chk_paymentType");
        if (chk) { chk.textContent = "✓"; chk.className = "field-check ok"; }
        syncTripBadgesAndSidebar(trip);
        document.getElementById("notepadLastEdited").innerHTML = `Last updated by <strong>${esc(trip.lastEditedBy)}</strong> at ${esc(trip.lastEditedAt)}`;
        queueDetailsPatch(trip, { paymentType: val }, true);
      });
    });

    document.getElementById("saveNotepadBtn").addEventListener("click", async () => {
      await queueDetailsPatch(trip, { ...trip.details }, true);
      syncTripBadgesAndSidebar(trip);
      const filledNow = countFilled(trip.details);
      if (filledNow < TRIP_FIELDS.length) {
        const firstEmpty = TRIP_FIELDS.find(f => !String(trip.details[f.key] || "").trim());
        if (firstEmpty) document.getElementById(`np_${firstEmpty.key}`)?.focus();
        showToast(`${TRIP_FIELDS.length - filledNow} mandatory field(s) still empty`);
      } else {
        showToast(`${trip.name} saved (${TRIP_FIELDS.length}/${TRIP_FIELDS.length} complete)`);
      }
    });

    document.getElementById("clearNotepadBtn").addEventListener("click", () => {
      openConfirmModal("Clear notepad fields?", `Clear all ${TRIP_FIELDS.length} details in ${trip.name}?`, "Clear", async () => {
        try {
          const res = await api(`/api/trips/${encodeURIComponent(trip.id)}/details`, {
            method: "PATCH",
            body: { clear: true }
          });
          trip.details = res.details;
          trip.lastEditedBy = res.lastEditedBy;
          trip.lastEditedAt = res.lastEditedAt;
          renderAll();
          showToast("Notepad cleared");
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  /* Chat & Media */
  function renderChat(trip) {
    const msgWrap = document.getElementById("messagesContainer");
    const myName = currentMemberName();
    const html = [
      `<div class="shared-note">👥 Shared updates for <strong>${esc(trip.name)}</strong> · Synced live across team</div>`
    ];
    (trip.messages || []).forEach(m => {
      const isMe = m.sender === myName;
      let body = "";
      if (m.deleted) {
        body = `<span>⊘ Message deleted</span>`;
      } else if (editingMsgId === m.id) {
        body = `
          <div class="inline-edit-wrap">
            <textarea id="inlineEditTextarea">${esc(m.text)}</textarea>
            <div class="inline-edit-actions">
              <button class="btn btn-ghost btn-sm" id="cancelInlineEditBtn">Cancel</button>
              <button class="btn btn-primary btn-sm" id="saveInlineEditBtn">Save edit</button>
            </div>
          </div>`;
      } else {
        body = `<div class="msg-sender" style="color:${esc(m.senderColor || memberColor(m.sender))}">${esc(m.sender)}</div>`;
        if (m.type === "image") {
          const url = safeUrl(m.src);
          if (url) body += `<a href="${esc(url)}" target="_blank" rel="noopener"><img class="msg-image" src="${esc(url)}" alt="Shared photo" loading="lazy" /></a>`;
          if (m.caption) body += `<span>${esc(m.caption)}</span>`;
        } else if (m.type === "video") {
          const url = safeUrl(m.src);
          if (url) body += `<video class="msg-video" src="${esc(url)}" controls preload="metadata"></video>`;
          if (m.caption) body += `<span>${esc(m.caption)}</span>`;
        } else if (m.type === "voice") {
          const isPlaying = playingVoiceId === m.id;
          const barArr = (Array.isArray(m.bars) && m.bars.length ? m.bars : [40,70,50,90,60,45,80,55,75,40,65,85,50,70,45,60]);
          const bars = barArr.map(h => `<span class="wave-bar" style="height:${Math.max(5, Math.round(h * 0.26))}px"></span>`).join("");
          const dur = Math.max(1, Number(m.duration || 0));
          body += `
            <div class="voice-bubble" data-voice-id="${esc(m.id)}">
              <button class="voice-play-btn" data-play-voice="${esc(m.id)}" aria-label="Play voice note">
                ${isPlaying
                  ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
                  : `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`}
              </button>
              <div style="flex:1; min-width:0;">
                <div class="voice-wave">${bars}</div>
                <div class="voice-dur">${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, "0")}</div>
              </div>
            </div>`;
        } else {
          body += `<span>${esc(m.text)}</span>`;
        }
      }

      const canEdit = !m.deleted && editingMsgId !== m.id && (!m.type || m.type === "text");
      const actions = (m.deleted || editingMsgId === m.id) ? "" : `
        <div class="msg-actions">
          ${canEdit ? `<button class="msg-act-btn edit-pill" data-edit-msg="${esc(m.id)}">✎ Edit</button>` : ""}
          <button class="msg-act-btn" data-delete-msg="${esc(m.id)}" style="color:var(--danger)">🗑</button>
        </div>`;

      html.push(`
        <div class="msg-row ${isMe ? "out" : "in"}">
          ${actions}
          <div class="bubble ${m.deleted ? "deleted" : ""}">
            ${body}
            ${editingMsgId === m.id ? "" : `<span class="msg-meta">${m.editedBy ? `<span class="edited-tag">(edited by ${esc(m.editedBy)})</span>` : ""}<span>${esc(m.time)}</span></span>`}
          </div>
        </div>
      `);
    });
    msgWrap.innerHTML = html.join("");

    if (editingMsgId) {
      const ta = document.getElementById("inlineEditTextarea");
      if (ta) ta.focus();
      document.getElementById("cancelInlineEditBtn")?.addEventListener("click", () => { editingMsgId = null; renderChat(trip); });
      document.getElementById("saveInlineEditBtn")?.addEventListener("click", async () => {
        const val = ta.value.trim();
        if (!val) return;
        const msgId = editingMsgId;
        editingMsgId = null;
        try {
          const res = await api(`/api/messages/${encodeURIComponent(msgId)}`, { method: "PATCH", body: { text: val } });
          const idx = trip.messages.findIndex(x => x.id === msgId);
          if (idx !== -1) trip.messages[idx] = res.message;
        } catch (err) {
          showToast(err.message);
        }
        renderChat(trip);
      });
    }

    msgWrap.querySelectorAll("[data-edit-msg]").forEach(b => b.addEventListener("click", () => {
      editingMsgId = b.dataset.editMsg;
      renderChat(trip);
    }));
    msgWrap.querySelectorAll("[data-delete-msg]").forEach(b => b.addEventListener("click", async () => {
      const msgId = b.dataset.deleteMsg;
      try {
        const res = await api(`/api/messages/${encodeURIComponent(msgId)}`, { method: "DELETE" });
        const idx = trip.messages.findIndex(x => x.id === msgId);
        if (idx !== -1) trip.messages[idx] = res.message;
        renderTripWorkspace();
      } catch (err) {
        showToast(err.message);
      }
    }));
    msgWrap.querySelectorAll("[data-play-voice]").forEach(btn => {
      btn.addEventListener("click", () => togglePlayVoice(btn.dataset.playVoice));
    });
  }

  function stopVoicePlayback() {
    clearInterval(playingTimer);
    if (activeAudio) {
      try { activeAudio.pause(); } catch (e) {}
      activeAudio = null;
    }
    playingVoiceId = null;
  }

  function togglePlayVoice(msgId) {
    const trip = getActiveTrip();
    if (!trip) return;
    if (playingVoiceId === msgId) {
      stopVoicePlayback();
      renderChat(trip);
      return;
    }
    const msg = (trip.messages || []).find(m => m.id === msgId);
    if (!msg || !msg.src) return showToast("Audio unavailable for this note");

    stopVoicePlayback();
    playingVoiceId = msgId;
    renderChat(trip);

    const audio = new Audio(safeUrl(msg.src));
    activeAudio = audio;
    audio.addEventListener("timeupdate", () => {
      if (!audio.duration) return;
      const pct = audio.currentTime / audio.duration;
      const bars = document.querySelectorAll(`[data-voice-id="${CSS.escape(msgId)}"] .wave-bar`);
      const lit = Math.ceil(pct * bars.length);
      bars.forEach((b, i) => b.classList.toggle("played", i < lit));
    });
    audio.addEventListener("ended", () => {
      stopVoicePlayback();
      renderChat(trip);
    });
    audio.addEventListener("error", () => {
      stopVoicePlayback();
      renderChat(trip);
      showToast("Could not play audio on this browser");
    });
    audio.play().catch(() => {
      stopVoicePlayback();
      renderChat(trip);
      showToast("Tap again to play audio");
    });
  }

  function updateComposerButton() {
    const val = document.getElementById("messageInput").value.trim();
    const showSend = val.length > 0 || Boolean(mediaRecorder && mediaRecorder.state === "recording");
    document.getElementById("micIcon").classList.toggle("hidden", showSend);
    document.getElementById("sendIcon").classList.toggle("hidden", !showSend);
    document.getElementById("primaryActionBtn").title = showSend ? "Send message" : "Record voice note";
  }

  async function startRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      return showToast("Voice recording is not supported on this browser");
    }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      return showToast("Microphone access denied");
    }

    const mimeOptions = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
    const mimeType = mimeOptions.find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || "";
    mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
    audioChunks = [];
    audioLevels = [];
    recordingSeconds = 0;
    recordingCancelled = false;

    mediaRecorder.addEventListener("dataavailable", (e) => {
      if (e.data && e.data.size > 0) audioChunks.push(e.data);
    });

    mediaRecorder.addEventListener("stop", async () => {
      const recMime = mediaRecorder.mimeType || mimeType || "audio/webm";
      const dur = Math.max(1, recordingSeconds);
      const chunks = audioChunks;
      const shouldSend = !recordingCancelled && chunks.length > 0;

      if (mediaStream) {
        mediaStream.getTracks().forEach(t => t.stop());
        mediaStream = null;
      }
      mediaRecorder = null;
      clearInterval(recordingInterval);
      recordingInterval = null;
      document.getElementById("composerInputWrap").classList.remove("hidden");
      document.getElementById("recordingBar").classList.add("hidden");
      updateComposerButton();

      if (shouldSend) {
        const trip = getActiveTrip();
        if (!trip) return;
        const ext = recMime.includes("mp4") ? "m4a" : (recMime.includes("ogg") ? "ogg" : "webm");
        const blob = new Blob(chunks, { type: recMime });
        const bars = Array.from({ length: 18 }, (_, i) => audioLevels[i % Math.max(1, audioLevels.length)] || (35 + Math.floor(Math.random() * 55)));
        await uploadMediaFile(trip, new File([blob], `voice-${Date.now()}.${ext}`, { type: recMime }), {
          kind: "voice",
          duration: dur,
          bars
        });
      }
    });

    mediaRecorder.start();
    document.getElementById("composerInputWrap").classList.add("hidden");
    document.getElementById("recordingBar").classList.remove("hidden");
    document.getElementById("recordingTimer").textContent = "0:00";
    recordingInterval = setInterval(() => {
      recordingSeconds++;
      audioLevels.push(32 + Math.floor(Math.random() * 62));
      document.getElementById("recordingTimer").textContent = `${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, "0")}`;
    }, 1000);
    updateComposerButton();
  }

  function stopRecording(send) {
    recordingCancelled = !send;
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    } else {
      clearInterval(recordingInterval);
      recordingInterval = null;
      if (mediaStream) {
        mediaStream.getTracks().forEach(t => t.stop());
        mediaStream = null;
      }
      document.getElementById("composerInputWrap").classList.remove("hidden");
      document.getElementById("recordingBar").classList.add("hidden");
      updateComposerButton();
    }
  }

  async function uploadMediaFile(trip, file, extra = {}) {
    const bar = document.getElementById("uploadProgressBar");
    bar.textContent = `Uploading ${extra.kind === "voice" ? "voice note" : file.name}...`;
    bar.classList.remove("hidden");
    try {
      const fd = new FormData();
      fd.append("file", file);
      if (extra.kind) fd.append("kind", extra.kind);
      if (extra.duration) fd.append("duration", String(extra.duration));
      if (extra.bars) fd.append("bars", JSON.stringify(extra.bars));
      if (!extra.kind) fd.append("caption", file.name);

      const res = await api(`/api/trips/${encodeURIComponent(trip.id)}/media`, {
        method: "POST",
        body: fd
      });
      if (!trip.messages.some(m => m.id === res.message.id)) {
        trip.messages.push(res.message);
      }
      renderTripWorkspace();
      const sc = document.getElementById("unifiedScroll");
      if (sc) sc.scrollTop = sc.scrollHeight;
    } catch (err) {
      showToast("Upload failed: " + err.message);
    } finally {
      bar.classList.add("hidden");
    }
  }

  /* Info Drawer */
  function renderInfoDrawer() {
    const drawer = document.getElementById("infoDrawer");
    const trip = getActiveTrip();
    if (!infoDrawerOpen || !trip) return drawer.classList.add("hidden");
    drawer.classList.remove("hidden");
    drawer.innerHTML = `
      <div class="drawer-header">
        <button class="icon-btn" id="closeDrawerBtn" aria-label="Close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
        <span>Trip Info</span>
      </div>
      <div class="drawer-section">
        <div class="field">
          <label>Trip name</label>
          <input type="text" id="editTripNameInp" value="${esc(trip.name)}" />
        </div>
        <div class="field">
          <label>Trip date</label>
          <input type="date" id="editTripDateInp" value="${esc(trip.dateKey)}" />
        </div>
        <button class="btn btn-primary btn-full" id="saveTripMetaBtn">Save changes</button>
      </div>
      <div class="drawer-section">
        <button class="drawer-action danger" id="deleteTripBtn"><span>Delete ${esc(trip.name)}</span></button>
      </div>
    `;
    document.getElementById("closeDrawerBtn").addEventListener("click", () => { infoDrawerOpen = false; renderInfoDrawer(); });
    document.getElementById("saveTripMetaBtn").addEventListener("click", async () => {
      const name = document.getElementById("editTripNameInp").value.trim();
      const dateKey = document.getElementById("editTripDateInp").value;
      if (!name) return showToast("Trip name cannot be empty");
      try {
        const res = await api(`/api/trips/${encodeURIComponent(trip.id)}/meta`, {
          method: "PATCH",
          body: { name, dateKey }
        });
        const idx = state.trips.findIndex(t => t.id === trip.id);
        if (idx !== -1) state.trips[idx] = res.trip;
        if (dateKey) state.selectedDateKey = dateKey;
        renderAll();
        showToast("Trip updated");
      } catch (err) {
        showToast(err.message);
      }
    });
    document.getElementById("deleteTripBtn").addEventListener("click", () => {
      openConfirmModal("Delete trip?", `Remove ${trip.name} and its notepad details for the whole team?`, "Delete", async () => {
        try {
          await api(`/api/trips/${encodeURIComponent(trip.id)}`, { method: "DELETE" });
          state.trips = state.trips.filter(t => t.id !== trip.id);
          const sameDate = state.trips.filter(t => t.dateKey === activeDateKey());
          state.activeTripId = sameDate[0] ? sameDate[0].id : null;
          infoDrawerOpen = false;
          renderAll();
          showToast("Trip deleted");
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  function copyTripDetails() {
    const trip = getActiveTrip();
    if (!trip) return;
    const lines = [
      `${trip.name} (${formatDateHeading(trip.dateKey)})`,
      ...TRIP_FIELDS.map(f => `${f.label} ${trip.details[f.key] || ""}`)
    ];
    const text = lines.join("\n");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast("Trip details copied!")).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }
  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); showToast("Trip details copied!"); } catch (e) { showToast("Could not copy"); }
    document.body.removeChild(ta);
  }

  /* History Page */
  function openHistoryPage() {
    const root = document.getElementById("historyPageRoot");
    root.classList.remove("hidden");
    renderHistoryPage();
  }
  function closeHistoryPage() {
    const root = document.getElementById("historyPageRoot");
    root.classList.add("hidden");
    root.innerHTML = "";
  }
  function renderHistoryPage() {
    const root = document.getElementById("historyPageRoot");
    const selDate = state.historyDateKey || offsetDateKey(0);
    const matches = state.trips.filter(t => t.dateKey === selDate);
    const yest = offsetDateKey(-1);
    const today = offsetDateKey(0);

    root.innerHTML = `
      <div class="history-page">
        <header class="history-page-header">
          <button class="icon-btn" id="closeHistoryPageBtn" aria-label="Back">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
          </button>
          <h2>History</h2>
        </header>
        <div class="history-page-toolbar">
          <button class="btn ${selDate === yest ? "btn-primary" : "btn-outline"} btn-sm" data-hp-date="${yest}">Yesterday</button>
          <button class="btn ${selDate === today ? "btn-primary" : "btn-outline"} btn-sm" data-hp-date="${today}">Today</button>
          <button class="btn btn-outline btn-sm" id="hpOpenCalBtn">📅 ${esc(formatShortDate(selDate))}</button>
        </div>
        <div class="history-page-body">
          <div class="history-page-inner">
            <div style="font-size:13px; color:var(--text-secondary); margin-bottom:4px;">
              <strong>${matches.length}</strong> trip${matches.length === 1 ? "" : "s"} on <strong>${esc(formatDateHeading(selDate))}</strong>
            </div>
            ${matches.length ? matches.map(t => {
              const filled = countFilled(t.details);
              const msgCount = (t.messages || []).filter(m => !m.deleted).length;
              const shortNum = t.name.replace(/[^\d]/g, "") || t.name.slice(0, 2).toUpperCase();
              const sub = (t.details.from && t.details.to)
                ? `${t.details.from} → ${t.details.to}`
                : (t.details.consignor || t.details.vehicleNo || "Tap to open & edit notepad");
              return `
                <button type="button" class="history-list-item" data-hp-trip="${esc(t.id)}">
                  <div class="avatar" style="background:${esc(t.color)}">T${esc(shortNum)}</div>
                  <div style="flex:1; min-width:0;">
                    <div style="font-size:15.5px; font-weight:700; color:var(--text-primary); margin-bottom:2px;">${esc(t.name)}</div>
                    <div style="font-size:13px; color:var(--text-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(sub)} · ${msgCount} message${msgCount === 1 ? "" : "s"}</div>
                  </div>
                  <span class="status-badge ${filled === TRIP_FIELDS.length ? "ok" : "warn"}">${filled}/${TRIP_FIELDS.length}</span>
                  <span style="color:var(--text-muted); font-size:18px;">›</span>
                </button>
              `;
            }).join("") : `
              <div style="background:var(--bg-panel); border:1px dashed var(--border); border-radius:12px; padding:32px 20px; text-align:center; color:var(--text-muted); font-size:14px;">
                No trips found on ${esc(formatDateHeading(selDate))}.
              </div>
            `}
          </div>
        </div>
      </div>
    `;

    document.getElementById("closeHistoryPageBtn").addEventListener("click", closeHistoryPage);
    root.querySelectorAll("[data-hp-date]").forEach(btn => {
      btn.addEventListener("click", () => { state.historyDateKey = btn.dataset.hpDate; renderHistoryPage(); });
    });
    document.getElementById("hpOpenCalBtn").addEventListener("click", () => {
      openDatePickerModal(selDate, (picked) => { state.historyDateKey = picked; renderHistoryPage(); });
    });
    root.querySelectorAll("[data-hp-trip]").forEach(btn => {
      btn.addEventListener("click", () => {
        const trip = state.trips.find(t => t.id === btn.dataset.hpTrip);
        if (!trip) return;
        state.selectedDateKey = trip.dateKey;
        state.activeTripId = trip.id;
        state.activeTab = "trips";
        closeHistoryPage();
        renderAll();
      });
    });
  }

  /* Modals */
  function openDatePickerModal(initialKey, onPickCallback) {
    const initDate = initialKey ? parseDateKey(initialKey) : new Date();
    let viewYear = initDate.getFullYear();
    let viewMonth = initDate.getMonth();
    const todayKey = offsetDateKey(0);
    const selKey = activeDateKey();

    function renderCalendar() {
      const monthDate = new Date(viewYear, viewMonth, 1);
      const monthName = monthDate.toLocaleDateString("en-IN", { month: "long", year: "numeric" });
      const startDay = monthDate.getDay();
      const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

      let cells = ["Su","Mo","Tu","We","Th","Fr","Sa"].map(d => `<div class="cal-dow">${d}</div>`).join("");
      for (let i = 0; i < startDay; i++) cells += `<div class="cal-day empty"></div>`;
      for (let day = 1; day <= daysInMonth; day++) {
        const key = `${viewYear}-${pad2(viewMonth + 1)}-${pad2(day)}`;
        const hasTrips = countTripsForDate(key) > 0;
        const cls = ["cal-day", key === todayKey ? "today" : "", key === selKey ? "selected" : "", hasTrips ? "has-trips" : ""].filter(Boolean).join(" ");
        cells += `<button type="button" class="${cls}" data-pick-day="${key}">${day}</button>`;
      }

      openModal(`
        <div class="cal-head">
          <button type="button" class="icon-btn" id="calPrevBtn" aria-label="Previous month">‹</button>
          <span class="cal-title">${esc(monthName)}</span>
          <button type="button" class="icon-btn" id="calNextBtn" aria-label="Next month">›</button>
        </div>
        <div class="cal-grid">${cells}</div>
        <div style="font-size:11.5px; color:var(--text-muted); margin-top:10px; text-align:center;">Green dot indicates dates with trips</div>
        <div class="modal-actions" style="justify-content:space-between;">
          <button type="button" class="btn btn-outline btn-sm" id="calJumpTodayBtn">Today</button>
          <button type="button" class="btn btn-ghost btn-sm" id="calCloseBtn">Close</button>
        </div>
      `);

      document.getElementById("calPrevBtn").addEventListener("click", () => { viewMonth--; if (viewMonth < 0) { viewMonth = 11; viewYear--; } renderCalendar(); });
      document.getElementById("calNextBtn").addEventListener("click", () => { viewMonth++; if (viewMonth > 11) { viewMonth = 0; viewYear++; } renderCalendar(); });
      document.getElementById("calJumpTodayBtn").addEventListener("click", () => selectDate(todayKey));
      document.getElementById("calCloseBtn").addEventListener("click", closeModal);
      document.querySelectorAll("[data-pick-day]").forEach(btn => btn.addEventListener("click", () => selectDate(btn.dataset.pickDay)));
    }

    function selectDate(key) {
      closeModal();
      if (typeof onPickCallback === "function") return onPickCallback(key);
      state.customDateKey = key;
      state.selectedDateKey = key;
      const matching = state.trips.filter(t => t.dateKey === key);
      state.activeTripId = matching[0] ? matching[0].id : null;
      editingMsgId = null;
      renderAll();
      showToast(`Selected ${formatDateHeading(key)}`);
    }

    renderCalendar();
  }

  function openModal(html) {
    const root = document.getElementById("modalRoot");
    root.classList.remove("hidden");
    root.innerHTML = `<div class="modal-backdrop" id="modalBackdrop"><div class="modal-card">${html}</div></div>`;
    document.getElementById("modalBackdrop").addEventListener("click", (e) => { if (e.target.id === "modalBackdrop") closeModal(); });
  }
  function closeModal() { const r = document.getElementById("modalRoot"); r.classList.add("hidden"); r.innerHTML = ""; }
  function openConfirmModal(title, desc, confirmLabel, onConfirm) {
    openModal(`
      <h3>${esc(title)}</h3>
      <p style="font-size:14px; color:var(--text-secondary); line-height:1.45;">${esc(desc)}</p>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="mCancel">Cancel</button>
        <button class="btn btn-danger" id="mConfirm">${esc(confirmLabel)}</button>
      </div>
    `);
    document.getElementById("mCancel").addEventListener("click", closeModal);
    document.getElementById("mConfirm").addEventListener("click", () => { closeModal(); onConfirm(); });
  }
  function openSwitchMemberModal() {
    const active = currentMemberName();
    openModal(`
      <h3>Switch active member</h3>
      <div class="member-chips">${state.teamMembers.map(m => `<button type="button" class="member-chip ${m.name === active ? "active" : ""}" data-sw="${esc(m.id)}">${esc(m.name)}${m.phone ? ` · ${esc(m.phone)}` : ""}</button>`).join("")}</div>
      <div class="modal-actions"><button class="btn btn-ghost" id="mCancel">Close</button></div>
    `);
    document.getElementById("mCancel").addEventListener("click", closeModal);
    document.querySelectorAll("[data-sw]").forEach(btn => {
      btn.addEventListener("click", async () => {
        try {
          const res = await api("/api/auth/switch", { method: "POST", body: { memberId: btn.dataset.sw } });
          state.currentMember = res.currentMember;
          uiPrefs.lastIdentifier = res.currentMember.name;
          saveUiPrefs();
          closeModal();
          renderAll();
          showToast(`Active member: ${res.currentMember.name}`);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  async function signOut() {
    stopVoicePlayback();
    try { await api("/api/auth/logout", { method: "POST" }); } catch (e) {}
    closeWebSocket();
    state.authenticated = false;
    state.currentMember = null;
    state.trips = [];
    state.teamMembers = [];
    state.notifications = [];
    state.activeTripId = null;
    infoDrawerOpen = false;
    ["sidebarList", "notepadPanel", "messagesContainer", "infoDrawer", "historyPageRoot"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = "";
    });
    const hn = document.getElementById("headerName");
    if (hn) hn.textContent = "";
    document.getElementById("lockCodeInput").value = "";
    renderAuthScreen();
  }

  function renderAll() {
    renderAuthScreen();
    if (!state.authenticated) return;
    renderSidebar();
    renderTripWorkspace();
  }

  function bindEvents() {
    // First-time workspace setup
    document.getElementById("setupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const workspaceName = document.getElementById("setupWorkspaceInput").value.trim() || "TeamHub";
      const name = document.getElementById("setupNameInput").value.trim();
      const phone = document.getElementById("setupPhoneInput").value.trim();
      const passcode = document.getElementById("setupPasscodeInput").value.trim();
      const confirm = document.getElementById("setupPasscodeConfirm").value.trim();
      const err = document.getElementById("setupError");

      if (!name) return (err.textContent = "Please enter your name.");
      if (passcode.length < 6) return (err.textContent = "Passcode must be at least 6 characters.");
      if (passcode !== confirm) return (err.textContent = "Passcodes do not match.");
      err.textContent = "";

      try {
        const res = await api("/api/auth/setup", {
          method: "POST",
          body: { workspaceName, name, phone, passcode }
        });
        uiPrefs.lastIdentifier = res.currentMember.name;
        saveUiPrefs();
        state.setupRequired = false;
        state.authenticated = true;
        state.workspaceName = res.workspaceName;
        state.currentMember = res.currentMember;
        await bootstrapWorkspace();
        connectWebSocket();
        showToast(`Welcome, ${res.currentMember.name}`);
      } catch (ex) {
        err.textContent = ex.message;
      }
    });

    // Normal team login
    document.getElementById("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const identifier = document.getElementById("lockNameInput").value.trim();
      const passcode = document.getElementById("lockCodeInput").value.trim();
      const err = document.getElementById("lockError");
      if (!identifier) return (err.textContent = "Enter your name or mobile number.");
      if (!passcode) return (err.textContent = "Enter the team passcode.");
      err.textContent = "";

      try {
        const res = await api("/api/auth/login", {
          method: "POST",
          body: { identifier, passcode }
        });
        uiPrefs.lastIdentifier = res.currentMember.name;
        saveUiPrefs();
        state.authenticated = true;
        state.currentMember = res.currentMember;
        document.getElementById("lockCodeInput").value = "";
        await bootstrapWorkspace();
        connectWebSocket();
        showToast(`Welcome, ${res.currentMember.name}`);
      } catch (ex) {
        err.textContent = ex.message;
      }
    });

    document.getElementById("lockNowBtn").addEventListener("click", signOut);
    document.getElementById("themeToggleBtn").addEventListener("click", toggleTheme);
    document.getElementById("instantNewTripBtn").addEventListener("click", createInstantTrip);
    document.getElementById("welcomeCreateBtn").addEventListener("click", createInstantTrip);

    document.querySelectorAll(".rail-btn[data-tab]").forEach(btn => {
      btn.addEventListener("click", () => { state.activeTab = btn.dataset.tab; renderAll(); });
    });

    document.getElementById("chatSearchInput").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderSidebar();
    });

    document.getElementById("mobileBackBtn").addEventListener("click", () => {
      document.getElementById("app").classList.remove("trip-open");
      state.activeTripId = null;
      infoDrawerOpen = false;
      renderInfoDrawer();
    });

    document.getElementById("tripHeaderInfoBtn").addEventListener("click", () => { infoDrawerOpen = !infoDrawerOpen; renderInfoDrawer(); });
    document.getElementById("editTripHeaderBtn").addEventListener("click", () => { infoDrawerOpen = true; renderInfoDrawer(); });
    document.getElementById("copyNotepadBtn").addEventListener("click", copyTripDetails);

    const sendChat = async () => {
      const trip = getActiveTrip();
      const inp = document.getElementById("messageInput");
      const text = inp.value.trim();
      if (!trip || !text) return;
      inp.value = "";
      updateComposerButton();
      try {
        const res = await api(`/api/trips/${encodeURIComponent(trip.id)}/messages`, {
          method: "POST",
          body: { text }
        });
        if (!trip.messages.some(m => m.id === res.message.id)) {
          trip.messages.push(res.message);
        }
        renderTripWorkspace();
        const sc = document.getElementById("unifiedScroll");
        if (sc) sc.scrollTop = sc.scrollHeight;
      } catch (err) {
        inp.value = text;
        updateComposerButton();
        showToast(err.message);
      }
    };

    document.getElementById("messageInput").addEventListener("input", updateComposerButton);
    document.getElementById("messageInput").addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });
    document.getElementById("primaryActionBtn").addEventListener("click", () => {
      if (mediaRecorder && mediaRecorder.state === "recording") return stopRecording(true);
      if (document.getElementById("messageInput").value.trim()) sendChat();
      else startRecording();
    });
    document.getElementById("cancelRecordBtn").addEventListener("click", () => stopRecording(false));

    document.getElementById("attachMediaBtn").addEventListener("click", () => {
      document.getElementById("mediaFileInput").click();
    });
    document.getElementById("mediaFileInput").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      const trip = getActiveTrip();
      e.target.value = "";
      if (!file || !trip) return;
      if (file.size > 25 * 1024 * 1024) return showToast("File must be under 25 MB");
      uploadMediaFile(trip, file);
    });

    // Re-sync when tab returns to foreground on mobile
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.authenticated) {
        bootstrapWorkspace().catch(() => {});
        connectWebSocket();
      }
    });
  }

  // Register PWA service worker
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  applyTheme();
  bindEvents();
  checkAuthAndBoot();
})();
