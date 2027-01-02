"use strict";
/* =====================================================================
   Warjish Phase 2 frontend
   ---------------------------------------------------------------------
   PREVIEW_MODE defaults ON in this delivered build.
   In preview mode NO POST is sent anywhere: auth, punch, joining-form
   and visitor-log calls are mocked with clear PREVIEW labelling, login
   accepts any 4 digits and the PIN is never stored or sent.
   Every POST in this file goes through postJSON(), which hard-throws
   while PREVIEW_MODE is on — that single guard is the safety switch.

   GO-LIVE SWITCH (one line): set PREVIEW_MODE = false below.
   Only do that in the published build after backend + dummy-member
   testing and Akshat's go-live approval. Real code paths below are
   exercised only when the flag is off.
   ===================================================================== */
const PREVIEW_MODE = false;
const APP_VERSION = "2.0.0" + (PREVIEW_MODE ? "-preview" : "");

/* Live endpoints, copied from the current live site source
   (~/workspace/warjish-site/repo/index.html). Names/data always come
   from the sheet CSV — never hard-code member names here. */
const SHEET_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQf8Ea63MIULuParVVm6Lc6b5PvzNfG0DlomMz8l2ynjiPiD4FzKq39DcAXezxREbuhBafjBNuaoZMb/pub?output=csv";
const MEME_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQf8Ea63MIULuParVVm6Lc6b5PvzNfG0DlomMz8l2ynjiPiD4FzKq39DcAXezxREbuhBafjBNuaoZMb/pub?gid=1450186895&single=true&output=csv";
const AUTH_URL = "https://script.google.com/macros/s/AKfycbyPlhGxzUW80lUPICZQeBkKzzlgGVhtj3Oorik4DnKP_wOsqf9kCq7l7RDkENUxcLKg/exec";
const LOGGER_URL = "https://script.google.com/macros/s/AKfycbzt-Of0uEhJ9CFUjwOMuTsOmSEmLAIWZ4efqOz22FrDkxVDyMbZpxl32qCCc-qwo-k/exec";
const PAYOUT_DATE_IST = { y: 2027, m: 2, d: 28 }; // 28 Feb 2027

/* ================= pure logic (unit-tested in tests/) ================= */

function parseCSVRow(row) {
  const result = [];
  let current = "", inQuotes = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '"') {
      if (inQuotes && row[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim()); current = "";
    } else current += ch;
  }
  result.push(current.trim());
  return result;
}

const normLabel = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");
const isJoiningFeeRow = (s) =>
  ["joiningfee", "joiningfees", "entryfee", "entryfees"].includes(normLabel(s));
const isSickLeaveRow = (s) =>
  ["sickleavefines", "sickleavefine", "medicalfund", "medicalfundreceived",
   "medicalfine", "medicalfines", "medicalfees", "medicalleavefines"].includes(normLabel(s));

/* Sheet layout (as live site): col0 name/label, col1 missed days,
   col2 fines paid (₹), col3 Done Today. Joining Fees / Sick Leave
   Fines are label rows counted into the fund, not members. */
function parseSheetCSV(csvText) {
  const members = [];
  let joiningFees = 0, sickLeaveFines = 0;
  String(csvText || "").trim().split(/\r?\n/).slice(1).forEach((line, i) => {
    if (!line.trim()) return;
    const cols = parseCSVRow(line);
    const name = (cols[0] || "").trim();
    if (!name || name.toLowerCase() === "total") return;
    const amount = parseFloat((cols[2] || "0").replace(/[₹,\s]/g, "")) || 0;
    if (isJoiningFeeRow(name)) { joiningFees += amount; return; }
    if (isSickLeaveRow(name)) { sickLeaveFines += amount; return; }
    members.push({
      id: i + 1,
      name,
      misses: parseInt((cols[1] || "0").replace(/,/g, ""), 10) || 0,
      fundBalance: amount,
      doneToday: /^(true|yes|done|✓|✔)$/i.test((cols[3] || "").trim()),
    });
  });
  const fines = members.reduce((a, m) => a + m.fundBalance, 0);
  return { members, joiningFees, sickLeaveFines, fines,
           totalFund: fines + joiningFees + sickLeaveFines };
}

/* Top-5 payout: five slots of 20% each, allocated in ascending missed
   days. A tie group straddling the slot boundary splits the remaining
   slots equally. Each share is rounded DOWN to the nearest rupee; the
   residue (fund minus paid out) carries forward to the next cycle.
   Hawaldar: ALL members tied at the bottom on MISSED DAYS ONLY —
   fines paid never break the tie. No Hawaldar if nobody has missed. */
function computeRankedPayouts(members, totalFund) {
  const sorted = [...members].sort((a, b) =>
    a.misses - b.misses || a.fundBalance - b.fundBalance || a.id - b.id);
  const n = sorted.length;
  const SLOT_PCT = 20, TOTAL_SLOTS = 5;
  const shares = new Array(n).fill(null);
  let i = 0, slotsLeft = TOTAL_SLOTS;
  while (i < n && slotsLeft > 0) {
    let j = i;
    while (j + 1 < n && sorted[j + 1].misses === sorted[i].misses) j++;
    const groupSize = j - i + 1;
    const allocated = Math.min(groupSize, slotsLeft);
    const eachPct = (allocated * SLOT_PCT) / groupSize;
    for (let k = i; k <= j; k++) shares[k] = { pct: eachPct, tied: groupSize > slotsLeft };
    slotsLeft -= allocated;
    i = j + 1;
  }
  const maxMisses = n ? Math.max(...sorted.map((m) => m.misses)) : 0;
  const ranked = sorted.map((m, idx) => {
    const s = shares[idx] || { pct: 0, tied: false };
    return {
      ...m,
      rank: idx + 1,
      sharePct: s.pct,
      isTiedSplit: s.tied,
      payoutAmount: Math.floor((totalFund * s.pct) / 100),
      isHawaldar: maxMisses > 0 && m.misses === maxMisses,
    };
  });
  const paidOut = ranked.reduce((a, m) => a + m.payoutAmount, 0);
  return { ranked, paidOut, residue: totalFund - paidOut };
}

/* istDate: a Date whose local fields read as IST wall-clock (see istNow). */
function cutoffState(istDate) {
  if (istDate.getDay() === 0) return { state: "sunday", msLeft: null };
  const cut = new Date(istDate); cut.setHours(20, 30, 0, 0);
  const diff = cut - istDate;
  if (diff <= 0) return { state: "passed", msLeft: 0 };
  return { state: "open", msLeft: diff };
}

function daysToPayout(istDate) {
  const end = Date.UTC(PAYOUT_DATE_IST.y, PAYOUT_DATE_IST.m - 1, PAYOUT_DATE_IST.d);
  const today = Date.UTC(istDate.getFullYear(), istDate.getMonth(), istDate.getDate());
  return Math.max(0, Math.round((end - today) / 864e5));
}

function buildWhatsAppText(ranked, fund, daysLeft) {
  const inr = (v) => "₹" + Math.round(v).toLocaleString("en-IN");
  let msg = "*🏆 WARJISH LIVE STANDINGS 🏆*\n";
  msg += `⏳ *Distribution Countdown:* ${daysLeft} days left (28 Feb 2027)\n`;
  msg += `💰 *Total Warjish Fund:* ${inr(fund.totalFund)} (Fines: ${inr(fund.fines)} + Joining Fees: ${inr(fund.joiningFees)} + Sick Leave Fines: ${inr(fund.sickLeaveFines)})\n\n`;
  ranked.forEach((m) => {
    const badge = m.isHawaldar ? "🚨" : (m.sharePct > 0 ? "🥇" : "💀");
    const suffix = m.isHawaldar
      ? " *[HAWALDAR ALERT]*"
      : (m.sharePct > 0 ? ` *(Est. Payout: ${inr(m.payoutAmount)} / ${formatPct(m.sharePct)})*` : "");
    msg += `${m.rank}. ${badge} *${m.name}*${suffix}: ${m.misses} missed ${m.misses === 1 ? "day" : "days"} (Paid: ${inr(m.fundBalance)})\n`;
  });
  return msg;
}

