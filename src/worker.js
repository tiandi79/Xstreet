import { collectStreetSegment, collectRepliesSegment, initCheckpoint, initRepliesCheckpoint, repliesHistoryStartForRefresh, seedCheckpointFromExisting, SEGMENT_BUDGET_MS, TARGET, HANDLE, shanghaiDayBounds, shanghaiDayBoundsFromDay, shanghaiDayFromTs } from "./collect.js";
import { buildRepliesExtras, buildRepliesDayRecord, accumulateRepliesStats, publicStatsPayload, aggregateGlobalRates, withGlobalRates, mergeDayRecords, dayRecordsFromMyReplies, dayRecordsFromVisitorReplies, attachAudienceCounts, audienceCountMap } from "./replies-rates.js";

const DEFAULT_HANDLE = String(HANDLE || "tiandi_zhang").toLowerCase();
const MIN_TARGET = 1;
const MAX_TARGET = 100;
const FRESH_MS = 60 * 60 * 1000;
const LOCK_TTL_S = 900;
const GLOBAL_LOCK_KEY = "lock:global";
// 某段心跳超过这个时间还停在 running，多半是 waitUntil 被取消且续跑没发出去；
// 状态轮询会再触发一次续跑，而不是再干等 15 分钟锁超时。
const STALL_RESUME_MS = 30 * 1000;
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, no-cache, must-revalidate",
};

// D1 没有 KV 那种「每 key 每秒 1 次」限制，2 秒间隔足够合并进度写入。
const WRITE_GAP_MS = 2000;
const LOCK_REFRESH_MS = 60 * 1000;
const kvLastWriteAt = new Map();
const kvWriteChain = new Map();
const lastLockRefreshAt = new Map();
const statusPending = new Map();
const logPending = new Map();
const checkpointPending = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRateLimitError(e) {
  const msg = e && e.message ? e.message : String(e);
  return /429|Too Many Requests|rate limit|TOO_MANY_REQUESTS/i.test(msg);
}

function isDailyLimitError(e) {
  const msg = e && e.message ? e.message : String(e);
  return (
    /limit exceeded for the day/i.test(msg) ||
    /exceeded D1's free tier daily row (?:write|read) limit/i.test(msg) ||
    /daily (?:row[- ]?)?write (?:limit|quota)/i.test(msg) ||
    /free tier daily row write limit/i.test(msg)
  );
}

function writeErrorMessage(e) {
  if (isDailyLimitError(e)) return "今天的数据写入次数已用完，请等到额度重置后再刷新";
  const msg = e && e.message ? e.message : String(e);
  return msg;
}

function isPublishedDataKey(key) {
  return key === "data" || (typeof key === "string" && key.startsWith("data:"));
}

// 运行时读写走 D1。KV 只作为已发布 data:/legacy data 的只读兜底，不再写入。
async function storeGet(env, key) {
  if (!key) return null;
  const now = Math.floor(Date.now() / 1000);
  if (env.DB) {
    try {
      const row = await env.DB.prepare("SELECT value, expires_at FROM store WHERE key = ?").bind(key).first();
      if (row) {
        if (row.expires_at != null && Number(row.expires_at) > 0 && Number(row.expires_at) <= now) {
          try {
            await env.DB.prepare("DELETE FROM store WHERE key = ?").bind(key).run();
          } catch {
            // 过期行当缺失处理即可
          }
        } else {
          return row.value;
        }
      }
    } catch (e) {
      console.warn("storeGet D1 failed", key, e && e.message ? e.message : e);
    }
  }
  if (isPublishedDataKey(key) && env.STREET && typeof env.STREET.get === "function") {
    try {
      return await env.STREET.get(key);
    } catch (e) {
      console.warn("storeGet KV fallback failed", key, e && e.message ? e.message : e);
      return null;
    }
  }
  return null;
}

async function storePut(env, key, value, options) {
  if (!key) return;
  if (!env.DB) throw new Error("缺少 D1 绑定 DB");
  let expiresAt = null;
  if (options && options.expirationTtl) {
    expiresAt = Math.floor(Date.now() / 1000) + Number(options.expirationTtl);
  } else if (options && options.expiration) {
    expiresAt = Number(options.expiration);
  }
  await env.DB.prepare(
    "INSERT INTO store (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at"
  ).bind(key, String(value), expiresAt).run();
}

async function storeDelete(env, key) {
  if (!key || !env.DB) return;
  await env.DB.prepare("DELETE FROM store WHERE key = ?").bind(key).run();
}

async function kvPut(env, key, value, options) {
  if (!key) return;
  const prev = kvWriteChain.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    for (let i = 0; i < 6; i++) {
      const last = kvLastWriteAt.get(key) || 0;
      const wait = Math.max(0, WRITE_GAP_MS - (Date.now() - last));
      if (wait) await sleep(wait);
      try {
        await storePut(env, key, value, options);
        kvLastWriteAt.set(key, Date.now());
        return;
      } catch (e) {
        if (isDailyLimitError(e)) {
          const err = new Error(writeErrorMessage(e));
          err.kvDailyLimit = true;
          err.dailyLimit = true;
          throw err;
        }
        if (!isRateLimitError(e) || i === 5) throw e;
        await sleep(1000 + i * 500);
      }
    }
  });
  kvWriteChain.set(key, next);
  return next;
}