function formatPct(pct) {
  return Number.isInteger(pct) ? pct + "%" : pct.toFixed(1) + "%";
}

/* Upload queue core (storage + sender injected, so it is testable).
   A failed punch stays queued with its photo; retry reuses the same
   idempotency key, so a retry after a lost response cannot double-log
   server-side. Success (sender resolves) is the only removal path. */
function createUploadQueue(store, send) {
  return {
    async enqueue(item) {
      const items = await store.all();
      if (items.some((x) => x.idempotencyKey === item.idempotencyKey)) return items;
      const entry = { attempts: 0, lastError: "", createdAt: Date.now(), ...item };
      await store.put(entry);
      return store.all();
    },
    async list() { return store.all(); },
    async retryOne(idempotencyKey) {
      const items = await store.all();
      const item = items.find((x) => x.idempotencyKey === idempotencyKey);
      if (!item) return { ok: false, error: "Not in queue", items };
      try {
        const receipt = await send(item);
        await store.remove(idempotencyKey);
        return { ok: true, receipt, items: await store.all() };
      } catch (err) {
        item.attempts += 1;
        item.lastError = (err && err.message) || String(err);
        await store.put(item);
        return { ok: false, error: item.lastError, items: await store.all() };
      }
    },
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { PREVIEW_MODE, parseCSVRow, parseSheetCSV, computeRankedPayouts,
    cutoffState, daysToPayout, buildWhatsAppText, formatPct, createUploadQueue };
}

/* ================= browser app ================= */
if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const inr = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  let members = [], fund = { fines: 0, joiningFees: 0, sickLeaveFines: 0, totalFund: 0 };
  let ranked = [], residue = 0, lastSyncedAt = null;
  let todayTimes = {};          // name -> {done, checkinTime, checkoutTime} from today-state
  let previewMember = "";       // preview login lives in memory only
  let pinSetMode = false;
  let previewCheckedIn = false; // preview-only mock state
  let captchaAnswer = 0;

  const istNow = () => new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const todayISTKey = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const istTime = (d) => (d || new Date()).toLocaleTimeString("en-IN",
    { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" });

  /* ---------- network: the single POST guard ---------- */
  function fetchWithTimeout(url, options, timeoutMs) {
    const controller = ("AbortController" in window) ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs || 15000) : null;
    const opts = Object.assign({}, options || {});
    if (controller) opts.signal = controller.signal;
    return fetch(url, opts).finally(() => { if (timer) clearTimeout(timer); });
  }
  async function fetchText(url) {
    const r = await fetchWithTimeout(url, { cache: "no-store" }, 15000);
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.text();
  }
  /* THE guard: every POST (auth / punch / application / visitor log)
     funnels through here and is refused in preview mode. */
  function postJSON(url, payload, timeoutMs, extraOpts) {
    if (PREVIEW_MODE) {
      return Promise.reject(new Error("PREVIEW_MODE: POST blocked, nothing was sent."));
    }
    return fetchWithTimeout(url, Object.assign({
      method: "POST",
      mode: "cors",
      redirect: "follow",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    }, extraOpts || {}), timeoutMs || 60000);
  }
  function authRequest(payload) {
    return postJSON(AUTH_URL, payload, 15000).then((r) => r.json());
  }
  /* Confirmed upload: Apps Script always returns HTTP 200, so success
     is only the explicit ok/status in the JSON body. */
  async function postConfirmed(payload, timeoutMs) {
    const res = await postJSON(LOGGER_URL, payload, timeoutMs || 60000);
    let body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    if (!body || !(body.status === "ok" || body.ok === true)) {
      throw new Error((body && (body.error || body.message)) ||
        "Server did not confirm the submission.");
    }
    return body;
  }
  function sendVisitorLog(member) {
    if (PREVIEW_MODE) return; // visitor log is a POST — never in preview
    postJSON(LOGGER_URL, {
      member: member || "Guest",
      utm_source: new URLSearchParams(location.search).get("utm_source") || "direct",
      utm_medium: new URLSearchParams(location.search).get("utm_medium") || "none",
      device: /Mobi|Android|iPhone|iPod/i.test(navigator.userAgent) ? "Mobile" : "Desktop",
      platform: /iPhone|iPad|iPod/i.test(navigator.userAgent) ? "iOS"
        : /Android/i.test(navigator.userAgent) ? "Android" : "Other",
      screen: window.screen.width + "x" + window.screen.height,
      referrer: document.referrer || "Direct",
    }, 10000, { mode: "no-cors", keepalive: true }).catch(() => {});
  }

  /* ---------- auth state ---------- */
  /* A real session token only. Older builds stored the placeholder
     "1" when the login response had no token field; that passed the
     logged-in check (Namaste bar, punch buttons unlocked) but every
     punch was rejected by the server as "Session expired", with no
     path back to login. Treat placeholder/short tokens as logged out. */
  function isRealToken(t) {
    return typeof t === "string" && t.length >= 8 && t !== "1";
  }
  function getAuthMember() {
    if (PREVIEW_MODE) return previewMember;
    try {
      const m = localStorage.getItem("warjish_auth_member") || "";
      const t = localStorage.getItem("warjish_auth_token") || "";
      if (m && !isRealToken(t)) {
        /* Stale placeholder session: clear it so the full login
           dialog expands and a fresh PIN login stores a real token. */
        localStorage.removeItem("warjish_auth_member");
        localStorage.removeItem("warjish_auth_token");
        return "";
      }
      return (m && t) ? m : "";
    } catch (e) { return ""; }
  }
  function getAuthToken() {
    try {
      const t = localStorage.getItem("warjish_auth_token") || "";
      return isRealToken(t) ? t : "";
    } catch (e) { return ""; }
  }
  function saveAuth(res) {
    const token = (res && (res.token || res.authToken || res.sessionToken)) || "";
    if (!res || !res.name || !isRealToken(token)) return false;
    try {
      localStorage.setItem("warjish_auth_member", res.name);
      localStorage.setItem("warjish_auth_token", token);
      localStorage.setItem("warjish_member_name", res.name);
    } catch (e) { return false; }
    pinSetMode = false;
    return true;
  }
  const isSessionExpired = (err) =>
    /session expired/i.test(String((err && err.message) || err || ""));
  function clearAuth() {
    previewMember = ""; previewCheckedIn = false; pinSetMode = false;
    try {
      localStorage.removeItem("warjish_auth_member");
      localStorage.removeItem("warjish_auth_token");
      localStorage.removeItem("warjish_member_name");
    } catch (e) {}
  }

  /* ---------- anthem (opt-in, remembered choice) ---------- */
  const anthem = $("anthem");
  const getAnthemPref = () => { try { return localStorage.getItem("warjish_anthem_pref") || ""; } catch (e) { return ""; } };
  const setAnthemPref = (v) => { try { localStorage.setItem("warjish_anthem_pref", v); } catch (e) {} };
  function syncAnthemBtn() {
    $("anthemBtn").textContent = (!anthem.paused && !anthem.ended) ? "⏸ Pause Anthem" : "▶ Play Anthem";
  }
  /* First entry (login / guest continue) plays unless the member has
     previously chosen Pause. No autoplay on page load. */
  function anthemOnEntry() {
    if (getAnthemPref() === "off") return;
    anthem.play().then(syncAnthemBtn).catch(syncAnthemBtn);
  }
  $("anthemBtn").addEventListener("click", () => {
    if (anthem.paused || anthem.ended) {
      if (anthem.ended) anthem.currentTime = 0;
      setAnthemPref("on");
      anthem.play().then(syncAnthemBtn).catch(() => {
        $("anthemNote").textContent = "⚠️ Audio unavailable right now.";
        syncAnthemBtn();
      });
    } else {
      setAnthemPref("off");
      anthem.pause(); syncAnthemBtn();
    }
  });
  anthem.addEventListener("ended", syncAnthemBtn);
  anthem.addEventListener("pause", syncAnthemBtn);
  anthem.addEventListener("play", syncAnthemBtn);
  function pauseAnthemForMeme() { // does not change the remembered choice
    if (!anthem.paused) { anthem.pause(); syncAnthemBtn(); }
  }

  /* ---------- bottom nav ---------- */
  document.querySelectorAll("nav button").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("active", x === b));
      document.querySelectorAll(".view").forEach((v) =>
        v.classList.toggle("active", v.id === "view-" + b.dataset.view));
      window.scrollTo(0, 0);
    });
  });

  /* ---------- countdown / fund strip ---------- */
  function tickCountdown() {
    const now = istNow(), s = cutoffState(now), el = $("countdown");
    if (s.state === "sunday") el.textContent = "Sunday — rest day. Kal Monday se phir shuru! 💤";
    else if (s.state === "passed") el.textContent = "Aaj ka 8:30 PM IST cut-off nikal gaya ⏰";
    else {
      const h = Math.floor(s.msLeft / 3.6e6),
            m = Math.floor((s.msLeft % 3.6e6) / 6e4),
            sec = Math.floor((s.msLeft % 6e4) / 1e3);
      el.innerHTML = `Gym cut-off 8:30 PM IST mein <b>${h}h ${String(m).padStart(2, "0")}m ${String(sec).padStart(2, "0")}s</b> bache hain`;
    }
    $("daysLeft").textContent = daysToPayout(now);
  }
  setInterval(tickCountdown, 1000);

  /* ---------- rendering ---------- */
  function memberDone(m) {
    const t = todayTimes[m.name];
    return m.doneToday || !!(t && t.done);
  }
  function renderToday() {
    const done = members.filter(memberDone), pend = members.filter((m) => !memberDone(m));
    $("todayBoard").innerHTML =
      `<div class="muted" style="margin-bottom:6px">✅ Done ${done.length}/${members.length} · ⏳ Pending ${pend.length}</div>` +
      [...done, ...pend].map((m) => {
        const t = todayTimes[m.name] || {};
        const times = [t.checkinTime ? "In " + esc(t.checkinTime) : "",
                       t.checkoutTime ? "Out " + esc(t.checkoutTime) : ""]
                      .filter(Boolean).join(" · ");
        return `<div class="row"><span class="name">${esc(m.name)}` +
          (times ? `<div class="sub">${times}</div>` : "") +
          `</span><span class="pill ${memberDone(m) ? "done" : "pending"}">` +
          `${memberDone(m) ? "DONE ✓" : "PENDING"}</span></div>`;
      }).join("");
    $("fundTotal").textContent = inr(fund.totalFund);
  }
  function renderStandings() {
    $("standings").innerHTML = ranked.map((m) => {
      const tag = m.isHawaldar
        ? '<span class="pill haw">🚨 HAWALDAR ALERT</span>'
        : (m.sharePct > 0
            ? `<span class="pill top">${m.isTiedSplit ? "TIED" : "TOP 5"} ${formatPct(m.sharePct)}</span>` : "");
      return `<div class="row"><span class="rank">${m.rank}</span>` +
        `<span class="name">${esc(m.name)} ${tag}` +
        `<div class="sub">est. payout <strong style="color:${m.sharePct > 0 ? "var(--green)" : "var(--muted)"}">${inr(m.payoutAmount)}</strong> · fines paid ${inr(m.fundBalance)}</div></span>` +
        `<span class="num"><strong>${m.misses}</strong>` +
        `<div class="sub">missed ${m.misses === 1 ? "day" : "days"}</div></span></div>`;
    }).join("");
    $("residueLine").textContent = residue > 0
      ? `Rounding residue ${inr(residue)} carries forward to the next cycle fund (shares rounded down to the nearest rupee).`
      : "";
    $("fundComp").innerHTML =
      [["Fines & Penalties", fund.fines], ["Joining Fees", fund.joiningFees],
       ["Sick Leave Fines", fund.sickLeaveFines], ["Total Warjish Fund", fund.totalFund]]
      .map(([k, v]) => `<div class="row"><span class="name">${k}</span><strong>${inr(v)}</strong></div>`).join("");
  }
  function renderSync() {
    if (!lastSyncedAt) return;
    const t = istTime(lastSyncedAt) + " IST";
    $("syncLine1").textContent = "Last synced " + t + " · live sheet data" +
      (PREVIEW_MODE ? " · punch times preview mein nahi aate" : "");
    $("syncLine2").textContent = "Last synced " + t + " · " + members.length + " Warjishers";
  }
  function populateMemberSelect() {
    const sel = $("memberSelect"), current = sel.value, auth = getAuthMember();
    sel.innerHTML = '<option value="">Guest / Non-member</option>' +
      [...members].sort((a, b) => a.name.localeCompare(b.name))
        .map((m) => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join("");
    if (auth && members.some((m) => m.name === auth)) sel.value = auth;
    else if (current && members.some((m) => m.name === current)) sel.value = current;
    onIdentityChange();
  }

  /* ---------- data loading (read-only GETs) ---------- */
  async function loadTodayTimes() {
    todayTimes = {};
    if (PREVIEW_MODE) return; // logger not contacted at all in preview
    try {
      const r = await fetchWithTimeout(LOGGER_URL + "?mode=today&t=" + Date.now(), { cache: "no-store" }, 12000);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      if (data && Array.isArray(data.members)) {
        data.members.forEach((m) => { if (m && m.name) todayTimes[m.name] = m; });
      }
    } catch (e) {
      todayTimes = {}; // graceful fallback: CSV Done Today only, no times
    }
  }
  async function loadData() {
    try {
      const csv = await fetchText(SHEET_CSV_URL + "&t=" + Date.now());
      const parsed = parseSheetCSV(csv);
      if (!parsed.members.length) throw new Error("Sheet empty");
      members = parsed.members;
      fund = { fines: parsed.fines, joiningFees: parsed.joiningFees,
               sickLeaveFines: parsed.sickLeaveFines, totalFund: parsed.totalFund };
      const out = computeRankedPayouts(members, fund.totalFund);
      ranked = out.ranked; residue = out.residue;
      await loadTodayTimes();
      lastSyncedAt = new Date();
      populateMemberSelect();
      renderToday(); renderStandings(); renderSync(); updatePunchButtons();
      return true;
    } catch (e) {
      const msg = `<div class="err">⚠️ Live data load nahi hua (${esc(e.message)}). Internet check karke Refresh dabao — purana/galat data nahi dikhayenge.</div>`;
      $("todayBoard").innerHTML = msg; $("standings").innerHTML = msg; $("fundComp").innerHTML = msg;
      const saved = getAuthMember();
      if (saved && !members.length) { members = [{ id: 1, name: saved, misses: 0, fundBalance: 0, doneToday: false }]; populateMemberSelect(); }
      updatePunchButtons();
      return false;
    }
  }
  /* Refresh buttons (Today + Standings): visible feedback is the
     whole point — previously loadData ran silently and the sync
     line only showed minutes, so taps looked dead. Both buttons
     share one in-flight refresh; user taps are never blocked by
     the SW reload-loop guard (this is a data refresh, no reload). */
  let refreshing = false;
  async function refreshData() {
    if (refreshing) return;
    refreshing = true;
    const btns = [$("refreshBtn1"), $("refreshBtn2")].filter(Boolean);
    btns.forEach((b) => { b.disabled = true; b.textContent = "⏳ Refreshing..."; });
    ["syncLine1", "syncLine2"].forEach((id) => { const el = $(id); if (el) el.textContent = "⏳ Refreshing live data..."; });
    try {
      const ok = await loadData();
      btns.forEach((b) => { b.textContent = ok ? "✅ Updated" : "⚠️ Refresh failed — tap again"; });
    } catch (e) {
      btns.forEach((b) => { b.textContent = "⚠️ Refresh failed — tap again"; });
    } finally {
      refreshing = false;
      btns.forEach((b) => { b.disabled = false; });
      setTimeout(() => btns.forEach((b) => { b.textContent = "🔄 Refresh"; }), 1800);
    }
  }
  $("refreshBtn1").addEventListener("click", refreshData);
  $("refreshBtn2").addEventListener("click", refreshData);
  $("shareBtn").addEventListener("click", () => {
    if (!ranked.length) return;
    const msg = buildWhatsAppText(ranked, fund, daysToPayout(istNow()));
    window.open("https://api.whatsapp.com/send?text=" + encodeURIComponent(msg), "_blank");
  });

  /* ---------- official meme (sheet CSV, as live site) ---------- */
  async function loadMeme() {
    try {
      const csv = await fetchText(MEME_CSV_URL + "&t=" + Date.now());
      const match = csv.match(/instagram\.com\/(?:reel|p|tv)\/([A-Za-z0-9_-]+)/i);
      const firstRow = csv.split(/\r?\n/).find((l) => l.trim()) || "";
      const cols = parseCSVRow(firstRow);
      const caption = (cols[1] || "").trim();
      if (!match) {
        $("memeBox").innerHTML = '<div class="muted">Official Meme link sheet mein nahi mila.</div>';
        return;
      }
      $("memeBox").innerHTML =
        `<div class="meme-wrap"><iframe src="https://www.instagram.com/reel/${match[1]}/embed/" ` +
        `sandbox="allow-scripts allow-same-origin allow-presentation" allowfullscreen loading="lazy" ` +
        `title="Official Warjish Meme"></iframe></div>` +
        (caption ? `<div class="muted" style="text-align:center;margin-top:8px">${esc(caption)}</div>` : "");
      $("memeBox").addEventListener("pointerdown", pauseAnthemForMeme);
    } catch (e) {
      $("memeBox").innerHTML = '<div class="muted">Meme load nahi hua — net check karo.</div>';
    }
  }


  /* ---------- quick summary / short constitution (top of Constitution tab) ---------- */
  function renderShortConstitution(summary) {
    const box = $("shortConstitution");
    if (!box) return;
    if (!summary || !Array.isArray(summary.sections) || !summary.sections.length) {
      box.hidden = true;
      return;
    }
    const secs = summary.sections.map((sec) =>
      `<div class="short-sec"><h3>${esc(sec.heading || "")}</h3><ul>` +
      (sec.bullets || []).map((b) => `<li>${b}</li>`).join("") +
      `</ul></div>`).join("");
    box.innerHTML =
      `<button class="short-head" type="button" aria-expanded="true">` +
      `<span class="short-title">⚡ ${esc(summary.title || "Quick Summary — Short Constitution")}</span>` +
      `<span class="chev">▴</span></button>` +
      `<div class="short-body">` +
      `<div class="muted">${esc(summary.subtitle || "Main points only")}</div>` +
      secs +
      `<div class="short-note">${esc(summary.note || "Full constitution governs in case of any doubt.")}</div>` +
      `</div>`;
    const head = box.querySelector(".short-head");
    head.addEventListener("click", () => {
      const body = head.nextElementSibling, open = body.hidden;
      body.hidden = !open;
      head.setAttribute("aria-expanded", String(open));
      head.querySelector(".chev").textContent = open ? "▴" : "▾";
    });
  }

  /* ---------- constitution (constitution.json, same directory) ---------- */
  async function loadConstitution() {
    try {
      const r = await fetchWithTimeout("constitution.json?t=" + Date.now(), null, 12000);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      if (!data || !Array.isArray(data.articles) || !data.articles.length) {
        throw new Error("empty");
      }
      renderShortConstitution(data.summary);
      $("articles").innerHTML = data.articles.map((a) => {
        const clauses = (a.clauses || []).map((c) =>
          `<div class="clause">` +
          (c.heading ? `<strong>${esc(c.id || "")} ${esc(c.heading)}</strong> ` : "") +
          `${c.html || ""}</div>`).join("");
        return `<section class="art"><button class="art-head" type="button" aria-expanded="false">` +
          `<span class="art-num">Article ${esc(a.num)}</span>` +
          `<span class="art-title">${esc(a.title || "")}</span><span class="chev">▾</span></button>` +
          `<div class="art-body" hidden>${clauses}</div></section>`;
      }).join("");
      document.querySelectorAll(".art-head").forEach((h) => {
        h.addEventListener("click", () => {
          const body = h.nextElementSibling, open = body.hidden;
          body.hidden = !open;
          h.setAttribute("aria-expanded", String(open));
          h.querySelector(".chev").textContent = open ? "▴" : "▾";
        });
      });
      /* If the member typed in the search box before articles loaded,
         apply that query now instead of leaving it silently ignored. */
      applyConstitutionSearch();
    } catch (e) {
      $("articles").innerHTML =
        `<div class="err">⚠️ Constitution content (constitution.json) abhi is build ke saath nahi hai, ` +
        `isliye yahan kuch invent karke nahi dikhaya gaya. File same folder mein aate hi articles yahan ` +
        `search + collapsible form mein dikhenge. (Agar file maujood hai to page ko http server se kholo — ` +
        `file:// par browser JSON load rok sakta hai.)</div>`;
    }
  }
  /* Constitution search: clause-level filtering. The old handler only
     hid whole articles and expanded every matching article body in
     full; the articles sat below the anthem/meme cards, so typing
     produced no visible change near the search box and it looked
     broken. Now matching clauses only are shown, expanded, directly
     under the search bar, with a clear count / no-results state. */

  /* Acrobat-style search highlighting: every occurrence of the term
     in matching clauses (and article titles) is wrapped in
     <mark class="search-hit"> so it stays highlighted while
     scrolling. Only text nodes are touched — existing clause HTML
     (<strong>, lists, links) is never rewritten as markup, so tags
     and attributes cannot be corrupted. Highlights are unwrapped
     before each new search and when the search is cleared. */
  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  function clearSearchHighlights(root) {
    if (!root) return;
    root.querySelectorAll("mark.search-hit").forEach((m) => {
      m.replaceWith(document.createTextNode(m.textContent));
    });
    root.normalize();
  }
  function highlightSearchTerm(root, q) {
    if (!root || !q) return 0;
    const re = new RegExp(escapeRegExp(q), "gi");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(q)) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent || parent.closest("mark.search-hit, script, style")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let count = 0;
    nodes.forEach((node) => {
      const text = node.nodeValue;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      re.lastIndex = 0;
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement("mark");
        mark.className = "search-hit";
        mark.textContent = m[0];
        frag.appendChild(mark);
        count++;
        last = m.index + m[0].length;
        if (m[0].length === 0) re.lastIndex++;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.replaceWith(frag);
    });
    return count;
  }
  function applyConstitutionSearch() {
    const input = $("artSearch"), note = $("searchNote"), none = $("searchNoResults");
    if (!input) return;
    const q = input.value.trim().toLowerCase();
    clearSearchHighlights($("articles"));
    const arts = document.querySelectorAll("#articles .art");
    if (!arts.length) {
      if (note) note.textContent = q ? "Constitution load ho raha hai…" : "";
      if (none) none.hidden = true;
      return;
    }
    let shownArts = 0, shownClauses = 0;
    arts.forEach((a) => {
      const body = a.querySelector(".art-body");
      const head = a.querySelector(".art-head");
      let artHit = !q;
      a.querySelectorAll(".clause").forEach((c) => {
        const hit = !q || c.textContent.toLowerCase().includes(q);
        c.style.display = hit ? "" : "none";
        if (hit && q) { artHit = true; shownClauses++; }
      });
      /* Title-only match (no clause hit): still show the article. */
      if (q && !artHit && head && head.textContent.toLowerCase().includes(q)) {
        artHit = true;
        a.querySelectorAll(".clause").forEach((c) => { c.style.display = ""; });
      }
      a.style.display = artHit ? "" : "none";
      if (artHit) {
        shownArts++;
        if (body) body.hidden = !q;
        if (head) {
          head.setAttribute("aria-expanded", q ? "true" : "false");
          const chev = head.querySelector(".chev");
          if (chev) chev.textContent = q ? "▴" : "▾";
        }
      }
    });
    let hitCount = 0;
    if (q) {
      arts.forEach((a) => {
        if (a.style.display === "none") return;
        const head = a.querySelector(".art-head");
        if (head) hitCount += highlightSearchTerm(head, q);
        a.querySelectorAll(".clause").forEach((c) => {
          if (c.style.display !== "none") hitCount += highlightSearchTerm(c, q);
        });
      });
    }
    if (note) {
      note.textContent = !q ? ""
        : shownArts
          ? shownArts + " article(s) mein " + shownClauses + " matching clause(s), " +
            hitCount + " jagah highlighted — scroll karke dekho"
          : "Koi article nahi mila";
    }
    if (none) none.hidden = !(q && shownArts === 0);
  }
  ["input", "search", "keyup"].forEach((evt) =>
    $("artSearch").addEventListener(evt, applyConstitutionSearch));

  /* ---------- login UI ---------- */
  /* Login card shrink/expand: logged in = compact "Namaste, <name>"
     bar with Log out; guest/logged-out = full login dialog expanded. */
  function syncLoginCard() {
    const auth = getAuthMember();
    /* Null-safe: a stale cached index.html (service worker) must never
       throw here and leave the punch buttons disabled. */
    const card = $("loginCard"), out = $("logoutBtn"),
          form = $("loginForm"), greet = $("greeting");
    if (card) card.classList.toggle("shrunk", !!auth);
    if (out) out.hidden = !auth;
    if (form) { form.inert = !!auth; form.setAttribute("aria-hidden", auth ? "true" : "false"); }
    if (greet) greet.textContent = auth
      ? "🙏 Namaste, " + auth
      : "Namaste, Warjisher 💪";
  }
  function onIdentityChange() {
    const chosen = $("memberSelect").value, auth = getAuthMember();
    syncLoginCard();
    $("memberPinInput").value = ""; $("memberPinConfirm").value = "";
    $("commissionerCodeInput").value = "";
    if (!pinSetMode) $("pinConfirmBlock").hidden = true;
    if (!chosen) {
      $("pinBlock").hidden = true;
      $("loginBtn").textContent = "Continue as Guest";
      $("setPinToggleBtn").hidden = true;
      $("loginState").textContent = "Guest mode — standings sabke liye public hain. Punch ke liye login karo.";
    } else if (chosen === auth) {
      $("pinBlock").hidden = true;
      $("loginBtn").textContent = "Enter";
      $("setPinToggleBtn").hidden = true;
      $("loginState").textContent = "✅ Logged in as " + chosen + (PREVIEW_MODE ? " (PREVIEW)" : " on this device") + ".";
    } else {
      $("pinBlock").hidden = false;
      $("pinLabel").textContent = pinSetMode
        ? "Set your 4-digit PIN (first login)"
        : (PREVIEW_MODE ? "PIN (preview — koi bhi 4 digit, kuch store/send nahi hota)" : "Enter your 4-digit PIN");
      $("loginBtn").textContent = pinSetMode ? "Set PIN & Login" : (PREVIEW_MODE ? "Login (Preview)" : "Login");
      $("setPinToggleBtn").hidden = !PREVIEW_MODE || pinSetMode;
      $("loginState").textContent = pinSetMode
        ? "Welcome, " + chosen + "! PIN set karo aur commissioner code daalo (Akshat se poochho)."
        : "First time? PIN daalo — set karna hoga to commissioner code maanga jayega.";
    }
    updatePunchButtons();
  }
  $("memberSelect").addEventListener("change", () => { pinSetMode = false; onIdentityChange(); });
  $("setPinToggleBtn").addEventListener("click", () => {
    pinSetMode = true; $("pinConfirmBlock").hidden = false; onIdentityChange();
    $("pinConfirmBlock").hidden = false;
  });
  $("logoutBtn").addEventListener("click", () => {
    clearAuth(); pinSetMode = false;
    $("memberPinInput").value = ""; $("memberPinConfirm").value = "";
    $("commissionerCodeInput").value = "";
    $("entryAuthMsg").textContent = "";
    onIdentityChange(); // expands the full login dialog back
  });

  $("loginBtn").addEventListener("click", async () => {
    const chosen = $("memberSelect").value, msg = $("entryAuthMsg"), btn = $("loginBtn");
    msg.textContent = "";
    if (!chosen) { anthemOnEntry(); sendVisitorLog("Non-member"); return; } // guest
    if (chosen === getAuthMember()) { anthemOnEntry(); sendVisitorLog(chosen); return; }
    const pin = $("memberPinInput").value.trim();
    if (!/^[0-9]{4}$/.test(pin)) {
      msg.textContent = PREVIEW_MODE
        ? "Preview ke liye koi bhi 4-digit PIN daalo (asli PIN mat daalo — zaroorat nahi hai)."
        : "Please enter your 4-digit PIN.";
      return;
    }
    if (pinSetMode) {
      if (pin !== $("memberPinConfirm").value.trim()) { msg.textContent = "PINs do not match. Try again."; return; }
      if (!$("commissionerCodeInput").value.trim()) {
        msg.textContent = "Please enter the commissioner code (ask Akshat)."; return;
      }
    }
    if (PREVIEW_MODE) {
      /* Mock only: PIN cleared immediately, never sent, never stored. */
      previewMember = chosen; pinSetMode = false;
      $("memberPinInput").value = ""; $("memberPinConfirm").value = "";
      $("commissionerCodeInput").value = "";
      msg.textContent = "PREVIEW login active — asli site par ye server se verify hoga. Kuch send/store nahi hua.";
      onIdentityChange(); anthemOnEntry();
      return;
    }
    btn.disabled = true;
    btn.textContent = pinSetMode ? "Setting PIN..." : "Verifying PIN...";
    try {
      if (pinSetMode) {
        const res = await authRequest({ action: "setPin", name: chosen, pin,
          commissionerCode: $("commissionerCodeInput").value.trim() });
        if (!res.ok) { msg.textContent = res.error || "Could not set PIN."; return; }
        if (!saveAuth(res)) { msg.textContent = "Login server ne session token nahi diya. Dobara login karo."; return; }
      } else {
        const res = await authRequest({ action: "login", name: chosen, pin });
        if (res.ok && !saveAuth(res)) {
          msg.textContent = "Login server ne session token nahi diya. Dobara login karo.";
          return;
        } else if (res.ok) { /* saved */ }
        else if (res.error === "NO_PIN") {
          pinSetMode = true;
          $("pinConfirmBlock").hidden = false;
          onIdentityChange(); $("pinConfirmBlock").hidden = false;
          return;
        } else {
          /* Server error text as-is — includes PIN lockout message. */
          msg.textContent = res.error || "Login failed.";
          return;
        }
      }
      $("memberPinInput").value = ""; $("memberPinConfirm").value = "";
      $("commissionerCodeInput").value = "";
      onIdentityChange(); anthemOnEntry(); sendVisitorLog(chosen);
      loadTodayTimes().then(() => { renderToday(); updatePunchButtons(); });
      /* Fresh token in hand: resend any queued punch for this member
         (e.g. photo held after a session-expired rejection). */
      retryQueuedForMember(chosen);
    } catch (e) {
      msg.textContent = "Could not reach the login server. Check internet and try again.";
    } finally {
      btn.disabled = false; onIdentityChange();
    }
  });

  /* ---------- punch buttons state ---------- */
  function hasCheckedInToday(member) {
    if (!member) return false;
    if (PREVIEW_MODE) return previewCheckedIn;
    try {
      if (localStorage.getItem("warjish_checked_in_date_" + member) === todayISTKey()) return true;
    } catch (e) {}
    const row = members.find((m) => m.name === member);
    return !!(row && memberDone(row));
  }
  function updatePunchButtons() {
    const member = getAuthMember();
    const inBtn = $("checkinBtn"), outBtn = $("checkoutBtn");
    if (!member) {
      $("checkoutChoice").hidden = true;
      inBtn.disabled = true; outBtn.disabled = true;
      inBtn.textContent = "🔒 Check-In"; outBtn.textContent = "🔒 Check-Out";
      $("punchHint").textContent = "Login karo — punch sirf members ke liye hai, baaki sab public hai.";
      return;
    }
    inBtn.disabled = false;
    inBtn.textContent = "📸 Check-In" + (PREVIEW_MODE ? " (Preview)" : "");
    const unlocked = hasCheckedInToday(member);
    if (!unlocked) $("checkoutChoice").hidden = true;
    outBtn.disabled = !unlocked;
    outBtn.textContent = (unlocked ? "🏁 Check-Out" : "🔒 Check-Out") + (PREVIEW_MODE ? " (Preview)" : "");
    $("punchHint").textContent = unlocked
      ? "✅ Check-In ho gaya aaj ka. Check-Out photo ya tracker screenshot album se ya live photo se do."
      : "Check-In live camera photo hai. Check-Out uske baad unlock hoga (album/tracker screenshot chalega).";
  }

  /* ---------- upload queue storage (IndexedDB, localStorage fallback) ----------
     IndexedDB holds the stamped JPEG data-URL comfortably. localStorage
     fallback is quota-limited (~5 MB total, shared) — one stamped photo
     is typically a few hundred KB, but several queued punches or a full
     quota can make saving fail; that failure is surfaced, never silent.
     Either way the queue is on-device only: clearing browser data or
     switching device/browser loses it (iPhone Safari vs home-screen
     storage are separate). */
  const queueStore = (() => {
    const LS_KEY = "warjish_upload_queue";
    const lsAll = () => { try { return JSON.parse(localStorage.getItem(LS_KEY) || "[]"); } catch (e) { return []; } };
    const lsSave = (items) => localStorage.setItem(LS_KEY, JSON.stringify(items));
    let dbPromise = null;
    function db() {
      if (!("indexedDB" in window)) return Promise.reject(new Error("no indexedDB"));
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          const req = indexedDB.open("warjish-phase2", 1);
          req.onupgradeneeded = () => req.result.createObjectStore("uploadQueue", { keyPath: "idempotencyKey" });
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      }
      return dbPromise;
    }
    const idb = (mode, fn) => db().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction("uploadQueue", mode);
      const req = fn(tx.objectStore("uploadQueue"));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    }));
    return {
      async all() {
        try { return (await idb("readonly", (s) => s.getAll())) || []; }
        catch (e) { return lsAll(); }
      },
      async put(item) {
        try { await idb("readwrite", (s) => s.put(item)); }
        catch (e) {
          const items = lsAll().filter((x) => x.idempotencyKey !== item.idempotencyKey);
          items.push(item); lsSave(items); // may throw on quota — caller surfaces it
        }
      },
      async remove(key) {
        try { await idb("readwrite", (s) => s.delete(key)); }
        catch (e) { lsSave(lsAll().filter((x) => x.idempotencyKey !== key)); }
      },
      async clearAll() {
        /* Clear BOTH stores: older builds may have items in either. */
        try { await idb("readwrite", (s) => s.clear()); } catch (e) {}
        try { localStorage.removeItem(LS_KEY); } catch (e) {}
      },
    };
  })();

  async function sendQueuedPunch(item) {
    if (PREVIEW_MODE) throw new Error("PREVIEW_MODE: retry blocked, nothing was sent.");
    const member = getAuthMember();
    if (member !== item.member) {
      throw new Error("Retry ke liye " + item.member + " banke login karo.");
    }
    return postConfirmed({
      type: item.type, member: item.member,
      authToken: getAuthToken(), token: getAuthToken(),
      idempotencyKey: item.idempotencyKey,
      lat: item.lat, lng: item.lng, accuracy: item.accuracy,
      photoBase64: item.photoBase64,
    }, 60000);
  }
  const uploadQueue = createUploadQueue(queueStore, sendQueuedPunch);

  /* One-time purge (Akshat, 2 Jan 2027): remove ALL pending uploads
     queued till now, on every member's device. Runs once per device
     on first load of this version; the flag makes it one-time only,
     so uploads queued after the purge retry normally. Login session,
     remembered member, anthem choice and checked-in state untouched. */
  const QUEUE_PURGE_FLAG = "warjish_queue_purge_v1";
  const queuePurgeDone = (async () => {
    try {
      if (localStorage.getItem(QUEUE_PURGE_FLAG)) return;
      await queueStore.clearAll();
      localStorage.setItem(QUEUE_PURGE_FLAG, "1");
    } catch (e) { /* storage unavailable: nothing queued can persist */ }
  })();

  async function retryQueuedForMember(member) {
    if (PREVIEW_MODE || !member) return;
    try {
      await queuePurgeDone;
      const items = (await uploadQueue.list()).filter((it) => it.member === member);
      for (const it of items) {
        const out = await uploadQueue.retryOne(it.idempotencyKey);
        if (out.ok) {
          showReceipt("✅ <strong>Punch confirmed!</strong> Login ke baad saved photo server ko chali gayi.");
          $("punchStatus").textContent = "";
          loadData();
        } else if (isSessionExpired(out.error)) {
          handleSessionExpired();
          break;
        }
      }
    } catch (e) { /* queue UI still shows manual Retry */ }
    renderQueue(); updatePunchButtons();
  }

  /* Server rejected the token: clear the dead session, expand the
     full login dialog, hide the GPS-retry button (this is not a GPS
     problem), keep the photo queued. After re-login the queued
     punch resends automatically with the fresh token. */
  function handleSessionExpired() {
    clearAuth(); pinSetMode = false;
    const gpsBtn = $("gpsRetryBtn"); if (gpsBtn) gpsBtn.hidden = true;
    onIdentityChange(); // expands login dialog back
    $("punchStatus").textContent =
      "⚠️ Session expire ho gaya tha — photo device par safe hai. Upar PIN se dobara login karo, photo khud bhej di jayegi.";
    const card = $("loginCard");
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function renderQueue() {
    await queuePurgeDone;
    const items = await uploadQueue.list().catch(() => []);
    $("uploadQueueBox").hidden = items.length === 0;
    $("uploadQueueList").innerHTML = items.map((it) =>
      `<div class="queue-item"><span class="name">${it.type === "checkout" ? "🏁 Check-Out" : "📸 Check-In"} · ${esc(it.member)}` +
      `<div class="sub">${new Date(it.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST · attempts ${it.attempts}` +
      (it.lastError ? ` · ${esc(it.lastError)}` : "") + `</div></span>` +
      `<button type="button" data-retry="${esc(it.idempotencyKey)}">Retry</button></div>`).join("");
    document.querySelectorAll("[data-retry]").forEach((b) => {
      b.addEventListener("click", async () => {
        if (PREVIEW_MODE) {
          $("punchStatus").textContent = "PREVIEW MODE — retry kuch bhejega nahi. Asli build mein yahi button server ko dobara bhejta hai.";
          return;
        }
        b.disabled = true; b.textContent = "Sending…";
        const out = await uploadQueue.retryOne(b.dataset.retry);
        if (out.ok) {
          showReceipt("✅ <strong>Punch confirmed on retry!</strong> Server receipt mil gaya.");
          loadData();
        } else if (isSessionExpired(out.error)) {
          handleSessionExpired();
        } else {
          $("punchStatus").textContent = "⚠️ Retry fail: " + out.error + " — photo abhi bhi device par safe hai.";
        }
        renderQueue(); updatePunchButtons();
      });
    });
  }

  function showReceipt(html) {
    const r = $("receipt"); r.hidden = false; r.innerHTML = html;
  }
  function makeIdempotencyKey(member, type) {
    const uuid = (window.crypto && typeof crypto.randomUUID === "function")
      ? crypto.randomUUID()
      : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
    return member + "|" + type + "|" + todayISTKey() + "|" + uuid;
  }

  /* ---------- punch flow (photo + GPS, as live site) ---------- */
  let pendingMode = "checkin", pendingCoords = null, pendingFile = null, pendingInput = null;
  let gpsFailed = false; // GPS request already failed/timed out for this punch

  function startPunch(mode, source) {
    const member = getAuthMember();
    if (!member) { $("punchStatus").textContent = "🔒 Pehle PIN login karo."; return; }
    if (mode === "checkout" && !hasCheckedInToday(member)) {
      $("punchStatus").textContent = "Pehle aaj ka Check-In punch karo.";
      updatePunchButtons(); return;
    }
    if (PREVIEW_MODE) {
      const t = new Date().toLocaleTimeString("en-IN",
        { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" });
      if (mode === "checkin") previewCheckedIn = true;
      showReceipt(`✅ <strong>${mode === "checkin" ? "Check-In" : "Check-Out"} confirmed (PREVIEW MOCK)</strong><br>` +
        `${esc(member)} · mock server time ${t} IST<br>` +
        `<span class="muted">Preview hai — koi photo/GPS/network nahi gaya, kuch log nahi hua. ` +
        `Asli build mein photo + GPS ke saath server receipt aayega.</span>`);
      updatePunchButtons();
      return;
    }
    if (!navigator.geolocation) {
      $("punchStatus").textContent = "⚠️ GPS is not supported on this browser.";
      return;
    }
    pendingMode = mode; pendingCoords = null; pendingFile = null; gpsFailed = false;
    $("gpsRetryBtn").hidden = true;
    $("receipt").hidden = true;
    $("punchStatus").textContent = mode === "checkout"
      ? (source === "live"
          ? "📍 Locking GPS... opening camera for live check-out photo."
          : "📍 Locking GPS... choose your check-out photo / tracker screenshot from album.")
      : "📍 Locking GPS... opening camera.";
    /* GPS in parallel; file input clicked immediately inside the tap
       handler — iOS Safari blocks input.click() after an async callback. */
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        pendingCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
        if (pendingFile) { const f = pendingFile, inp = pendingInput; pendingFile = null; processPhoto(f, inp); }
      },
      () => {
        /* GPS failure: photo is preserved for Retry GPS (warn-only policy
           covers weak accuracy; no lock at all still needs a retry).
           Remember the failure: it often fires while the camera/gallery
           is still open, before any photo exists. */
        gpsFailed = true;
        if (pendingFile) {
          $("punchStatus").textContent = "⚠️ GPS could not lock. Your photo is saved — allow Location access, then tap Retry GPS.";
          $("gpsRetryBtn").hidden = false;
        } else {
          $("punchStatus").textContent = "⚠️ Please allow Location access in your browser/phone settings and try again.";
        }
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 }
    );
    $((mode === "checkout" && source !== "live") ? "checkoutGalleryInput" : "liveCameraInput").click();
  }
  $("checkinBtn").addEventListener("click", () => { $("checkoutChoice").hidden = true; startPunch("checkin", "live"); });
  /* Check-Out first asks: live camera photo or album/screenshot.
     Both feed the same punch flow; only the file input differs. */
  $("checkoutBtn").addEventListener("click", () => {
    const choice = $("checkoutChoice");
    choice.hidden = !choice.hidden;
    if (!choice.hidden) $("punchStatus").textContent = "Check-Out photo kaise doge — 📷 Live photo ya 🖼️ Album se?";
  });
  $("checkoutLiveBtn").addEventListener("click", () => { $("checkoutChoice").hidden = true; startPunch("checkout", "live"); });
  $("checkoutAlbumBtn").addEventListener("click", () => { $("checkoutChoice").hidden = true; startPunch("checkout", "album"); });

  function handlePhoto(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (!pendingCoords) {
      pendingFile = file; pendingInput = event.target;
      if (gpsFailed) {
        /* GPS already failed while camera/gallery was open — do not
           wait forever for a lock that is never coming. Retry fresh
           now that the member is back on the page. */
        $("punchStatus").textContent = "📍 Photo ready. GPS lock kar raha hoon...";
        $("gpsRetryBtn").hidden = false;
        retryGpsWithPhoto();
      } else {
        $("punchStatus").textContent = "📍 Photo ready. Waiting for GPS lock...";
        /* Safety net: if GPS neither locks nor errors, surface the
           retry instead of hanging on "Waiting for GPS" forever. */
        setTimeout(() => {
          if (pendingFile && !pendingCoords) {
            $("gpsRetryBtn").hidden = false;
            $("punchStatus").textContent = "⚠️ GPS abhi lock nahi hua. Photo saved hai — Retry GPS dabao.";
          }
        }, 22000);
      }
      return;
    }
    processPhoto(file, event.target);
  }
  $("liveCameraInput").addEventListener("change", handlePhoto);
  $("checkoutGalleryInput").addEventListener("change", handlePhoto);

  function retryGpsWithPhoto() {
    if (!pendingFile) { $("gpsRetryBtn").hidden = true; return; }
    if (!navigator.geolocation) {
      $("punchStatus").textContent = "⚠️ GPS is not supported on this browser."; return;
    }
    $("punchStatus").textContent = "📍 Retrying GPS lock with your saved photo...";
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        pendingCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
        gpsFailed = false;
        $("gpsRetryBtn").hidden = true;
        const f = pendingFile, inp = pendingInput; pendingFile = null;
        processPhoto(f, inp);
      },
      () => { $("punchStatus").textContent = "⚠️ GPS still could not lock. Photo kept — check Location permission and tap Retry GPS again."; },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  }
  $("gpsRetryBtn").addEventListener("click", retryGpsWithPhoto);

  function processPhoto(file, inputEl) {
    const mode = pendingMode, isCheckout = mode === "checkout";
    const member = getAuthMember() || "Member";
    const statusEl = $("punchStatus");
    if (!pendingCoords) {
      pendingFile = file; pendingInput = inputEl;
      statusEl.textContent = "⚠️ GPS has not locked yet. Your photo is saved — tap Retry GPS.";
      $("gpsRetryBtn").hidden = false;
      return;
    }
    const gpsWarn = pendingCoords.accuracy > 100
      ? ` ⚠️ GPS accuracy ±${Math.round(pendingCoords.accuracy)}m is weak — recorded as-is for Committee review.`
      : "";
    statusEl.textContent = `⏳ Stamping photo & submitting ${isCheckout ? "Check-Out" : "Check-In"}...${gpsWarn}`;
    $("checkinBtn").disabled = true; $("checkoutBtn").disabled = true;
    const coords = pendingCoords;
    const fail = (text) => {
      statusEl.textContent = text;
      updatePunchButtons(); // buttons always re-enabled on decode/read errors
      if (inputEl) inputEl.value = "";
    };
    const reader = new FileReader();
    reader.onerror = () => fail("⚠️ Could not read that photo file. Please try again, or use a screenshot/JPEG instead.");
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => fail("⚠️ This photo format could not be opened (HEIC photos sometimes fail). Please take a fresh camera photo or upload a screenshot/JPEG.");
      img.onload = async () => {
        const maxWidth = 960;
        const scale = Math.min(1, maxWidth / img.width);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        const imgH = Math.round(img.height * scale);
        const barH = Math.max(76, Math.round(imgH * 0.13));
        /* Check-out stamp bar appended below so tracker data isn't covered. */
        canvas.height = isCheckout ? imgH + barH : imgH;
        const barY = isCheckout ? imgH : imgH - barH;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, imgH);
        ctx.fillStyle = isCheckout ? "rgba(0, 0, 0, 0.92)" : "rgba(0, 0, 0, 0.72)";
        ctx.fillRect(0, barY, canvas.width, barH);
        const nowStr = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "medium" });
        const gpsStr = `GPS: ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)} (±${Math.round(coords.accuracy)}m)`;
        const fontSize = Math.max(16, Math.round(canvas.width * 0.028));
        ctx.fillStyle = isCheckout ? "#25D366" : "#F5B942";
        ctx.font = `bold ${fontSize}px sans-serif`;
        ctx.fillText(`WARJISH ${isCheckout ? "CHECK-OUT" : "CHECK-IN"}  •  ${member}`, 18, barY + fontSize + 10);
        ctx.fillStyle = "#FFFFFF";
        ctx.font = `${Math.round(fontSize * 0.85)}px sans-serif`;
        ctx.fillText(`${nowStr}   |   ${gpsStr}`, 18, barY + barH - 16);
        const stampedDataUrl = canvas.toDataURL("image/jpeg", 0.78);
        const preview = $("checkinPreview");
        preview.src = stampedDataUrl; preview.hidden = false;

        const item = {
          idempotencyKey: makeIdempotencyKey(member, mode),
          member, type: mode,
          lat: coords.lat, lng: coords.lng, accuracy: coords.accuracy,
          photoBase64: stampedDataUrl,
        };
        try {
          const body = await sendQueuedPunch(item);
          const receiptTime = body.serverTime || body.receipt || body.timestamp || "";
          const receipt = receiptTime ? ` Server time: ${esc(receiptTime)}.` : "";
          if (!isCheckout) {
            try { localStorage.setItem("warjish_checked_in_date_" + member, todayISTKey()); } catch (err) {}
            const row = members.find((m) => m.name === member);
            if (row) { row.doneToday = true; renderToday(); }
          }
          showReceipt(isCheckout
            ? `✅ <strong>Check-Out / Tracker Details confirmed!</strong> Photo saved &amp; GPS recorded.${receipt}${esc(gpsWarn)}`
            : `✅ <strong>Check-In confirmed!</strong> Done Today updated &amp; Check-Out unlocked.${receipt}${esc(gpsWarn)}`);
          statusEl.textContent = "";
          loadData();
        } catch (err) {
          /* No server receipt = not punched. Keep the photo on-device
             in the upload queue with a visible retry (same idempotency
             key, so a lost-response retry cannot double-log). */
          let queued = true;
          try { await queuePurgeDone; await uploadQueue.enqueue({ ...item, lastError: err.message || String(err) }); }
          catch (qErr) { queued = false; }
          if (isSessionExpired(err) && queued) {
            renderQueue();
            handleSessionExpired();
          } else {
            statusEl.textContent = queued
              ? "⚠️ Punch server tak confirm nahi hua (" + (err.message || err) + "). Photo is device par save hai — neeche Retry dabao jab net theek ho."
              : "⚠️ Punch confirm nahi hua aur photo device par save bhi nahi ho payi (storage full?). Dobara punch karo.";
            renderQueue();
          }
        } finally {
          updatePunchButtons();
          if (inputEl) inputEl.value = "";
        }
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  }

  /* ---------- joining form ---------- */
  function newCaptcha() {
    const a = 2 + Math.floor(Math.random() * 8);
    const b = 2 + Math.floor(Math.random() * 8);
    captchaAnswer = a + b;
    $("captchaLabel").textContent = "Captcha: What is " + a + " + " + b + "? *";
    $("appCaptcha").value = "";
  }
  $("captchaRefreshBtn").addEventListener("click", newCaptcha);

  function validateJoinForm() {
    const errors = {};
    const val = (id) => $(id).value.trim();
    if (!val("appName")) errors.name = "Naam zaroori hai";
    if (val("appPhone").replace(/\D/g, "").length < 10) errors.phone = "Sahi WhatsApp number daalo (kam se kam 10 digit)";
    if (!val("appLocation")) errors.location = "City zaroori hai";
    if (!val("appReferral")) errors.referral = "Referral zaroori hai";
    const w = parseFloat(val("appWeight"));
    if (!(w >= 30 && w <= 250)) errors.weight = "Weight 30–250 kg ke beech daalo";
    if (!$("appTracker").value) errors.tracker = "Select karo";
    if (!$("appConsistency").value) errors.consistency = "Select karo";
    if (!val("appHawaldar")) errors.hawaldar = "Ye jawab zaroori hai";
    if (!($("chkRules").checked && $("chkConduct").checked)) errors.agreed = "Dono declarations accept karne honge";
    if (parseInt($("appCaptcha").value, 10) !== captchaAnswer) errors.captcha = "Wrong captcha answer. Please try the new question.";
    document.querySelectorAll("[data-err]").forEach((el) => {
      el.textContent = errors[el.dataset.err] || "";
    });
    return errors;
  }

  $("joinForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if ($("appWebsite").value) return; // honeypot: bot
    const errors = validateJoinForm();
    if (Object.keys(errors).length) {
      if (errors.captcha) newCaptcha();
      $("formReceipt").hidden = true;
      return;
    }
    if (PREVIEW_MODE) {
      const r = $("formReceipt");
      r.hidden = false;
      r.innerHTML = "✅ <strong>Application ready (PREVIEW MOCK)</strong><br>" +
        "<span class='muted'>Preview hai — kuch submit nahi hua. Asli site par server confirmation ke baad hi success dikhega.</span>";
      newCaptcha();
      return;
    }
    const btn = $("submitAppBtn"), statusEl = $("appFormStatus");
    btn.disabled = true; btn.textContent = "Submitting..."; statusEl.textContent = "";
    const payload = {
      type: "application",
      fullName: $("appName").value.trim(),
      whatsapp: $("appPhone").value.trim(),
      location: $("appLocation").value.trim(),
      referredBy: $("appReferral").value.trim(),
      weightKg: $("appWeight").value.trim(),
      hasTracker: $("appTracker").value,
      gym: $("appGym").value.trim(),
      consistency: $("appConsistency").value,
      whyJoin: $("appWhy").value.trim(),
      hawaldarConfidence: $("appHawaldar").value.trim(),
      agreedAll: $("chkRules").checked && $("chkConduct").checked,
    };
    try {
      await postConfirmed(payload, 30000); // success only on server receipt
      const r = $("formReceipt");
      r.hidden = false;
      r.innerHTML = "✅ <strong>Form Submitted</strong><br>Your application has been received and confirmed. " +
        "Warjish Commissioners will get in touch with you shortly regarding payment formalities.";
      $("joinForm").reset();
      newCaptcha();
    } catch (err) {
      statusEl.textContent = "⚠️ " + ((err && err.message) ||
        "Could not submit right now. Please check your connection and try again.");
      newCaptcha();
    } finally {
      btn.disabled = false; btn.textContent = "Submit Application";
    }
  });

  /* ---------- init ---------- */
  $("previewBanner").hidden = !PREVIEW_MODE;
  $("versionFooter").textContent = "Warjish Phase 2 · v" + APP_VERSION +
    (PREVIEW_MODE ? " · Preview build, not the live site" : "");
  if (PREVIEW_MODE) $("submitAppBtn").textContent = "Submit Application (Preview)";
  newCaptcha();
  tickCountdown();
  onIdentityChange();       // remembered member lands on Today, punch unlocked
  /* Verify the remembered token with the auth server: a dead token
     must expand the login dialog now, not fail at punch time. */
  if (!PREVIEW_MODE && getAuthMember()) {
    const memberAtLoad = getAuthMember();
    authRequest({ action: "verify", token: getAuthToken() })
      .then((res) => {
        if (!res || res.ok !== true || (res.name && res.name !== memberAtLoad)) {
          if (getAuthMember() === memberAtLoad) handleSessionExpired();
        }
      })
      .catch(() => { /* offline: keep session, punch path handles it */ });
  }
  loadData();
  loadMeme();
  loadConstitution();
  renderQueue();
}

/* PWA: service worker with immediate takeover (no-op on file://).
   New versions skipWaiting + claim clients; page reloads once on
   controllerchange. No wait-for-tap prompt — that left members on
   stale code. */
(function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
  var hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(function (reg) {
    function checkUpdate() { reg.update().catch(function () {}); }
    checkUpdate();
    if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
    reg.addEventListener("updatefound", function () {
      var worker = reg.installing;
      if (!worker) return;
      worker.addEventListener("statechange", function () {
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          worker.postMessage({ type: "SKIP_WAITING" });
        }
      });
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") checkUpdate();
    });
    setInterval(checkUpdate, 15 * 60 * 1000);
  }).catch(function () { /* offline/PWA is progressive enhancement */ });
  navigator.serviceWorker.addEventListener("controllerchange", function () {
    if (!hadController) return; // first install: no reload needed
    try {
      if (sessionStorage.getItem("warjish_sw_reloaded")) return;
      sessionStorage.setItem("warjish_sw_reloaded", "1");
    } catch (e) { /* private mode: reload once anyway below */ }
    window.location.reload();
  });
})();