function isTerminalState(state) {
  return state === "done" || state === "error" || state === "stale" || state === "cooldown";
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function normalizeHandle(raw) {
  const h = String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
  if (!/^[a-z0-9_]{1,15}$/.test(h)) return "";
  return h;
}

function freshnessBypassed(handle) {
  return normalizeHandle(handle) === "tiandi_zhang";
}

function publicWarnings(dataOrStatus) {
  const list = Array.isArray(dataOrStatus && dataOrStatus.warnings) ? dataOrStatus.warnings : [];
  return list
    .map((w) => ({ code: String((w && w.code) || ""), message: String((w && (w.message || w)) || "") }))
    .filter((w) => w.message);
}

function parseTarget(raw, fallback = TARGET) {
  if (raw == null || raw === "") {
    const v = Math.round(Number(fallback) || 50);
    if (v < MIN_TARGET || v > MAX_TARGET) return { ok: false, value: 0 };
    return { ok: true, value: v };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return { ok: false, value: 0 };
  const v = Math.round(n);
  if (v !== n && Math.abs(n - v) > 1e-9) return { ok: false, value: 0 };
  if (v < MIN_TARGET || v > MAX_TARGET) return { ok: false, value: 0 };
  return { ok: true, value: v };
}

function keysFor(handle) {
  const h = normalizeHandle(handle) || DEFAULT_HANDLE;
  const isDefault = h === DEFAULT_HANDLE;
  return {
    handle: h,
    isDefault,
    data: `data:${h}`,
    status: `status:${h}`,
    lock: `lock:${h}`,
    last: `last:${h}`,
    log: `log:${h}`,
    logPrev: `log:${h}:prev`,
    checkpoint: `checkpoint:${h}`,
    legacyData: isDefault ? "data" : null,
    legacyStatus: isDefault ? "status" : null,
    legacyLock: isDefault ? "lock" : null,
    legacyLast: isDefault ? "last_success" : null,
  };
}

function emptyStatus() {
  return {
    state: "idle",
    stage: "",
    message: "",
    progress: 0,
    error: "",
    updated_at: 0,
    last_success_at: 0,
    cooldown_until: 0,
    cooldown_remain_sec: 0,
    counts: { step1: 0, step2: 0, n: 0 },
  };
}

async function readJson(env, key, fallback) {
  if (!key) return fallback;
  const raw = await storeGet(env, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function withCooldown(status, now, handle) {
  const last = Number(status.last_success_at || 0);
  if (freshnessBypassed(handle)) {
    status.cooldown_until = 0;
    status.cooldown_remain_sec = 0;
    status.fresh_until = 0;
    status.fresh_remain_sec = 0;
    return status;
  }
  const until = last ? last + FRESH_MS : 0;
  const remain = until > now ? Math.ceil((until - now) / 1000) : 0;
  status.cooldown_until = until;
  status.cooldown_remain_sec = remain;
  status.fresh_until = until;
  status.fresh_remain_sec = remain;
  return status;
}

function publishedFollowing(data) {
  return data && Array.isArray(data.following) ? data.following : [];
}

async function readPublishedData(env, handle) {
  const raw = await readDataRaw(env, handle);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function isFreshSuccess(lastSuccessAt, now = Date.now(), handle) {
  if (freshnessBypassed(handle)) return false;
  const last = Number(lastSuccessAt || 0);
  return last > 0 && now - last < FRESH_MS;
}

function isStaleRunning(status, lock, now) {
  if ((status.state || "") !== "running") return false;
  if (lock) return false;
  const updated = Number(status.updated_at || 0);
  return !updated || now - updated > LOCK_TTL_S * 1000;
}

async function readStatus(env, handle, now = Date.now()) {
  const k = keysFor(handle);
  let raw = await readJson(env, k.status, null);
  if (!raw && k.legacyStatus) raw = await readJson(env, k.legacyStatus, {});
  let status = withCooldown({ ...emptyStatus(), ...(raw || {}) }, now, handle);
  let last = Number(await storeGet(env, k.last)) || 0;
  if (!last && k.legacyLast) last = Number(await storeGet(env, k.legacyLast)) || 0;
  status.last_success_at = last || Number(status.last_success_at || 0);
  status = withCooldown(status, now, handle);
  const lock = await readLock(env, handle);
  if (isStaleRunning(status, lock, now)) {
    const lastMsg = status.message || "进度超过15分钟没更新";
    status = withCooldown({
      ...status,
      state: "error",
      stage: status.stage || "error",
      message: `刷新超时中断：${lastMsg}`,
      error: "进度超过15分钟没更新，已中断。多半是列表接口卡住了。",
    }, now, handle);
  }
  return status;
}

async function clearStaleRunning(env, handle, now = Date.now()) {
  const status = await readStatus(env, handle, now);
  const raw = await readJson(env, keysFor(handle).status, null) || (keysFor(handle).legacyStatus ? await readJson(env, keysFor(handle).legacyStatus, null) : null);
  if (raw && raw.state === "running" && status.state === "error") {
    await writeStatus(env, handle, {
      state: "error",
      stage: status.stage || raw.stage || "error",
      message: status.message,
      error: status.error,
      progress: status.progress || raw.progress || 0,
    });
    await appendLog(env, handle, {
      level: "error",
      event: "stale_clear",
      stage: status.stage || raw.stage || "error",
      message: status.message || "刷新超时中断：进度超过15分钟没更新",
    }, { state: "stale", ended_at: now });
  }
  return status;
}

async function flushStatus(env, handle) {
  const pending = statusPending.get(handle);
  if (!pending || !pending.next) return pending && pending.next;
  const k = keysFor(handle);
  const next = pending.next;
  const text = JSON.stringify(next);
  pending.flushing = true;
  try {
    await kvPut(env, k.status, text);
    if (k.legacyStatus) await kvPut(env, k.legacyStatus, text);
    if (next.state === "running") {
      const now = Date.now();
      const last = lastLockRefreshAt.get(handle) || 0;
      if (now - last >= LOCK_REFRESH_MS) {
        const lock = await readLock(env, handle);
        if (lock) {
          await putLock(env, handle, lock);
          await kvPut(env, GLOBAL_LOCK_KEY, lock, { expirationTtl: LOCK_TTL_S });
          lastLockRefreshAt.set(handle, now);
        }
      }
    }
    pending.lastFlush = Date.now();
    pending.dirty = false;
    return next;
  } finally {
    pending.flushing = false;
    if (pending.dirty && pending.timer == null && !isTerminalState(pending.next && pending.next.state)) {
      pending.timer = setTimeout(() => {
        pending.timer = null;
        flushStatus(env, handle);
      }, WRITE_GAP_MS);
    }
  }
}

async function writeStatus(env, handle, patch, opts = {}) {
  const now = Date.now();
  const force = !!(opts.force || isTerminalState(patch && patch.state));
  let pending = statusPending.get(handle);
  if (!pending) {
    pending = { next: null, lastFlush: 0, dirty: false, flushing: false, timer: null };
    statusPending.set(handle, pending);
  }
  const prev = pending.next || await readStatus(env, handle, now);
  const next = withCooldown({ ...prev, ...patch, updated_at: now }, now, handle);
  pending.next = next;
  pending.dirty = true;
  if (!force && Date.now() - (pending.lastFlush || 0) < WRITE_GAP_MS) {
    if (pending.timer == null && !pending.flushing) {
      const wait = Math.max(0, WRITE_GAP_MS - (Date.now() - (pending.lastFlush || 0)));
      pending.timer = setTimeout(() => {
        pending.timer = null;
        flushStatus(env, handle);
      }, wait);
    }
    return next;
  }
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  await flushStatus(env, handle);
  return next;
}

async function readLock(env, handle) {
  const k = keysFor(handle);
  let lock = await storeGet(env, k.lock);
  if (!lock && k.legacyLock) lock = await storeGet(env, k.legacyLock);
  return lock;
}

async function putLock(env, handle, lockId) {
  const k = keysFor(handle);
  await kvPut(env, k.lock, lockId, { expirationTtl: LOCK_TTL_S });
  if (k.legacyLock) await kvPut(env, k.legacyLock, lockId, { expirationTtl: LOCK_TTL_S });
  lastLockRefreshAt.set(handle, Date.now());
}

async function clearLock(env, handle, lockId) {
  const k = keysFor(handle);
  const lock = await storeGet(env, k.lock);
  const legacy = k.legacyLock ? await storeGet(env, k.legacyLock) : null;
  if (!lock || lock === lockId) await storeDelete(env, k.lock);
  if (k.legacyLock && (!legacy || legacy === lockId)) await storeDelete(env, k.legacyLock);
}

async function clearGlobalLock(env, lockId) {
  const cur = await storeGet(env, GLOBAL_LOCK_KEY);
  if (!cur || cur === lockId) await storeDelete(env, GLOBAL_LOCK_KEY);
}

async function readDataRaw(env, handle) {
  const k = keysFor(handle);
  let raw = await storeGet(env, k.data);
  if (!raw && k.legacyData) raw = await storeGet(env, k.legacyData);
  return raw;
}

async function writeDataRaw(env, handle, text) {
  const k = keysFor(handle);
  await kvPut(env, k.data, text);
  if (k.legacyData) await kvPut(env, k.legacyData, text);
}

function checkpointKey(handle) {
  return keysFor(handle).checkpoint;
}

async function readCheckpoint(env, handle) {
  const raw = await readJson(env, checkpointKey(handle), null);
  return raw && typeof raw === "object" ? raw : null;
}

async function flushCheckpoint(env, handle) {
  const pending = checkpointPending.get(handle);
  if (!pending || !pending.value) return;
  pending.flushing = true;
  try {
    await kvPut(env, checkpointKey(handle), JSON.stringify(pending.value));
    pending.lastFlush = Date.now();
    pending.dirty = false;
  } finally {
    pending.flushing = false;
    if (pending.dirty && pending.timer == null) {
      pending.timer = setTimeout(() => {
        pending.timer = null;
        flushCheckpoint(env, handle);
      }, WRITE_GAP_MS);
    }
  }
}

async function writeCheckpoint(env, handle, checkpoint, opts = {}) {
  if (!checkpoint) return;
  let pending = checkpointPending.get(handle);
  if (!pending) {
    pending = { value: null, lastFlush: 0, dirty: false, flushing: false, timer: null };
    checkpointPending.set(handle, pending);
  }
  pending.value = checkpoint;
  pending.dirty = true;
  const force = !!opts.force;
  if (!force && Date.now() - (pending.lastFlush || 0) < WRITE_GAP_MS) {
    if (pending.timer == null && !pending.flushing) {
      const wait = Math.max(0, WRITE_GAP_MS - (Date.now() - (pending.lastFlush || 0)));
      pending.timer = setTimeout(() => {
        pending.timer = null;
        flushCheckpoint(env, handle);
      }, wait);
    }
    return;
  }
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  await flushCheckpoint(env, handle);
}

async function clearCheckpoint(env, handle) {
  await storeDelete(env, checkpointKey(handle));
}

function publicStreetData(data) {
  if (!data || typeof data !== "object") return data;
  const following = Array.isArray(data.following)
    ? data.following.map((item) => {
        if (!item || typeof item !== "object") return item;
        const { mutual, ...rest } = item;
        return rest;
      })
    : data.following;
  const out = { ...data, following };
  if ("mutual_count" in out) out.mutual_count = 0;
  return out;
}

function streetDataResponse(raw, status = 200) {
  try {
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    return json(publicStreetData(data), status);
  } catch {
    return new Response(typeof raw === "string" ? raw : "", { status, headers: JSON_HEADERS });
  }
}

async function serveData(req, env) {
  const url = new URL(req.url);
  const raw = url.searchParams.get("handle") || url.searchParams.get("me") || "";
  const handle = raw ? normalizeHandle(raw) : DEFAULT_HANDLE;
  if (raw && !handle) {
    return json(
      { ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" },
      400
    );
  }
  const fromKv = await readDataRaw(env, handle);
  if (fromKv) {
    return streetDataResponse(fromKv);
  }
  if (handle === DEFAULT_HANDLE) {
    const asset = await env.ASSETS.fetch(new URL("/data.json", req.url));
    const text = await asset.text();
    const headers = new Headers(asset.headers);
    headers.set("cache-control", "no-store, no-cache, must-revalidate");
    headers.set("content-type", "application/json; charset=utf-8");
    try {
      const data = JSON.parse(text);
      return json(publicStreetData(data), asset.status);
    } catch {
      return new Response(text, { status: asset.status, headers });
    }
  }
  return json({ ok: false, reason: "not_found", handle }, 404);
}

const MAX_LOG_EVENTS = 400;

function emptyLog(handle, extra = {}) {
  return {
    handle,
    run_id: extra.run_id || "",
    target: extra.target || 0,
    state: extra.state || "idle",
    started_at: extra.started_at || 0,
    updated_at: extra.updated_at || 0,
    ended_at: extra.ended_at || 0,
    note: extra.note || "",
    events: Array.isArray(extra.events) ? extra.events : [],
  };
}

async function readLog(env, handle) {
  const k = keysFor(handle);
  const raw = await readJson(env, k.log, null);
  return raw && typeof raw === "object" ? raw : emptyLog(k.handle);
}

async function readPrevLog(env, handle) {
  const k = keysFor(handle);
  const raw = await readJson(env, k.logPrev, null);
  return raw && typeof raw === "object" ? raw : null;
}

async function writeLog(env, handle, log) {
  const k = keysFor(handle);
  log.updated_at = Date.now();
  await kvPut(env, k.log, JSON.stringify(log));
  return log;
}

async function startLogRun(env, handle, target, runId, startMessage) {
  const k = keysFor(handle);
  const prev = await readLog(env, handle);
  if (prev && Array.isArray(prev.events) && prev.events.length) {
    await kvPut(env, k.logPrev, JSON.stringify(prev));
  }
  const now = Date.now();
  const log = emptyLog(handle, {
    run_id: runId,
    target,
    state: "running",
    started_at: now,
    events: [{
      t: now,
      level: "info",
      event: "start",
      stage: "profile",
      message: startMessage || `开始刷新 @${handle}，目标 ${target} 位邻居`,
    }],
  });
  const written = await writeLog(env, handle, log);
  const prevBuf = logPending.get(handle);
  if (prevBuf && prevBuf.timer) clearTimeout(prevBuf.timer);
  logPending.set(handle, { log: written, lastFlush: Date.now(), dirty: false, flushing: false, timer: null });
  return written;
}

async function ensureLogBuffer(env, handle) {
  let pending = logPending.get(handle);
  if (!pending) {
    pending = { log: await readLog(env, handle), lastFlush: 0, dirty: false, flushing: false, timer: null };
    logPending.set(handle, pending);
  }
  return pending;
}

async function flushLog(env, handle) {
  const pending = await ensureLogBuffer(env, handle);
  if (!pending.dirty && pending.log) {
    return pending.log;
  }
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  pending.flushing = true;
  try {
    const log = await writeLog(env, handle, pending.log);
    pending.lastFlush = Date.now();
    pending.dirty = false;
    return log;
  } finally {
    pending.flushing = false;
    if (pending.dirty && pending.timer == null) {
      pending.timer = setTimeout(() => {
        pending.timer = null;
        flushLog(env, handle);
      }, WRITE_GAP_MS);
    }
  }
}

async function appendLog(env, handle, event, patch = {}) {
  const pending = await ensureLogBuffer(env, handle);
  const log = pending.log;
  const ev = { t: Date.now(), level: "info", ...event };
  if (!Array.isArray(log.events)) log.events = [];
  log.events.push(ev);
  if (log.events.length > MAX_LOG_EVENTS) log.events.splice(0, log.events.length - MAX_LOG_EVENTS);
  Object.assign(log, patch);
  pending.dirty = true;
  const force = isTerminalState(patch.state) || event.event === "segment_yield" || event.event === "segment_continue_failed" || event.event === "segment_resume" || event.event === "start";
  if (force) {
    return flushLog(env, handle);
  }
  return log;
}

async function flushPendingWrites(env, handle, { forceCheckpoint = false } = {}) {
  const cp = checkpointPending.get(handle);
  if (forceCheckpoint && cp && cp.timer) {
    clearTimeout(cp.timer);
    cp.timer = null;
  }
  const st = statusPending.get(handle);
  if (st && st.timer) {
    clearTimeout(st.timer);
    st.timer = null;
  }
  await Promise.all([
    flushLog(env, handle),
    flushStatus(env, handle),
    forceCheckpoint ? flushCheckpoint(env, handle) : Promise.resolve(),
  ]);
}

function requestOrigin(req) {
  return new URL(req.url).origin;
}

async function verifyContinueSecret(provided, expected) {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(provided || ""))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(expected || ""))),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

async function continueAuthorized(req, env) {
  const expected = env.REFRESH_CONTINUE_SECRET || "";
  if (!expected) return false;
  const provided = req.headers.get("x-refresh-continue-secret") || "";
  return verifyContinueSecret(provided, expected);
}

// 只负责把下一段请求发出去并等到它 202。不要在这里 await 下一段的采集本身。
// 优先走 Worker 自绑定，避免带 Assets 时自己 fetch 公网地址被静态层当成 404。
async function triggerContinue(env, origin, handle, lockId, segmentNo, checkpoint) {
  const secret = env.REFRESH_CONTINUE_SECRET || "";
  if (!secret) throw new Error("缺少续跑密钥 REFRESH_CONTINUE_SECRET");
  const url = new URL("/api/refresh/continue", origin || "https://x-following-houses.tiandi-zhang.workers.dev").toString();
  const payload = JSON.stringify({ handle, lockId, segmentNo, checkpoint: checkpoint || null });
  let lastErr = "";
  for (let i = 0; i < 3; i++) {
    try {
      const req = new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-refresh-continue-secret": secret,
        },
        body: payload,
      });
      const res = (env.SELF && typeof env.SELF.fetch === "function")
        ? await env.SELF.fetch(req)
        : await fetch(req, { signal: AbortSignal.timeout(8000) });
      if (res.ok || res.status === 202) return true;
      lastErr = `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 409) break;
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    }
    await sleep(200);
  }
  throw new Error(`续跑下一段失败：${lastErr || "未知错误"}`);
}

async function bindCollectHooks(env, handle, lockId) {
  return {
    onStage: async (stage, message, progress) => {
      try {
        const lock = await readLock(env, handle);
        if (lock && lock !== lockId) return;
        await writeStatus(env, handle, { state: "running", stage, message, progress: progress ?? 0, error: "" });
      } catch (e) {
        console.warn("onStage write failed", e && e.message ? e.message : e);
      }
    },
    onLog: async (ev) => {
      try {
        const lock = await readLock(env, handle);
        if (lock && lock !== lockId) return;
        await appendLog(env, handle, ev, { state: "running" });
      } catch (e) {
        console.warn("onLog write failed", e && e.message ? e.message : e);
      }
    },
    onCheckpoint: async (cp) => {
      try {
        const lock = await readLock(env, handle);
        if (lock && lock !== lockId) return;
        if (cp) await writeCheckpoint(env, handle, cp);
      } catch (e) {
        console.warn("onCheckpoint write failed", e && e.message ? e.message : e);
      }
    },
  };
}

async function finishCollect(env, handle, lockId, data) {
  const lock = await readLock(env, handle);
  if (lock && lock !== lockId) return;
  await writeDataRaw(env, handle, JSON.stringify(data));
  const now = Date.now();
  const k = keysFor(handle);
  await kvPut(env, k.last, String(now));
  if (k.legacyLast) await kvPut(env, k.legacyLast, String(now));
  const n = Array.isArray(data.following) ? data.following.length : 0;
  const warnings = publicWarnings(data);
  await writeStatus(env, handle, {
    state: "done",
    stage: "done",
    message: "完成，正在更新街区…",
    progress: 100,
    error: "",
    last_success_at: now,
    warnings,
    counts: {
      step1: data.step1_count || 0,
      step2: data.step2_count || 0,
      step3: data.step3_count || 0,
      n,
    },
  }, { force: true });
  await appendLog(env, handle, {
    event: "done",
    stage: "done",
    message: `完成：邻居 ${n} 人`,
    counts: { step1: data.step1_count || 0, step2: data.step2_count || 0, step3: data.step3_count || 0, n },
  }, { state: "done", ended_at: now });
  await flushPendingWrites(env, handle);
}

async function failCollect(env, handle, error) {
  const message = error && error.message ? error.message : String(error);
  const shown = /找不到 @|这个账号不存在/.test(message) ? message : ("刷新失败：" + message);
  await writeStatus(env, handle, {
    state: "error",
    stage: "error",
    message: shown,
    error: message,
  }, { force: true });
  await appendLog(env, handle, {
    level: "error",
    event: "error",
    stage: "error",
    message: shown,
  }, { state: "error", ended_at: Date.now() });
  await flushPendingWrites(env, handle);
}

// 只跑一段采集。段末存档后 fetch 续跑接口；续跑请求必须先 202，再自己 waitUntil 下一段。
async function runCollectSegment(env, origin, handle, lockId, expectedSegmentNo, incomingCheckpoint) {
  let finished = false;
  try {
    const lock = await readLock(env, handle);
    if (!lock || lock !== lockId) return;
    let cp = incomingCheckpoint && incomingCheckpoint.lockId === lockId
      ? incomingCheckpoint
      : await readCheckpoint(env, handle);
    if (!cp || cp.lockId !== lockId) return;
    if (expectedSegmentNo != null && Number(cp.segmentNo || 0) !== Number(expectedSegmentNo)) return;
    const hooks = await bindCollectHooks(env, handle, lockId);
    const prev = await readStatus(env, handle);
    const seededN = Number(cp.seededCount || 0);
    const startMsg = seededN > 0 && cp.target > seededN
      ? `已有 ${seededN} 位邻居，正在补到 ${cp.target} 位`
      : `正在读取 @${handle} 的账号资料，随后按 ${cp.target} 位邻居生成`;
    await writeStatus(env, handle, {
      state: "running",
      stage: prev.stage || cp.stage || "profile",
      message: prev.message || startMsg,
      progress: prev.progress || 2,
      error: "",
    });
    const result = await collectStreetSegment({
      checkpoint: cp,
      handle,
      target: cp.target,
      lockId,
      budgetMs: SEGMENT_BUDGET_MS,
      ...hooks,
    });
    const lock2 = await readLock(env, handle);
    if (lock2 && lock2 !== lockId) return;
    if (!result.done) {
      const next = result.checkpoint || cp;
      next.lockId = lockId;
      next.segmentNo = Number(next.segmentNo || 0) + 1;
      await writeCheckpoint(env, handle, next, { force: true });
      const latest = statusPending.get(handle)?.next || await readStatus(env, handle);
      await writeStatus(env, handle, {
        state: "running",
        stage: latest.stage || next.stage || "profile",
        message: latest.message || `正在生成 @${handle} 的街区`,
        progress: latest.progress || 0,
        error: "",
      }, { force: true });
      await appendLog(env, handle, {
        event: "segment_yield",
        stage: next.stage || "",
        message: `本段采集到时，已存档进度（第 ${next.segmentNo} 段），继续下一段`,
        segment: next.segmentNo,
      }, { state: "running" });
      await flushPendingWrites(env, handle, { forceCheckpoint: true });
      // 当前 waitUntil 到此结束。下一段挂在新请求的 waitUntil 上，避开同一个 30 秒窗口。
      // 若自调续跑失败，不要清锁或写成失败；留下 checkpoint，等状态轮询的 stall 续跑接上。
      try {
        await triggerContinue(env, origin, handle, lockId, next.segmentNo, next);
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        await appendLog(env, handle, {
          level: "warn",
          event: "segment_continue_failed",
          stage: next.stage || "",
          message: `下一段没立刻接上：${message}。进度已存档，若停住会自动再续`,
          segment: next.segmentNo,
        }, { state: "running" });
      }
      return;
    }
    finished = true;
    await finishCollect(env, handle, lockId, result.data);
  } catch (e) {
    finished = true;
    await failCollect(env, handle, e);
  } finally {
    if (finished) {
      await clearCheckpoint(env, handle);
      await clearLock(env, handle, lockId);
      await clearGlobalLock(env, lockId);
    }
  }
}

async function maybeResumeStalled(env, ctx, origin, handle, status, now = Date.now()) {
  if ((status.state || "") !== "running") return;
  const updated = Number(status.updated_at || 0);
  if (!updated || now - updated < STALL_RESUME_MS) return;
  const lock = await readLock(env, handle);
  if (!lock) return;
  const cp = await readCheckpoint(env, handle);
  if (!cp || cp.lockId !== lock) return;
  try {
    await writeStatus(env, handle, {
      state: "running",
      stage: status.stage || cp.stage || "profile",
      message: status.message || `正在生成 @${handle} 的街区`,
      progress: status.progress || 0,
      error: "",
    }, { force: true });
    await appendLog(env, handle, {
      event: "segment_resume",
      stage: status.stage || cp.stage || "",
      message: "进度停住，自动接上续跑",
      segment: cp.segmentNo || 0,
    }, { state: "running" });
  } catch (e) {
    console.warn("maybeResumeStalled write failed", e && e.message ? e.message : e);
  }
  ctx.waitUntil(runCollectSegment(env, origin, handle, lock, cp.segmentNo, cp));
}

async function readRefreshInput(req) {
  const url = new URL(req.url);
  let body = {};
  if (req.method === "POST") {
    try {
      const ct = req.headers.get("content-type") || "";
      if (ct.includes("application/json") || ct.includes("text/json") || !ct) {
        const parsed = await req.json();
        if (parsed && typeof parsed === "object") body = parsed;
      }
    } catch {
      body = {};
    }
  }
  const handleRaw = body.handle ?? body.me ?? url.searchParams.get("handle") ?? url.searchParams.get("me") ?? "";
  const targetRaw = body.target ?? body.n ?? url.searchParams.get("target") ?? url.searchParams.get("n");
  return { handleRaw, targetRaw };
}

async function startRefresh(env, ctx, origin, handle, target) {
  const now = Date.now();
  const status = await clearStaleRunning(env, handle, now);
  const lock = await readLock(env, handle);
  if (status.state === "running" || lock) {
    return json({ ok: true, accepted: false, reason: "running", status });
  }

  const existing = await readPublishedData(env, handle);
  const existingN = publishedFollowing(existing).length;
  const existingTarget = Math.round(Number(existing && existing.target) || 0);
  const lastSuccess = Number(status.last_success_at || 0);
  const fresh = !!(existing && isFreshSuccess(lastSuccess, now, handle));
  // 1 小时内已有足够邻居：直接用 D1 数据。人数不够目标时允许再补（关注时间线），由前端避免自动重跑。
  // tiandi_zhang 不走新鲜度，必须真正采集。
  if (fresh && existingN >= target) {
    const freshStatus = {
      ...status,
      state: "done",
      stage: status.stage || "done",
      message: "1小时内已有这份街区，直接使用已有数据",
      error: "",
      last_success_at: lastSuccess,
      counts: {
        step1: (existing && existing.step1_count) || (status.counts && status.counts.step1) || 0,
        step2: (existing && existing.step2_count) || (status.counts && status.counts.step2) || 0,
        n: existingN,
      },
    };
    return json({
      ok: true,
      accepted: false,
      reason: "fresh",
      target,
      status: freshStatus,
    });
  }

  const global = await storeGet(env, GLOBAL_LOCK_KEY);
  if (global) {
    return json(
      {
        ok: false,
        accepted: false,
        reason: "busy",
        message: "现在有人在刷新，请稍后再试",
        status,
      },
      429
    );
  }
  const lockId = `${now}-${crypto.randomUUID().slice(0, 8)}`;
  await kvPut(env, GLOBAL_LOCK_KEY, lockId, { expirationTtl: LOCK_TTL_S });
  const confirmed = await storeGet(env, GLOBAL_LOCK_KEY);
  if (confirmed !== lockId) {
    return json(
      {
        ok: false,
        accepted: false,
        reason: "busy",
        message: "现在有人在刷新，请稍后再试",
        status,
      },
      429
    );
  }
  try {
    await putLock(env, handle, lockId);
    // 1 小时内人数不够目标：保留已有邻居，只补差额（含关注时间线）。例如 46→50 或 50→100。
    const topUp = !!(fresh && existing && existingN > 0 && existingN < target);
    const followOnly = !!(topUp && existingTarget >= target);
    const checkpoint = topUp
      ? seedCheckpointFromExisting(existing, { handle, target, lockId, now })
      : initCheckpoint({ handle, target, lockId, now });
    await writeCheckpoint(env, handle, checkpoint, { force: true });
    const startMessage = followOnly
      ? `已有 ${existingN} 位邻居，正在从关注时间线补到 ${target} 位`
      : topUp
      ? `已有 ${existingN} 位邻居，正在补到 ${target} 位`
      : `正在读取 @${handle} 的账号资料，随后按 ${target} 位邻居生成`;
    const started = await writeStatus(env, handle, {
      state: "running",
      stage: "profile",
      message: startMessage,
      progress: 2,
      error: "",
      warnings: [],
    }, { force: true });
    await startLogRun(
      env,
      handle,
      target,
      lockId,
      topUp
        ? `开始补齐 @${handle}：已有 ${existingN} 位邻居，目标 ${target} 位`
        : `开始刷新 @${handle}，目标 ${target} 位邻居`
    );
    // 第一段也放进 waitUntil；不要在这个请求里把全程采集跑完。
    ctx.waitUntil(runCollectSegment(env, origin, handle, lockId, 0, checkpoint));
    return json({ ok: true, accepted: true, reason: "started", status: started }, 202);
  } catch (e) {
    await clearCheckpoint(env, handle);
    await clearLock(env, handle, lockId);
    await clearGlobalLock(env, lockId);
    const message = e && e.message ? e.message : String(e);
    return json({ ok: false, accepted: false, reason: "error", message: "刷新没开始：" + message }, 500);
  }
}

async function handleContinue(req, env, ctx) {
  if (!(await continueAuthorized(req, env))) {
    return json({ ok: false, accepted: false, reason: "unauthorized" }, 401);
  }
  let body = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    body = {};
  }
  const handle = normalizeHandle(body.handle || "");
  const lockId = String(body.lockId || "");
  const segmentNo = body.segmentNo;
  const checkpoint = body.checkpoint && typeof body.checkpoint === "object" ? body.checkpoint : null;
  if (!handle || !lockId) {
    return json({ ok: false, accepted: false, reason: "bad_request" }, 400);
  }
  const lock = await readLock(env, handle);
  if (!lock || lock !== lockId) {
    return json({ ok: false, accepted: false, reason: "lock_mismatch" }, 409);
  }
  const origin = requestOrigin(req);
  // 立刻 202，下一段采集只挂在这个新请求的 waitUntil 上。
  ctx.waitUntil(runCollectSegment(env, origin, handle, lockId, segmentNo, checkpoint));
  return json({ ok: true, accepted: true, reason: "continued" }, 202);
}


function emptyRepliesStatus() {
  return {
    state: "idle",
    stage: "",
    message: "",
    progress: 0,
    error: "",
    updated_at: 0,
    last_success_at: 0,
    cooldown_until: 0,
    cooldown_remain_sec: 0,
    counts: { unreplied: 0, replied: 0, n: 0 },
  };
}

function rkeysFor(handle) {
  const h = normalizeHandle(handle) || DEFAULT_HANDLE;
  return {
    handle: h,
    data: `replies:data:${h}`,
    status: `replies:status:${h}`,
    lock: `replies:lock:${h}`,
    last: `replies:last:${h}`,
    checkpoint: `replies:checkpoint:${h}`,
  };
}

// --- replies 互动率新功能：独立 key，不改 replies:data ---
function rRateKeys(handle) {
  const h = normalizeHandle(handle) || DEFAULT_HANDLE;
  return {
    extras: `replies:extras:${h}`,
    stats: `replies:stats:${h}`,
    audience: `replies:audience:${h}`,
    day: (day) => `replies:day:${h}:${day}`,
  };
}

async function rReadExtras(env, handle) {
  return await readJson(env, rRateKeys(handle).extras, null);
}

async function rReadRateStats(env, handle) {
  return await readJson(env, rRateKeys(handle).stats, null);
}

async function rReadAudience(env, handle) {
  return await readJson(env, rRateKeys(handle).audience, null);
}

/** Merge newly known followers/following into replies:audience cache (display metadata only). */
async function rMergeAudience(env, handle, rows) {
  const k = rRateKeys(handle).audience;
  const prev = (await rReadAudience(env, handle)) || {};
  const map = audienceCountMap([prev, rows]);
  if (!map.size) return prev && typeof prev === "object" ? prev : {};
  const out = { ...(prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {}) };
  for (const [key, counts] of map.entries()) {
    const old = out[key] && typeof out[key] === "object" ? out[key] : {};
    out[key] = {
      ...old,
      handle: (old.handle || key),
      ...(counts.followers != null ? { followers: counts.followers } : {}),
      ...(counts.following != null ? { following: counts.following } : {}),
    };
  }
  await kvPut(env, k, JSON.stringify(out));
  return out;
}

function slimKnownReplyUser(u) {
  const handle = String((u && (u.handle || u.screen_name)) || "").trim().replace(/^@+/, "");
  const key = handle.toLowerCase();
  const avatar = String((u && u.avatar_url) || "").trim();
  if (!key || !avatar) return null;
  const row = {
    handle,
    name: String((u && u.name) || handle).trim() || handle,
    avatar_url: avatar,
  };
  if (u.followers != null && u.followers !== "" && Number.isFinite(Number(u.followers))) {
    row.followers = Math.max(0, Math.round(Number(u.followers)));
  }
  if (u.following != null && u.following !== "" && Number.isFinite(Number(u.following))) {
    row.following = Math.max(0, Math.round(Number(u.following)));
  }
  return row;
}

// 上次名单里已经有头像的人放进 checkpoint，采集时就不要再请求原帖。
async function attachKnownReplyAvatars(env, handle, cp) {
  if (!cp || typeof cp !== "object" || Array.isArray(cp.previousRateUsers)) return;
  const previousExtras = await rReadExtras(env, handle);
  const previousStats = await rReadRateStats(env, handle);
  const rows = [
    ...(previousStats && Array.isArray(previousStats.users) ? previousStats.users : []),
    ...(previousExtras && Array.isArray(previousExtras.users_today) ? previousExtras.users_today : []),
    ...(previousExtras && Array.isArray(previousExtras.outbound_only) ? previousExtras.outbound_only : []),
    ...(previousExtras && Array.isArray(previousExtras.came_today) ? previousExtras.came_today : []),
  ];
  const seen = new Set();
  const slim = [];
  for (const u of rows) {
    const row = slimKnownReplyUser(u);
    if (!row) continue;
    const key = row.handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    slim.push(row);
  }
  cp.previousRateUsers = slim;
}

async function persistRepliesRates(env, handle, checkpoint) {
  if (!checkpoint || typeof checkpoint !== "object") return null;
  // Reuse stored avatar metadata, without adding any external refresh requests.
  const previousExtras = await rReadExtras(env, handle);
  const previousStats = await rReadRateStats(env, handle);
  const previousRateUsers = [
    ...(previousStats?.users || []), ...(previousExtras?.users_today || []),
    ...(previousExtras?.outbound_only || []), ...(previousExtras?.came_today || []),
  ];
  checkpoint = { ...checkpoint, previousRateUsers };
  const extras = buildRepliesExtras(checkpoint);
  const k = rRateKeys(handle);
  // 临时补全不改今日互动总览（extras）
  if (!checkpoint.visitorBackfill) await kvPut(env, k.extras, JSON.stringify(extras));
  const todayRecord = buildRepliesDayRecord(extras);
  const fromDay = (previousStats && (previousStats.since_day || (Array.isArray(previousStats.days) && previousStats.days[0])))
    || (todayRecord && todayRecord.day)
    || String(checkpoint.day || "");
  const toDay = (todayRecord && todayRecord.day) || String(checkpoint.day || "");
  const profiles = new Map();
  for (const u of previousRateUsers) {
    const key = String((u && u.handle) || "").trim().replace(/^@+/, "").toLowerCase();
    if (key) profiles.set(key, u);
  }
  const fromTweets = dayRecordsFromMyReplies(checkpoint.tweets, {
    handle,
    meHandle: (checkpoint.me && checkpoint.me.handle) || handle,
    fromDay,
    toDay,
    profiles,
  });
  const incomingByDay = new Map();
  for (const rec of fromTweets) incomingByDay.set(rec.day, rec);
  // 昨天＋今天主贴会话里对方的回复：按对方回复发生的上海日记「对方来过」（只在昨天＋今天内，不扩到 since_day）
  const visitorFromDay = (() => {
    if (checkpoint.visitorBackfill && checkpoint.backfillSinceDay) return String(checkpoint.backfillSinceDay);
    const start = Number(checkpoint.start);
    const yesterday = Number.isFinite(start) && start > 0 ? shanghaiDayFromTs(start - 86400) : "";
    if (!yesterday) return fromDay;
    return fromDay && fromDay > yesterday ? fromDay : yesterday;
  })();
  const fromVisitors = dayRecordsFromVisitorReplies(checkpoint, {
    handle,
    fromDay: visitorFromDay,
    toDay,
    profiles,
  });
  for (const rec of fromVisitors) {
    incomingByDay.set(rec.day, mergeDayRecords(incomingByDay.get(rec.day), rec, profiles));
  }
  if (todayRecord) {
    incomingByDay.set(todayRecord.day, mergeDayRecords(incomingByDay.get(todayRecord.day), todayRecord, profiles));
  }
  if (!incomingByDay.size) return { extras, stats: previousStats || null };
  let stats = previousStats || null;
  for (const day of [...incomingByDay.keys()].sort()) {
    const existing = await readJson(env, k.day(day), null);
    const merged = mergeDayRecords(existing, incomingByDay.get(day), profiles);
    if (!merged) continue;
    await kvPut(env, k.day(day), JSON.stringify(merged));
    stats = accumulateRepliesStats(stats, merged);
  }
  if (stats) await kvPut(env, k.stats, JSON.stringify(stats));
  // Keep audience counts in a durable profile cache for rate-list 大V filtering.
  try {
    await rMergeAudience(env, handle, [
      extras && extras.users_today,
      extras && extras.outbound_only,
      extras && extras.came_today,
      previousRateUsers,
      stats && stats.users,
    ]);
  } catch (e) {
    console.warn("rMergeAudience failed", e && e.message ? e.message : e);
  }
  return { extras, stats };
}

async function readAllRateStats(env) {
  const list = [];
  if (!env.DB) return list;
  try {
    const rs = await env.DB.prepare(
      "SELECT value FROM store WHERE key LIKE 'replies:stats:%' AND (expires_at IS NULL OR expires_at = 0 OR expires_at > ?)"
    ).bind(Math.floor(Date.now() / 1000)).all();
    for (const row of (rs && rs.results) || []) {
      try {
        const stats = JSON.parse(row.value);
        if (stats && typeof stats === "object") list.push(stats);
      } catch (e) {}
    }
  } catch (e) {
    console.warn("readAllRateStats failed", e && e.message ? e.message : e);
  }
  return list;
}

async function serveRepliesRates(req, env) {
  const { raw, handle } = repliesHandleFromUrl(req);
  if (raw && !handle) {
    return json({ ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" }, 400);
  }
  const h = handle || DEFAULT_HANDLE;
  const extras = await rReadExtras(env, h);
  const mine = await rReadRateStats(env, h);
  const audience = await rReadAudience(env, h);
  let all = await readAllRateStats(env);
  if (!all.length && mine) all = [mine];
  let stats = withGlobalRates(publicStatsPayload(mine), aggregateGlobalRates(all));
  // Attach followers/following for 大V display filter; do not change my_n/their_n/rate.
  if (stats && Array.isArray(stats.users)) {
    stats = {
      ...stats,
      users: attachAudienceCounts(stats.users, [
        audience,
        extras && extras.users_today,
        extras && extras.outbound_only,
        extras && extras.came_today,
        mine && mine.users,
      ]),
    };
  }
  const outbound_only = extras && Array.isArray(extras.outbound_only) ? extras.outbound_only : [];
  return json({
    ok: true,
    handle: h,
    stats,
    came_today: extras && Array.isArray(extras.came_today) ? extras.came_today : [],
    outbound_only,
    outbound_only_count: extras && extras.outbound_only_count != null
      ? extras.outbound_only_count
      : outbound_only.length,
    day: extras && extras.day ? extras.day : "",
    note: (stats && stats.note) || (extras && extras.note) || "",
  });
}

function repliesHandleFromUrl(req) {
  const url = new URL(req.url);
  const raw = url.searchParams.get("handle") || url.searchParams.get("me") || "";
  const handle = raw ? normalizeHandle(raw) : DEFAULT_HANDLE;
  return { raw, handle };
}

async function rReadStatus(env, handle, now = Date.now()) {
  const k = rkeysFor(handle);
  const status = (await readJson(env, k.status, null)) || emptyRepliesStatus();
  let last = Number(await storeGet(env, k.last)) || 0;
  if (last && !status.last_success_at) status.last_success_at = last;
  let lock = await storeGet(env, k.lock);
  if (!lock) {
    const bf = await rReadCheckpoint(env, handle);
    if (bf && bf.visitorBackfill && bf.lockId) lock = bf.lockId;
  }
  if (isStaleRunning(status, lock, now)) {
    return withCooldown({
      ...status,
      state: "stale",
      message: status.message || "进度超过15分钟没更新",
      error: status.error || "",
    }, now, handle);
  }
  return withCooldown(status, now, handle);
}

async function rWriteStatus(env, handle, patch) {
  const now = Date.now();
  const prev = await rReadStatus(env, handle, now);
  const next = withCooldown({ ...prev, ...patch, updated_at: now }, now, handle);
  await kvPut(env, rkeysFor(handle).status, JSON.stringify(next));
  return next;
}

async function rReadData(env, handle) {
  const raw = await storeGet(env, rkeysFor(handle).data);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

async function rClearLock(env, handle, lockId) {
  const k = rkeysFor(handle);
  const lock = await storeGet(env, k.lock);
  if (lock && lock === lockId) await storeDelete(env, k.lock);
}

async function rClearCheckpoint(env, handle) {
  await storeDelete(env, rkeysFor(handle).checkpoint);
}

async function rWriteCheckpoint(env, handle, checkpoint) {
  await kvPut(env, rkeysFor(handle).checkpoint, JSON.stringify(checkpoint || {}));
}

async function rReadCheckpoint(env, handle) {
  return await readJson(env, rkeysFor(handle).checkpoint, null);
}

async function triggerRepliesContinue(env, origin, handle, lockId, segmentNo, checkpoint) {
  const secret = env.REFRESH_CONTINUE_SECRET || "";
  if (!secret) throw new Error("缺少续跑密钥 REFRESH_CONTINUE_SECRET");
  const url = new URL("/api/replies/continue", origin || "https://x-following-houses.tiandi-zhang.workers.dev").toString();
  const payload = JSON.stringify({ handle, lockId, segmentNo, checkpoint: checkpoint || null });
  let lastErr = "";
  for (let i = 0; i < 3; i++) {
    try {
      const req = new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-refresh-continue-secret": secret,
        },
        body: payload,
      });
      const res = (env.SELF && typeof env.SELF.fetch === "function")
        ? await env.SELF.fetch(req)
        : await fetch(req, { signal: AbortSignal.timeout(8000) });
      if (res.ok || res.status === 202) return true;
      lastErr = `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 409) break;
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    }
    await sleep(200);
  }
  throw new Error(`续跑下一段失败：${lastErr || "未知错误"}`);
}

async function runRepliesCollectSegment(env, origin, handle, lockId, expectedSegmentNo, incomingCheckpoint) {
  let finished = false;
  let cpForCatch = null;
  try {
    const lock = await storeGet(env, rkeysFor(handle).lock);
    if (!lock || lock !== lockId) return;
    let cp = incomingCheckpoint && incomingCheckpoint.lockId === lockId
      ? incomingCheckpoint
      : await rReadCheckpoint(env, handle);
    if (!cp || cp.lockId !== lockId) return;
    cpForCatch = cp;
    if (expectedSegmentNo != null && Number(cp.segmentNo || 0) !== Number(expectedSegmentNo)) return;
    // 临时补全可能跑很久：每段续期锁，避免 15 分钟后锁过期
    if (cp.visitorBackfill) await kvPut(env, rkeysFor(handle).lock, lockId, { expirationTtl: LOCK_TTL_S });
    await attachKnownReplyAvatars(env, handle, cp);
    const hooks = {
      onStage: async (stage, message, progress) => {
        const current = await storeGet(env, rkeysFor(handle).lock);
        if (current && current !== lockId) return;
        await rWriteStatus(env, handle, { state: "running", stage, message, progress: progress ?? 0, error: "" });
      },
      onLog: async () => {},
      onCheckpoint: async (next) => {
        const current = await storeGet(env, rkeysFor(handle).lock);
        if (current && current !== lockId) return;
        if (next) await rWriteCheckpoint(env, handle, next);
      },
    };
    const result = await collectRepliesSegment({
      checkpoint: cp,
      handle,
      lockId,
      budgetMs: SEGMENT_BUDGET_MS,
      ...hooks,
    });
    const lock2 = await storeGet(env, rkeysFor(handle).lock);
    if (lock2 && lock2 !== lockId) return;
    if (!lock2 && cp.visitorBackfill) await kvPut(env, rkeysFor(handle).lock, lockId, { expirationTtl: LOCK_TTL_S });
    if (!result.done) {
      const next = result.checkpoint || cp;
      next.lockId = lockId;
      next.segmentNo = Number(next.segmentNo || 0) + 1;
      await rWriteCheckpoint(env, handle, next);
      const latest = await rReadStatus(env, handle);
      await rWriteStatus(env, handle, {
        state: "running",
        stage: latest.stage || next.stage || "profile",
        message: latest.message || `正在整理 @${handle} 今天的回复名单`,
        progress: latest.progress || 0,
        error: "",
      });
      try {
        await triggerRepliesContinue(env, origin, handle, lockId, next.segmentNo, next);
      } catch (e) {
        console.warn("replies continue failed", e && e.message ? e.message : e);
      }
      return;
    }
    const backfill = !!(result.checkpoint && result.checkpoint.visitorBackfill);
    // 临时补全：日记录写入成功才算完成；写入失败就保存进度、下一段重试，不标失败
    if (backfill) {
      try {
        await persistRepliesRates(env, handle, result.checkpoint || null);
      } catch (e) {
        console.warn("backfill persist failed, will retry", e && e.message ? e.message : e);
        const next = result.checkpoint || cp;
        next.lockId = lockId;
        next.segmentNo = Number(next.segmentNo || 0) + 1;
        next.stage = "done";
        next.replyAuthorsDone = true;
        await rWriteCheckpoint(env, handle, next);
        await rWriteStatus(env, handle, {
          state: "running",
          stage: "persist",
          message: "临时补全：写入日记录失败，保存进度后继续重试",
          error: "",
        });
        try {
          await triggerRepliesContinue(env, origin, handle, lockId, next.segmentNo, next);
        } catch (e2) {
          console.warn("replies continue failed", e2 && e2.message ? e2.message : e2);
        }
        return;
      }
    }
    finished = true;
    // 临时补全不改 replies:data（今日名单）
    if (!backfill) await kvPut(env, rkeysFor(handle).data, JSON.stringify(result.data));
    // 新功能：另写 extras/day/stats，不改上面的 replies:data
    if (!backfill) {
      try {
        await persistRepliesRates(env, handle, result.checkpoint || null);
      } catch (e) {
        console.warn("persist replies rates failed", e && e.message ? e.message : e);
      }
    }
    const now = Date.now();
    if (!backfill) await kvPut(env, rkeysFor(handle).last, String(now));
    const warnings = publicWarnings(result.data);
    await rWriteStatus(env, handle, {
      state: "done",
      stage: "done",
      message: backfill
        ? `临时补全完成：已补 ${(result.checkpoint && result.checkpoint.backfillSinceDay) || "记录起点"} 至今天的「对方来过」`
        : "完成，正在更新名单…",
      progress: 100,
      error: "",
      ...(backfill ? {} : { last_success_at: now }),
      warnings,
      counts: {
        unreplied: result.data.unreplied_count || 0,
        replied: result.data.replied_count || 0,
        n: (result.data.unreplied_count || 0) + (result.data.replied_count || 0),
      },
    });
  } catch (e) {
    const stored = cpForCatch || await rReadCheckpoint(env, handle).catch(() => null);
    if (stored && stored.visitorBackfill && stored.lockId === lockId) {
      // 临时补全：任何异常都不标失败、不清进度；保存后交给续跑 / 定时续跑重试
      stored.backfillRetryCount = Number(stored.backfillRetryCount || 0) + 1;
      await rWriteCheckpoint(env, handle, stored).catch(() => {});
      await kvPut(env, rkeysFor(handle).lock, lockId, { expirationTtl: LOCK_TTL_S }).catch(() => {});
      await rWriteStatus(env, handle, {
        state: "running",
        stage: stored.stage || "running",
        message: "临时补全：遇到错误，保存进度后继续重试",
        error: "",
      }).catch(() => {});
      try {
        await triggerRepliesContinue(env, origin, handle, lockId, stored.segmentNo || 0, stored);
      } catch (e2) {
        console.warn("replies continue failed", e2 && e2.message ? e2.message : e2);
      }
      return;
    }
    finished = true;
    await rWriteStatus(env, handle, {
      state: "error",
      stage: "error",
      message: "刷新失败",
      error: e && e.message ? e.message : String(e),
    });
  } finally {
    if (finished) {
      await rClearCheckpoint(env, handle);
      await rClearLock(env, handle, lockId);
      await clearGlobalLock(env, lockId);
    }
  }
}

async function maybeResumeRepliesStalled(env, ctx, origin, handle, status, now = Date.now()) {
  let lock = await storeGet(env, rkeysFor(handle).lock);
  const cp = await rReadCheckpoint(env, handle);
  // 临时补全：即使锁已过期、状态被看成 stale，也按存档续跑，不让它中断
  if (cp && cp.visitorBackfill && cp.lockId && (!lock || lock === cp.lockId)) {
    const updatedBf = Number(status.updated_at || 0);
    if (updatedBf && now - updatedBf < STALL_RESUME_MS && lock) return;
    if (!lock) await kvPut(env, rkeysFor(handle).lock, cp.lockId, { expirationTtl: LOCK_TTL_S });
    try {
      ctx.waitUntil(runRepliesCollectSegment(env, origin, handle, cp.lockId, cp.segmentNo || 0, cp));
    } catch (e) {
      console.warn("resume backfill failed", e && e.message ? e.message : e);
    }
    return;
  }
  if ((status.state || "") !== "running") return;
  const updated = Number(status.updated_at || 0);
  if (!updated || now - updated < STALL_RESUME_MS) return;
  if (!lock) return;
  if (!cp || cp.lockId !== lock) return;
  try {
    ctx.waitUntil(runRepliesCollectSegment(env, origin, handle, lock, cp.segmentNo || 0, cp));
  } catch (e) {
    console.warn("resume replies stalled failed", e && e.message ? e.message : e);
  }
}

async function serveRepliesData(req, env) {
  const { raw, handle } = repliesHandleFromUrl(req);
  if (raw && !handle) {
    return json({ ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" }, 400);
  }
  const h = handle || DEFAULT_HANDLE;
  const data = await rReadData(env, h);
  const status = await rReadStatus(env, h);
  return json({ ok: true, handle: h, data, status });
}

async function serveRepliesStatus(req, env, ctx) {
  const { raw, handle } = repliesHandleFromUrl(req);
  if (raw && !handle) {
    return json({ ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" }, 400);
  }
  const h = handle || DEFAULT_HANDLE;
  try {
    let status = await rReadStatus(env, h);
    await maybeResumeRepliesStalled(env, ctx, requestOrigin(req), h, status);
    status = await rReadStatus(env, h);
    return json({ ok: true, handle: h, status });
  } catch (e) {
    return json({
      ok: true,
      handle: h,
      status: {
        ...emptyRepliesStatus(),
        state: "running",
        message: "正在刷新，进度暂时读不完整",
        error: "",
      },
    });
  }
}

async function startRepliesRefresh(req, env, ctx) {
  let body = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    body = {};
  }
  const url = new URL(req.url);
  const raw = body.handle || url.searchParams.get("handle") || "";
  const handle = raw ? normalizeHandle(raw) : DEFAULT_HANDLE;
  if (raw && !handle) {
    return json({ ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" }, 400);
  }
  const h = handle || DEFAULT_HANDLE;
  const now = Date.now();
  const status = await rReadStatus(env, h, now);
  const lock = await storeGet(env, rkeysFor(h).lock);
  const bfRunning = await rReadCheckpoint(env, h);
  if (status.state === "running" || lock || (bfRunning && bfRunning.visitorBackfill)) {
    return json({ ok: true, accepted: false, reason: "running", status });
  }
  const existing = await rReadData(env, h);
  const lastSuccess = Number(status.last_success_at || 0);
  const { day } = shanghaiDayBounds(now);
  const rows = existing ? [...(existing.unreplied || []), ...(existing.replied || [])] : [];
  const missingPosts = rows.some((u) => !Array.isArray(u.posts) || !u.posts.length || u.posts.some((item) => !Array.isArray(item.replies)));
  const fresh = !!(existing && existing.day === day && isFreshSuccess(lastSuccess, now, h) && !missingPosts);
  if (fresh) {
    return json({
      ok: true,
      accepted: false,
      reason: "fresh",
      status: {
        ...status,
        state: "done",
        message: "1小时内已有这份名单，直接使用已有数据",
        error: "",
        last_success_at: lastSuccess,
      },
    });
  }
  // Per-handle lock only: different handles can refresh replies at the same time.
  // Same handle still cannot double-start (status/lock + put-then-confirm).
  const lockId = `${now}-${crypto.randomUUID().slice(0, 8)}`;
  const handleLockKey = rkeysFor(h).lock;
  await kvPut(env, handleLockKey, lockId, { expirationTtl: LOCK_TTL_S });
  const confirmed = await storeGet(env, handleLockKey);
  if (confirmed !== lockId) {
    // Another start for this same handle won the race; clear nothing.
    const runningStatus = await rReadStatus(env, h, Date.now());
    return json({ ok: true, accepted: false, reason: "running", status: runningStatus });
  }
  try {
    // 日常刷新拉上海时区今天＋昨天共 2 天（historyStart = 今天 start − 86400），不要扩到 since_day。
    // 补漏窗口仍由 repliesHistoryStartForRefresh({ repair: true, sinceDay }) 保留在代码里，需主人点名才用。
    const checkpoint = initRepliesCheckpoint({
      handle: h,
      lockId,
      now,
      historyStart: repliesHistoryStartForRefresh({ repair: false, now }),
    });
    await rWriteCheckpoint(env, h, checkpoint);
    const started = await rWriteStatus(env, h, {
      state: "running",
      stage: "profile",
      message: `正在读取 @${h} 今天的主贴回复`,
      progress: 2,
      error: "",
      warnings: [],
    });
    ctx.waitUntil(runRepliesCollectSegment(env, requestOrigin(req), h, lockId, 0, checkpoint));
    return json({ ok: true, accepted: true, reason: "started", status: started }, 202);
  } catch (e) {
    // Only clear this handle's lock/checkpoint if still ours. clearGlobalLock no-ops unless value equals lockId (legacy in-flight).
    await rClearCheckpoint(env, h);
    await rClearLock(env, h, lockId);
    await clearGlobalLock(env, lockId);
    throw e;
  }
}

const VISITOR_BACKFILL_HANDLE = "tiandi_zhang";
const VISITOR_BACKFILL_DEFAULT_SINCE = "2026-11-30";

// 临时按钮：一次性补全主人账号从 since_day 到今天漏掉的「对方来过」。只允许 tiandi_zhang。
async function startRepliesVisitorBackfill(req, env, ctx) {
  let body = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    body = {};
  }
  const url = new URL(req.url);
  const raw = body.handle || url.searchParams.get("handle") || "";
  const h = (raw ? normalizeHandle(raw) : DEFAULT_HANDLE) || "";
  if (h !== VISITOR_BACKFILL_HANDLE) {
    return json({ ok: false, accepted: false, reason: "forbidden", message: "临时补全只对主人账号可用" }, 403);
  }
  const now = Date.now();
  const status = await rReadStatus(env, h, now);
  const lock = await storeGet(env, rkeysFor(h).lock);
  const existingCp = await rReadCheckpoint(env, h);
  if (lock || (existingCp && existingCp.lockId) || status.state === "running") {
    return json({ ok: true, accepted: false, reason: "running", status });
  }
  const stats = await rReadRateStats(env, h);
  const sinceDay = String((stats && (stats.since_day || (Array.isArray(stats.days) && stats.days[0]))) || VISITOR_BACKFILL_DEFAULT_SINCE);
  const sinceBounds = shanghaiDayBoundsFromDay(sinceDay);
  const lockId = `${now}-${crypto.randomUUID().slice(0, 8)}`;
  const handleLockKey = rkeysFor(h).lock;
  await kvPut(env, handleLockKey, lockId, { expirationTtl: LOCK_TTL_S });
  const confirmed = await storeGet(env, handleLockKey);
  if (confirmed !== lockId) {
    return json({ ok: true, accepted: false, reason: "running", status: await rReadStatus(env, h, Date.now()) });
  }
  const checkpoint = initRepliesCheckpoint({
    handle: h,
    lockId,
    now,
    historyStart: sinceBounds ? sinceBounds.start : undefined,
  });
  checkpoint.visitorBackfill = true;
  checkpoint.backfillSinceDay = sinceDay;
  checkpoint.backfillSinceStart = sinceBounds ? sinceBounds.start : 0;
  await rWriteCheckpoint(env, h, checkpoint);
  const started = await rWriteStatus(env, h, {
    state: "running",
    stage: "profile",
    message: `临时补全：开始补 ${sinceDay} 至今天的「对方来过」`,
    progress: 2,
    error: "",
    warnings: [],
  });
  ctx.waitUntil(runRepliesCollectSegment(env, requestOrigin(req), h, lockId, 0, checkpoint));
  return json({ ok: true, accepted: true, reason: "started", since_day: sinceDay, status: started }, 202);
}

async function handleRepliesContinue(req, env, ctx) {
  if (!(await continueAuthorized(req, env))) {
    return json({ ok: false, accepted: false, reason: "unauthorized" }, 401);
  }
  let body = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    body = {};
  }
  const handle = normalizeHandle(body.handle || "");
  const lockId = String(body.lockId || "");
  const segmentNo = body.segmentNo;
  const checkpoint = body.checkpoint && typeof body.checkpoint === "object" ? body.checkpoint : null;
  if (!handle || !lockId) {
    return json({ ok: false, accepted: false, reason: "bad_request" }, 400);
  }
  const lock = await storeGet(env, rkeysFor(handle).lock);
  if (!lock || lock !== lockId) {
    return json({ ok: false, accepted: false, reason: "lock_mismatch" }, 409);
  }
  ctx.waitUntil(runRepliesCollectSegment(env, requestOrigin(req), handle, lockId, segmentNo, checkpoint));
  return json({ ok: true, accepted: true, reason: "continued" }, 202);
}



const AVATAR_HOSTS = new Set(["pbs.twimg.com", "abs.twimg.com"]);

async function serveAvatar(req) {
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  const raw = new URL(req.url).searchParams.get("url") || "";
  let target;
  try {
    target = new URL(raw);
  } catch {
    return new Response("bad url", { status: 400 });
  }
  if (target.protocol !== "https:" || !AVATAR_HOSTS.has(target.hostname)) {
    return new Response("host not allowed", { status: 400 });
  }
  const res = await fetch(target.toString(), {
    headers: { "User-Agent": "XStreetRefresh/1.0 (+https://x-following-houses.tiandi-zhang.workers.dev)" },
    cf: { cacheTtl: 86400, cacheEverything: true },
  });
  if (!res.ok) return new Response("fetch failed", { status: res.status === 404 ? 404 : 502 });
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/")) return new Response("not an image", { status: 400 });
  const headers = new Headers();
  headers.set("content-type", type);
  headers.set("cache-control", "public, max-age=86400");
  return new Response(res.body, { status: 200, headers });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/data.json" && req.method === "GET") return serveData(req, env);
    if ((path === "/api/refresh/status" && req.method === "GET") || (path === "/api/refresh" && req.method === "GET")) {
      const raw = url.searchParams.get("handle") || url.searchParams.get("me") || "";
      const handle = raw ? normalizeHandle(raw) : DEFAULT_HANDLE;
      if (raw && !handle) {
        return json(
          { ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" },
          400
        );
      }
      const h = handle || DEFAULT_HANDLE;
      try {
        const status = await clearStaleRunning(env, h);
        await maybeResumeStalled(env, ctx, requestOrigin(req), h, status);
        return json({ ok: true, status: await readStatus(env, h) });
      } catch (e) {
        try {
          return json({ ok: true, status: await readStatus(env, h) });
        } catch {
          return json({
            ok: true,
            status: {
              ...emptyStatus(),
              state: "running",
              message: "正在刷新，进度暂时读不完整",
              error: "",
            },
          });
        }
      }
    }
    if (path === "/api/refresh/log" && req.method === "GET") {
      const raw = url.searchParams.get("handle") || url.searchParams.get("me") || "";
      const handle = raw ? normalizeHandle(raw) : DEFAULT_HANDLE;
      if (raw && !handle) {
        return json(
          { ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" },
          400
        );
      }
      const h = handle || DEFAULT_HANDLE;
      return json({ ok: true, handle: h, log: await readLog(env, h), prev: await readPrevLog(env, h) });
    }
    if (path === "/log" || path === "/log/") {
      const asset = await env.ASSETS.fetch(new URL("/log.html", req.url));
      const headers = new Headers(asset.headers);
      headers.set("cache-control", "no-store, no-cache, must-revalidate");
      headers.set("content-type", "text/html; charset=utf-8");
      return new Response(asset.body, { status: asset.status, headers });
    }
    if (path === "/api/refresh/continue" && req.method === "POST") {
      return handleContinue(req, env, ctx);
    }

    if (path === "/replies" || path === "/replies/") {
      const asset = await env.ASSETS.fetch(new URL("/replies.html", req.url));
      const headers = new Headers(asset.headers);
      headers.set("cache-control", "no-store, no-cache, must-revalidate");
      headers.set("content-type", "text/html; charset=utf-8");
      return new Response(asset.body, { status: asset.status, headers });
    }
    if (path === "/x-link-preview") {
      const dest = new URL("/x-link-preview/", req.url);
      return Response.redirect(dest.toString(), 301);
    }
    if (path === "/x-link-preview/" || path === "/x-link-preview/index.html") {
      const asset = await env.ASSETS.fetch(new URL("/x-link-preview/index.html", req.url));
      const headers = new Headers(asset.headers);
      headers.set("cache-control", "no-store, no-cache, must-revalidate");
      headers.set("content-type", "text/html; charset=utf-8");
      return new Response(asset.body, { status: asset.status, headers });
    }
    if (path === "/api/replies" && req.method === "GET") return serveRepliesData(req, env);
    if (path === "/api/replies/rates" && req.method === "GET") return serveRepliesRates(req, env);
    if (path === "/api/replies/status" && req.method === "GET") return serveRepliesStatus(req, env, ctx);
    if (path === "/api/replies/refresh" && req.method === "POST") return startRepliesRefresh(req, env, ctx);
    if (path === "/api/replies/continue" && req.method === "POST") return handleRepliesContinue(req, env, ctx);
    if (path === "/api/replies/backfill-visitors" && req.method === "POST") return startRepliesVisitorBackfill(req, env, ctx);
    if (path === "/api/avatar" && req.method === "GET") return serveAvatar(req);
    if (path === "/api/refresh" && req.method === "POST") {
      const { handleRaw, targetRaw } = await readRefreshInput(req);
      const handle = handleRaw ? normalizeHandle(handleRaw) : DEFAULT_HANDLE;
      if (handleRaw && !handle) {
        return json(
          { ok: false, reason: "invalid_handle", message: "账号格式不对：只要 1–15 位字母、数字或下划线" },
          400
        );
      }
      const target = parseTarget(targetRaw, TARGET);
      if (!target.ok) {
        return json({ ok: false, reason: "invalid_target", message: "邻居数必须是 1–100 的整数" }, 400);
      }
      return startRefresh(env, ctx, requestOrigin(req), handle || DEFAULT_HANDLE, target.value);
    }
    return env.ASSETS.fetch(req);
  },
  // 定时续跑：临时补全若续跑链断了（页面没开、续跑请求失败），每分钟从存档接着跑
  async scheduled(event, env, ctx) {
    const h = VISITOR_BACKFILL_HANDLE;
    const cp = await rReadCheckpoint(env, h);
    if (!cp || !cp.visitorBackfill || !cp.lockId) return;
    const lock = await storeGet(env, rkeysFor(h).lock);
    if (lock && lock !== cp.lockId) return;
    const status = (await readJson(env, rkeysFor(h).status, null)) || {};
    const updated = Number(status.updated_at || 0);
    if (lock && updated && Date.now() - updated < STALL_RESUME_MS) return;
    if (!lock) await kvPut(env, rkeysFor(h).lock, cp.lockId, { expirationTtl: LOCK_TTL_S });
    ctx.waitUntil(runRepliesCollectSegment(env, "https://x-following-houses.tiandi-zhang.workers.dev", h, cp.lockId, cp.segmentNo || 0, cp));
  },
};
