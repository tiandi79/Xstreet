const BASE = "https://api.fxtwitter.com";
export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
export const HANDLE = "tiandi_zhang";
export const TARGET = 50;
export const MAX_OVERVIEW_AVATARS = 100;
export const OVERVIEW_AVATAR_CAP_MESSAGE = "今日互动总览的头像已满 100 个，后面的不会再去获取。";
const MAX_STATUS_PAGES = 30;
const MAX_CONV_PAGES = 20;
const MAX_LIST_PAGES = 90;
const MAX_RETRIES = 8;

// 单段墙钟预算：18–22 秒内停下来存档，留给写 KV 和触发下一段。
// 不要把全程采集放进同一次 waitUntil：HTTP Worker 在响应发出后约 30 秒会取消后台任务。
export const SEGMENT_BUDGET_MS = 20000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class CollectSuspend extends Error {
  constructor() {
    super("collect_suspend");
    this.name = "CollectSuspend";
  }
}

export function createBudget(ms = SEGMENT_BUDGET_MS) {
  const started = Date.now();
  const limit = Number(ms);
  const unlimited = !Number.isFinite(limit) || limit <= 0;
  let workUnits = 0;
  return {
    started,
    limit: unlimited ? Infinity : limit,
    noteWork() {
      workUnits += 1;
    },
    elapsed() {
      return Date.now() - started;
    },
    remaining() {
      if (unlimited) return Infinity;
      return limit - (Date.now() - started);
    },
    shouldYield(reserveMs = 0) {
      if (unlimited) return false;
      // 本段至少做完 1 个单位，避免空转续跑死循环。
      if (workUnits === 0) return false;
      return Date.now() - started >= Math.max(0, limit - (reserveMs || 0));
    },
  };
}

export function shanghaiDayBounds(now = Date.now()) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(now)).filter((p) => p.type !== "literal").map((p) => [p.type, p.value])
  );
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);
  const start = Date.UTC(y, m - 1, d, 0, 0, 0) / 1000 - 8 * 3600;
  return { start, end: start + 86400, day: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
}

export function shanghaiDayBoundsFromDay(day) {
  const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const start = Date.UTC(y, mo - 1, d, 0, 0, 0) / 1000 - 8 * 3600;
  return { start, end: start + 86400, day: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
}

// X 推文 snowflake：毫秒 = (id >> 22) + 1288834974657。id 超过 2^53，必须用 BigInt。
const TWITTER_SNOWFLAKE_EPOCH_MS = 1288834974657n;

export function snowflakeTimestampSeconds(id) {
  const s = String(id == null ? "" : id).trim();
  if (!/^\d{15,20}$/.test(s)) return 0;
  try {
    const ms = (BigInt(s) >> 22n) + TWITTER_SNOWFLAKE_EPOCH_MS;
    const sec = Number(ms / 1000n);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
  } catch {
    return 0;
  }
}

/** 推文时间（unix 秒）：优先接口 created_timestamp，没有再用推文 id 还原。取不到返回 0。 */
export function tweetTimestampSeconds(t) {
  if (!t || typeof t !== "object") return 0;
  const direct = Number(t.created_timestamp);
  if (Number.isFinite(direct) && direct > 0) return direct > 1e12 ? Math.floor(direct / 1000) : direct;
  return snowflakeTimestampSeconds(t.id);
}

export function shanghaiDayFromTs(ts) {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  const ms = n > 1e12 ? n : n * 1000;
  return shanghaiDayBounds(ms).day;
}

export function formatShanghai(ms = Date.now()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(ms)).filter((p) => p.type !== "literal").map((p) => [p.type, p.value])
  );
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second} Asia/Shanghai`;
}

export function avatar400(url) {
  if (!url) return "";
  return String(url).replace(/_(normal|bigger|mini|reasonably_small|200x200|x96|x400)\./, "_400x400.");
}

function handleOf(obj) {
  if (!obj || typeof obj !== "object") return "";
  return String(obj.screen_name || obj.handle || "").trim().replace(/^@/, "");
}

function userFromAuthor(author) {
  if (!author || typeof author !== "object") return null;
  const handle = handleOf(author);
  if (!handle) return null;
  const followers = Math.max(0, Math.round(Number(author.followers) || 0));
  return {
    handle,
    name: String(author.name || handle).trim() || handle,
    followers,
    avatar_url: avatar400(author.avatar_url || ""),
  };
}

function slimAuthor(author) {
  if (!author || typeof author !== "object") return null;
  return {
    screen_name: author.screen_name || author.handle || "",
    handle: author.handle || author.screen_name || "",
    name: author.name || "",
    followers: author.followers || 0,
    avatar_url: author.avatar_url || "",
  };
}

function slimTweet(t) {
  if (!t || typeof t !== "object") return t;
  return {
    id: t.id,
    created_timestamp: t.created_timestamp,
    replies: t.replies,
    replying_to: t.replying_to || null,
    author: slimAuthor(t.author),
  };
}

function slimUser(u) {
  if (!u || typeof u !== "object") return u;
  return {
    rank: u.rank,
    handle: u.handle,
    name: u.name,
    followers: u.followers,
    avatar_url: u.avatar_url,
    via: u.via,
  };
}

export function initCheckpoint({ handle = HANDLE, target = TARGET, lockId = "", now = Date.now() } = {}) {
  const { start, end, day } = shanghaiDayBounds(now);
  return {
    v: 1,
    handle: String(handle || HANDLE).replace(/^@+/, ""),
    target: Math.round(Number(target) || TARGET),
    lockId: String(lockId || ""),
    day,
    start,
    end,
    stage: "profile",
    segmentNo: 0,
    me: null,
    statusView: 0,
    statusPass: 0,
    statusCursor: null,
    statusPage: 0,
    statusViewHadResults: false,
    tweets: [],
    tweetIndex: {},
    originals: [],
    replyIndex: 0,
    convCursor: null,
    convPage: 0,
    convSeenIds: [],
    following: [],
    seenUsers: [],
    profiles: {},
    step1: 0,
    step2: 0,
    step3: 0,
    backfillPrepared: false,
    backfillMissing: [],
    backfillFillIndex: 0,
    followFillCursor: null,
    followFillPage: 0,
    followFillEmptyRetries: 0,
    followFillQueue: [],
    followFillQueueIndex: 0,
    seededCount: 0,
    seededHandles: [],
  };
}

function cloneSeedUser(u, rank) {
  const handle = String(u && u.handle || "").trim().replace(/^@+/, "");
  if (!handle) return null;
  return slimUser({
    rank,
    handle,
    name: String((u && u.name) || handle).trim() || handle,
    followers: Math.max(0, Math.round(Number(u && u.followers) || 0)),
    avatar_url: avatar400((u && u.avatar_url) || ""),
    via: u && u.via,
  });
}

// 用已发布街区播种检查点：保留已有邻居顺序，只在后面追加新人。不复制互关标记。
export function seedCheckpointFromExisting(existing, { handle, target, lockId = "", now = Date.now() } = {}) {
  const h = String(handle || (existing && existing.me && existing.me.handle) || HANDLE).replace(/^@+/, "");
  const cp = initCheckpoint({ handle: h, target, lockId, now });
  const src = existing && Array.isArray(existing.following) ? existing.following : [];
  const following = [];
  const seenUsers = [];
  for (const u of src) {
    const row = cloneSeedUser(u, following.length + 1);
    if (!row) continue;
    const key = row.handle.toLowerCase();
    if (seenUsers.includes(key)) continue;
    seenUsers.push(key);
    following.push(row);
  }
  cp.following = following;
  cp.seenUsers = seenUsers;
  cp.seededCount = following.length;
  cp.seededHandles = [...seenUsers];
  if (existing && existing.step1_count != null && existing.step1_count !== "") {
    cp.step1 = Math.max(0, Math.round(Number(existing.step1_count) || 0));
  }
  if (existing && existing.step2_count != null && existing.step2_count !== "") {
    cp.step2 = Math.max(0, Math.round(Number(existing.step2_count) || 0));
  }
  if (existing && existing.step3_count != null && existing.step3_count !== "") {
    cp.step3 = Math.max(0, Math.round(Number(existing.step3_count) || 0));
  }
  if (existing && existing.me) {
    const me = userFromAuthor(existing.me) || cloneSeedUser(existing.me, 0);
    if (me) {
      cp.me = {
        handle: me.handle,
        name: me.name,
        followers: me.followers,
        avatar_url: me.avatar_url,
      };
    }
  }
  cp.target = Math.round(Number(target) || TARGET);
  const existingTarget = Math.round(Number(existing && existing.target) || 0);
  if (following.length >= cp.target) {
    cp.stage = "done";
  } else if (cp.me && existingTarget >= cp.target) {
    // 同一目标已经采过今天的互动，人数不够时只从关注时间线补，不重拉帖子。
    cp.stage = "followfill";
  } else if (cp.me) {
    cp.stage = "statuses";
  }
  return cp;
}

let currentHooks = { onStage: null, onLog: null, budget: null, onCheckpoint: null };

async function emitLog(partial) {
  if (!currentHooks.onLog) return;
  try {
    await currentHooks.onLog({
      t: Date.now(),
      level: "info",
      ...partial,
    });
  } catch (e) {
    console.warn("emitLog failed", e);
  }
}

async function persistCheckpoint() {
  if (!currentHooks.onCheckpoint || !currentHooks.checkpoint) return;
  try {
    await currentHooks.onCheckpoint(currentHooks.checkpoint);
  } catch (e) {
    console.warn("onCheckpoint failed", e);
  }
}

function checkYield(reserveMs = 0) {
  const budget = currentHooks.budget;
  if (budget && budget.shouldYield(reserveMs)) throw new CollectSuspend();
}

function addCollectWarning(cp, code, message) {
  if (!cp || !message) return;
  if (!Array.isArray(cp.collectWarnings)) cp.collectWarnings = [];
  const key = `${String(code || "")}|${String(message)}`;
  if (cp.collectWarnings.some((w) => `${String(w.code || "")}|${String(w.message || "")}` === key)) return;
  cp.collectWarnings.push({ code: String(code || ""), message: String(message) });
}

function publicCollectWarnings(cp) {
  return (Array.isArray(cp && cp.collectWarnings) ? cp.collectWarnings : [])
    .map((w) => ({ code: String((w && w.code) || ""), message: String((w && w.message) || "") }))
    .filter((w) => w.message);
}

function postLabel(post) {
  const text = String((post && (post.text || post.raw_text)) || "").replace(/\s+/g, " ").trim();
  if (text) return text.length > 24 ? `${text.slice(0, 24)}…` : text;
  const id = post && post.id ? String(post.id) : "";
  return id ? `帖子 ${id}` : "某条主贴";
}

function noteConversationFail(cp, post) {
  if (!cp) return;
  if (!Array.isArray(cp.failedConversations)) cp.failedConversations = [];
  const label = postLabel(post);
  if (!cp.failedConversations.includes(label)) cp.failedConversations.push(label);
}

function flushConversationWarnings(cp, kind) {
  const failed = Array.isArray(cp && cp.failedConversations) ? cp.failedConversations : [];
  if (!failed.length) return;
  const shown = failed.slice(0, 3).join("、") + (failed.length > 3 ? ` 等 ${failed.length} 条` : "");
  if (kind === "street") {
    addCollectWarning(cp, "conversation_failed", `由于接口问题，部分主贴的会话没拉到，今天回过你的邻居可能不全（${shown}）。这批数据可能不对。`);
  } else {
    addCollectWarning(cp, "conversation_failed", `由于接口问题，部分主贴的会话没拉到，谁回了你可能不完整（${shown}）。这批数据可能不对。`);
  }
}

async function sleepBudgeted(ms) {
  const budget = currentHooks.budget;
  if (!budget || !Number.isFinite(budget.limit) || budget.limit === Infinity) {
    await sleep(ms);
    return;
  }
  if (budget.shouldYield()) throw new CollectSuspend();
  const rem = budget.remaining();
  if (rem < 250) throw new CollectSuspend();
  await sleep(Math.min(ms, Math.max(0, rem - 200)));
  if (budget.shouldYield()) throw new CollectSuspend();
}

function fxOpts(retriesOrOpts) {
  if (retriesOrOpts && typeof retriesOrOpts === "object") return retriesOrOpts;
  return { retries: retriesOrOpts == null ? MAX_RETRIES : retriesOrOpts };
}

async function fxGet(path, params, retriesOrOpts = MAX_RETRIES) {
  const opts = fxOpts(retriesOrOpts);
  const retries = Math.max(1, opts.retries ?? MAX_RETRIES);
  const timeoutMs = opts.timeoutMs ?? 12000;
  const backoffMax = opts.backoffMax ?? 20000;
  const url = new URL(BASE + path);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v != null && v !== "") url.searchParams.set(k, String(v));
    }
  }
  const qs = url.searchParams.toString();
  const shown = qs ? `${path}?${qs}` : path;
  let lastErr = "";
  await emitLog({ event: "request_start", message: `请求 ${shown}`, path: shown, attempt: 1, retries });
  for (let i = 0; i < retries; i++) {
    // 重试或下一请求前，如果本段时间不够就挂起，由下一段接着试；不要在这里把未完成当成失败。
    checkYield(Math.min(4000, timeoutMs));
    const started = Date.now();
    try {
      const res = await fetch(url.toString(), {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (currentHooks.budget) currentHooks.budget.noteWork();
      const duration_ms = Date.now() - started;
      if (res.status === 204) {
        await emitLog({ event: "request_ok", message: `${shown} → 204（空）`, path: shown, status: 204, duration_ms, attempt: i + 1 });
        return { status: 204, data: null };
      }
      if (res.status === 404) {
        const data = await res.json().catch(() => null);
        const hint = data && data.message ? ` ${data.message}` : "";
        const notFound = /user not found/i.test(String((data && data.message) || ""));
        lastErr = "HTTP 404" + hint;
        // 明确的「用户不存在」不要重试，否则会在资料阶段空转很久，页面像卡住。
        if (notFound || i === retries - 1) {
          await emitLog({ event: notFound ? "request_ok" : "request_fail", level: "warn", message: `${shown} → 404${hint}，用时 ${duration_ms}ms`, path: shown, status: 404, duration_ms, attempt: i + 1, retries });
          return { status: 404, data };
        }
        await emitLog({ event: "retry", level: "warn", message: `${shown} 返回 404${hint}，${duration_ms}ms，准备第 ${i + 2}/${retries} 次`, path: shown, status: 404, duration_ms, attempt: i + 1, retries });
        if (currentHooks.onStage && opts.stageMessage) {
          await currentHooks.onStage(opts.stage || "request", `${opts.stageMessage}（第 ${i + 2} 次重试）`, opts.progress);
        }
        await sleepBudgeted(400 + Math.random() * 300);
        continue;
      }
      if (res.status === 429 || res.status === 401 || res.status >= 500) {
        lastErr = "HTTP " + res.status;
        await emitLog({ event: "retry", level: "warn", message: `${shown} 返回 ${res.status}，${duration_ms}ms，准备第 ${i + 2}/${retries} 次`, path: shown, status: res.status, duration_ms, attempt: i + 1, retries });
        if (currentHooks.onStage && opts.stageMessage) {
          await currentHooks.onStage(opts.stage || "request", `${opts.stageMessage}（第 ${i + 2} 次重试）`, opts.progress);
        }
        await sleepBudgeted(Math.min(backoffMax, 600 * 2 ** i + Math.random() * 400));
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`fxtwitter ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = await res.json();
      const n = data && Array.isArray(data.results) ? data.results.length : (data && data.user ? 1 : 0);
      await emitLog({ event: "request_ok", message: `${shown} → ${res.status}，${duration_ms}ms${n ? `，${n} 条` : ""}`, path: shown, status: res.status, duration_ms, attempt: i + 1, count: n });
      return { status: res.status, data };
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      if (currentHooks.budget) currentHooks.budget.noteWork();
      const duration_ms = Date.now() - started;
      lastErr = e && e.message ? e.message : String(e);
      const timeout = /timeout|aborted|abort/i.test(lastErr);
      if (i === retries - 1) {
        await emitLog({ event: "request_fail", level: "error", message: `${shown} 失败：${lastErr}，用时 ${duration_ms}ms`, path: shown, duration_ms, attempt: i + 1, retries, timeout });
        break;
      }
      await emitLog({ event: "retry", level: "warn", message: `${shown} ${timeout ? "超时" : "出错"}：${lastErr}，${duration_ms}ms，准备第 ${i + 2}/${retries} 次`, path: shown, duration_ms, attempt: i + 1, retries, timeout });
      if (currentHooks.onStage && opts.stageMessage) {
        await currentHooks.onStage(opts.stage || "request", `${opts.stageMessage}（第 ${i + 2} 次重试）`, opts.progress);
      }
      await sleepBudgeted(Math.min(backoffMax, 600 * 2 ** i + Math.random() * 400));
    }
  }
  throw new Error(`fxtwitter ${path} failed after retries: ${lastErr}`);
}

function upsertTweet(cp, t) {
  const tid = String(t && t.id || "");
  if (!tid) return false;
  if (!cp.tweets) cp.tweets = [];
  if (!cp.tweetIndex) cp.tweetIndex = {};
  const slim = slimTweet(t);
  if (cp.kind === "replies") {
    slim.text = String(t.text || t.raw_text || slim.text || "").replace(/\s+/g, " ").trim();
    slim.url = t.url || slim.url || "";
  }
  const prevIdx = cp.tweetIndex[tid];
  if (prevIdx == null) {
    cp.tweetIndex[tid] = cp.tweets.length;
    cp.tweets.push(slim);
    return true;
  }
  const prev = cp.tweets[prevIdx];
  if (prev && !prev.replying_to && slim.replying_to) return false;
  cp.tweets[prevIdx] = slim;
  return true;
}

function rememberAuthor(cp, author) {
  const u = userFromAuthor(author);
  if (!u) return;
  if (!cp.profiles) cp.profiles = {};
  cp.profiles[u.handle.toLowerCase()] = u;
}

export function addUser(cp, u, src) {
  const key = String(u && u.handle || "").toLowerCase();
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : "";
  if (!key || key === meKey) return false;
  if (!Array.isArray(cp.seenUsers)) cp.seenUsers = [];
  if (!Array.isArray(cp.following)) cp.following = [];
  if (cp.seenUsers.includes(key)) return false;
  cp.seenUsers.push(key);
  cp.following.push(slimUser({
    rank: cp.following.length + 1,
    handle: u.handle,
    name: u.name,
    followers: u.followers,
    avatar_url: u.avatar_url,
    via: src,
  }));
  return true;
}

function isUserNotFound(status, data) {
  const msg = String((data && data.message) || "");
  if (/user not found/i.test(msg)) return true;
  return !!(status === 404 && data && !Array.isArray(data.results) && !data.user);
}

async function fetchProfile(handle) {
  const paths = [
    `/2/profile/${encodeURIComponent(handle)}`,
    `/${encodeURIComponent(handle)}`,
  ];
  let sawNotFound = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const path of paths) {
      const { status, data } = await fxGet(path, null, {
        retries: attempt === 0 ? 2 : 4,
        timeoutMs: 8000,
        stage: "profile",
        stageMessage: `正在读取 @${handle} 的账号资料`,
        progress: 4,
      });
      if (data && data.user) return data.user;
      if (isUserNotFound(status, data)) {
        throw new Error(`找不到 @${handle}，这个账号不存在。有的时候是接口问题。`);
      }
      sawNotFound = sawNotFound || !!(data && !data.user);
    }
    await sleepBudgeted(500 + Math.random() * 400);
  }
  if (sawNotFound) {
    throw new Error(`找不到 @${handle}，这个账号不存在。有的时候是接口问题。`);
  }
  throw new Error(`读取 @${handle} 的账号资料失败`);
}

const STATUS_VIEWS = [
  { withReplies: true, label: "正在拉今天的帖和评论" },
  { withReplies: false, label: "正在拉今天的原帖" },
];

async function runStatuses(cp, onStage) {
  while (cp.statusView < STATUS_VIEWS.length) {
    const view = STATUS_VIEWS[cp.statusView];
    const viewDone = await paginateStatusesResume(cp, view, onStage);
    if (!viewDone) return;
    if (!cp.statusViewHadResults && cp.statusPass === 0) {
      cp.statusPass = 1;
      cp.statusCursor = null;
      cp.statusPage = 0;
      await persistCheckpoint();
      await sleepBudgeted(800);
      continue;
    }
    cp.statusView += 1;
    cp.statusPass = 0;
    cp.statusCursor = null;
    cp.statusPage = 0;
    cp.statusViewHadResults = false;
    await persistCheckpoint();
  }
  buildOriginals(cp);
  cp.stage = "replies";
  await persistCheckpoint();
}

async function paginateStatusesResume(cp, view, onStage) {
  const handle = cp.handle;
  const start = cp.start;
  let cursor = cp.statusCursor || null;
  for (let page = cp.statusPage || 0; page < MAX_STATUS_PAGES; page++) {
    checkYield();
    if (onStage) await onStage("statuses", `${view.label}（第 ${page + 1} 页）`, Math.min(90, 8 + page * 4));
    const params = { count: 100, with_replies: view.withReplies ? "true" : "false" };
    if (cursor) params.cursor = cursor;
    const { status, data } = await fxGet(`/2/profile/${encodeURIComponent(handle)}/statuses`, params);
    const results = (data && data.results) || [];
    if (status === 204 || status === 404 || !data || !results.length) {
      if (page > 0) {
        addCollectWarning(cp, "statuses_incomplete", "由于接口问题，今天的帖和评论可能没拉全，街区邻居名单可能不全。这批数据可能不对。");
      }
      cp.statusCursor = cursor;
      cp.statusPage = page;
      await persistCheckpoint();
      return true;
    }
    const ownerTs = [];
    let added = 0;
    for (const t of results) {
      if (upsertTweet(cp, t)) added += 1;
      if (handleOf(t.author).toLowerCase() === handle.toLowerCase()) {
        const ts = Number(t.created_timestamp || 0);
        if (ts) ownerTs.push(ts);
      }
    }
    if (added > 0 || results.length > 0) cp.statusViewHadResults = true;
    const hitStart = !!(ownerTs.length && Math.min(...ownerTs) < start);
    const next = data.cursor && data.cursor.bottom;
    const done = hitStart || !next || next === cursor;
    cursor = done ? cursor : next;
    cp.statusCursor = cursor;
    cp.statusPage = done ? page : page + 1;
    await persistCheckpoint();
    if (done) return true;
    await sleepBudgeted(120);
  }
  return true;
}

function buildOriginals(cp) {
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : "";
  const tweets = Array.isArray(cp.tweets) ? cp.tweets : [];
  const isTodayOwner = (t) => {
    if (handleOf(t.author).toLowerCase() !== meKey) return false;
    const ts = Number(t.created_timestamp || 0);
    return ts >= cp.start && ts < cp.end;
  };
  const originals = [];
  const seenOrig = new Set();
  for (const t of tweets) {
    if (!isTodayOwner(t)) continue;
    if (t.replying_to) continue;
    const tid = String(t.id || "");
    if (!tid || seenOrig.has(tid)) continue;
    seenOrig.add(tid);
    originals.push(t);
  }
  originals.sort((a, b) => Number(a.created_timestamp || 0) - Number(b.created_timestamp || 0));
  cp.originals = originals.map((item) => slimReplyOriginal(item, cp.handle) || slimTweet(item));
  for (const t of tweets) rememberAuthor(cp, t.author);
}

async function runReplies(cp, onStage) {
  const originals = Array.isArray(cp.originals) ? cp.originals : [];
  const target = cp.target;
  if (onStage && (cp.replyIndex || 0) === 0 && !cp.convCursor) {
    await onStage("replies", "正在看谁回了", 35);
  }
  for (let i = cp.replyIndex || 0; i < originals.length; i++) {
    if ((cp.following || []).length >= target) break;
    const post = originals[i];
    if (onStage) {
      await onStage(
        "replies",
        `正在看谁回了（${i + 1}/${originals.length}）`,
        35 + Math.floor((40 * i) / Math.max(1, originals.length))
      );
    }
    if (Number(post.replies || 0) === 0) {
      cp.replyIndex = i + 1;
      cp.convCursor = null;
      cp.convPage = 0;
      cp.convSeenIds = [];
      await persistCheckpoint();
      continue;
    }
    try {
      const done = await paginateConversationResume(cp, post);
      if (!done) return;
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      console.warn("conversation failed", post.id, e);
      noteConversationFail(cp, post);
    }
    cp.replyIndex = i + 1;
    cp.convCursor = null;
    cp.convPage = 0;
    cp.convSeenIds = [];
    await persistCheckpoint();
  }
  flushConversationWarnings(cp, "street");
  cp.stage = "backfill";
  await persistCheckpoint();
}

async function paginateConversationResume(cp, post) {
  const statusId = String((post && typeof post === "object" && post.id) || post || "");
  const seen = new Set(Array.isArray(cp.convSeenIds) ? cp.convSeenIds : []);
  let cursor = cp.convCursor || null;
  for (let i = cp.convPage || 0; i < MAX_CONV_PAGES; i++) {
    checkYield();
    const params = cursor ? { cursor } : null;
    const { status, data } = await fxGet(`/2/conversation/${encodeURIComponent(String(statusId))}`, params);
    if (status === 204 || status === 404 || !data) {
      if (i === 0 && Number((post && post.replies) || 0) > 0) noteConversationFail(cp, post);
      cp.convCursor = cursor;
      cp.convPage = i;
      cp.convSeenIds = [...seen];
      await persistCheckpoint();
      return true;
    }
    const replies = data.replies || [];
    if (!replies.length) {
      cp.convCursor = cursor;
      cp.convPage = i;
      cp.convSeenIds = [...seen];
      await persistCheckpoint();
      return true;
    }
    let added = 0;
    for (const t of replies) {
      const tid = String(t.id || "");
      if (tid && seen.has(tid)) continue;
      if (tid) seen.add(tid);
      added += 1;
      rememberAuthor(cp, t.author);
      const u = userFromAuthor(t.author);
      if (!u) continue;
      if (addUser(cp, u, "step1")) {
        cp.step1 = (cp.step1 || 0) + 1;
        if ((cp.following || []).length >= cp.target) {
          cp.convCursor = cursor;
          cp.convPage = i;
          cp.convSeenIds = [...seen];
          await persistCheckpoint();
          return true;
        }
      }
    }
    const next = data.cursor && data.cursor.bottom;
    const done = !next || next === cursor || added === 0;
    cursor = done ? cursor : next;
    cp.convCursor = cursor;
    cp.convPage = done ? i : i + 1;
    cp.convSeenIds = [...seen];
    await persistCheckpoint();
    if (done) return true;
    await sleepBudgeted(120);
  }
  return true;
}

async function runBackfill(cp, onStage) {
  if ((cp.following || []).length >= cp.target) {
    cp.stage = "done";
    await persistCheckpoint();
    return;
  }
  if (!cp.backfillPrepared) {
    if (onStage) await onStage("backfill", "正在补我今天回复过的人", 80);
    const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : "";
    const tweets = Array.isArray(cp.tweets) ? cp.tweets : [];
    const myReplies = [];
    const seenReplyIds = new Set();
    for (const t of tweets) {
      if (handleOf(t.author).toLowerCase() !== meKey) continue;
      const ts = Number(t.created_timestamp || 0);
      if (ts < cp.start || ts >= cp.end) continue;
      if (!t.replying_to) continue;
      const tid = String(t.id || "");
      if (tid && seenReplyIds.has(tid)) continue;
      if (tid) seenReplyIds.add(tid);
      myReplies.push(t);
    }
    myReplies.sort((a, b) => Number(a.created_timestamp || 0) - Number(b.created_timestamp || 0));
    const missing = [];
    const seenUsers = new Set(cp.seenUsers || []);
    for (const t of myReplies) {
      if ((cp.following || []).length >= cp.target) break;
      const targetHandle = handleOf(t.replying_to);
      if (!targetHandle) continue;
      const key = targetHandle.toLowerCase();
      if (key === meKey || seenUsers.has(key)) continue;
      let u = (cp.profiles || {})[key];
      if (!u) {
        missing.push(targetHandle);
        u = { handle: targetHandle, name: targetHandle, followers: 0, avatar_url: "" };
      }
      if (addUser(cp, u, "step2")) {
        cp.step2 = (cp.step2 || 0) + 1;
        seenUsers.add(key);
      }
    }
    cp.backfillMissing = missing;
    cp.backfillFillIndex = 0;
    cp.backfillPrepared = true;
    await persistCheckpoint();
  }
  const missing = Array.isArray(cp.backfillMissing) ? cp.backfillMissing : [];
  for (let i = cp.backfillFillIndex || 0; i < missing.length; i++) {
    checkYield();
    const h = missing[i];
    try {
      const u = userFromAuthor(await fetchProfile(h));
      await sleepBudgeted(120);
      if (u) {
        if (!cp.profiles) cp.profiles = {};
        cp.profiles[u.handle.toLowerCase()] = u;
        for (const item of cp.following || []) {
          if (item.handle.toLowerCase() === u.handle.toLowerCase()) {
            item.name = u.name;
            item.followers = u.followers;
            item.avatar_url = u.avatar_url;
            break;
          }
        }
      }
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      console.warn("profile fill failed", h, e);
    }
    cp.backfillFillIndex = i + 1;
    await persistCheckpoint();
  }
  cp.stage = (cp.following || []).length >= cp.target ? "done" : "followfill";
  await persistCheckpoint();
}

// 关注时间线公开接口拿不到，只能查「他关注的人」最近有没有发帖，用这些活人补位。
const FOLLOW_LIVE_WINDOW_S = 7 * 86400;

function latestOwnerTweetTs(data, handle) {
  const results = (data && data.results) || [];
  const key = String(handle || "").toLowerCase();
  let max = 0;
  for (const t of results) {
    if (handleOf(t.author).toLowerCase() !== key) continue;
    const ts = Number(t.created_timestamp || 0);
    if (ts > max) max = ts;
  }
  return max;
}

async function runFollowFill(cp, onStage) {
  if ((cp.following || []).length >= cp.target) {
    cp.stage = "done";
    await persistCheckpoint();
    return;
  }
  const nowS = Date.now() / 1000;
  const liveAfter = nowS - FOLLOW_LIVE_WINDOW_S;
  const seen = new Set(cp.seenUsers || []);
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : "";
  let cursor = cp.followFillCursor || null;
  let emptyRetries = cp.followFillEmptyRetries || 0;
  let queue = Array.isArray(cp.followFillQueue) ? cp.followFillQueue : [];
  let qi = cp.followFillQueueIndex || 0;
  let listDone = false;

  const persistFill = async () => {
    cp.followFillEmptyRetries = emptyRetries;
    cp.followFillCursor = cursor;
    cp.followFillPage = cp.followFillPage || 0;
    cp.followFillQueue = queue;
    cp.followFillQueueIndex = qi;
    await persistCheckpoint();
  };

  const loadNextFollowingPage = async () => {
    const page = cp.followFillPage || 0;
    if (page >= MAX_LIST_PAGES) {
      listDone = true;
      return false;
    }
    const have = (cp.following || []).length;
    const progress = Math.min(96, 86 + Math.floor(page / 8));
    const stageMessage = `正在从关注时间线找最近发过帖的人（已有 ${have}/${cp.target}）`;
    checkYield();
    if (onStage) await onStage("followfill", stageMessage, progress);
    const params = { count: 100 };
    if (cursor) params.cursor = cursor;
    let status, data;
    try {
      ({ status, data } = await fxGet(`/2/profile/${encodeURIComponent(cp.handle)}/following`, params, {
        retries: 3,
        timeoutMs: 8000,
        backoffMax: 2000,
        stage: "followfill",
        stageMessage,
        progress,
      }));
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      emptyRetries += 1;
      await persistFill();
      if (emptyRetries >= 3) {
        addCollectWarning(cp, "followfill_incomplete", "由于接口问题，关注列表没拉全，后面补的邻居可能不全。这批数据可能不对。");
        listDone = true;
        return false;
      }
      await sleepBudgeted(400);
      return true;
    }
    const results = (data && data.results) || [];
    if (status === 204 || status === 404 || !data || !results.length) {
      emptyRetries += 1;
      await persistFill();
      if (emptyRetries >= 3) {
        addCollectWarning(cp, "followfill_incomplete", "由于接口问题，关注列表没拉全，后面补的邻居可能不全。这批数据可能不对。");
        listDone = true;
        return false;
      }
      await sleepBudgeted(400);
      return true;
    }
    emptyRetries = 0;
    const pageCandidates = [];
    for (const u of results) {
      const row = userFromAuthor(u);
      if (!row) continue;
      const key = row.handle.toLowerCase();
      if (!key || key === meKey || seen.has(key)) continue;
      pageCandidates.push(row);
    }
    const next = data.cursor && data.cursor.bottom;
    const done = !next || next === cursor;
    cursor = done ? cursor : next;
    cp.followFillPage = done ? page : page + 1;
    if (done && pageCandidates.length === 0) listDone = true;
    else if (done) listDone = true;
    queue = pageCandidates;
    qi = 0;
    await persistFill();
    if (!pageCandidates.length && done) return false;
    if (!pageCandidates.length) await sleepBudgeted(120);
    return true;
  };

  while ((cp.following || []).length < cp.target) {
    if (qi >= queue.length) {
      if (listDone) break;
      const more = await loadNextFollowingPage();
      if (!more && qi >= queue.length) break;
      continue;
    }
    const row = queue[qi];
    qi += 1;
    const have = (cp.following || []).length;
    if (onStage) {
      await onStage("followfill", `正在看 @${row.handle} 最近有没有发帖（已有 ${have}/${cp.target}）`, Math.min(96, 88));
    }
    checkYield();
    let live = false;
    let liveRow = row;
    try {
      const { status, data } = await fxGet(`/2/profile/${encodeURIComponent(row.handle)}/statuses`, {
        count: 5,
        with_replies: "true",
      }, {
        retries: 2,
        timeoutMs: 8000,
        backoffMax: 1500,
        stage: "followfill",
        stageMessage: `正在看 @${row.handle} 最近有没有发帖（已有 ${have}/${cp.target}）`,
        progress: Math.min(96, 88),
      });
      if (status !== 404 && data) {
        const ts = latestOwnerTweetTs(data, row.handle);
        if (ts >= liveAfter) {
          live = true;
          const fromTweet = data.results && data.results.find((t) => handleOf(t.author).toLowerCase() === row.handle.toLowerCase());
          const author = fromTweet && userFromAuthor(fromTweet.author);
          if (author) liveRow = author;
        }
      }
    } catch (e) {
      if (e && e.name === "CollectSuspend") {
        qi -= 1;
        await persistFill();
        throw e;
      }
    }
    if (live && addUser(cp, liveRow, "step3")) {
      seen.add(liveRow.handle.toLowerCase());
      cp.step3 = (cp.step3 || 0) + 1;
    }
    await persistFill();
    await sleepBudgeted(80);
    if ((cp.following || []).length >= cp.target) break;
  }
  cp.stage = "done";
  await persistCheckpoint();
}

function buildResult(cp) {
  const publicList = (cp.following || []).map((item) => {
    const row = {
      rank: item.rank,
      handle: item.handle,
      name: item.name,
      followers: item.followers,
      avatar_url: item.avatar_url,
    };
    return row;
  });
  const n = publicList.length;
  return {
    me: cp.me,
    source: `今天回过我的人，不足再补我今天回复过的人，再不足从关注时间线补 · ${cp.day} · n=${n}`,
    collected_at: formatShanghai(),
    step1_count: cp.step1 || 0,
    step2_count: cp.step2 || 0,
    step3_count: cp.step3 || 0,
    mutual_count: 0,
    target: cp.target,
    day: cp.day,
    originals_today: (cp.originals || []).length,
    following: publicList,
    warnings: publicCollectWarnings(cp),
  };
}

async function runStage(cp, onStage) {
  if (cp.stage === "profile") {
    if (onStage) await onStage("profile", `正在读取 @${cp.handle} 的账号资料`, 4);
    const profile = await fetchProfile(cp.handle);
    const me = userFromAuthor(profile);
    if (!me) throw new Error("profile missing screen_name");
    cp.me = me;
    cp.stage = "statuses";
    if (onStage) await onStage("statuses", `账号已确认，正在按 ${cp.target} 位邻居拉今天的帖`, 10);
    await persistCheckpoint();
  }
  if (cp.stage === "statuses") await runStatuses(cp, onStage);
  if (cp.stage === "replies") await runReplies(cp, onStage);
  if (cp.stage === "backfill") await runBackfill(cp, onStage);
  if (cp.stage === "followfill") await runFollowFill(cp, onStage);
  // 旧检查点若停在 mutual：人数不够则改走关注时间线补人，够了就收尾。
  if (cp.stage === "mutual") {
    cp.stage = (cp.following || []).length >= cp.target ? "done" : "followfill";
    await persistCheckpoint();
    if (cp.stage === "followfill") await runFollowFill(cp, onStage);
  }
  if (cp.stage === "done") {
    if (onStage) await onStage("done", "完成", 100);
    return buildResult(cp);
  }
  return null;
}

// 跑一段采集：时间到了就返回 checkpoint，由 Worker 另开请求续跑。
// 不要在调用方的同一个 waitUntil 里循环把剩余段全部跑完。
export async function collectStreetSegment({
  checkpoint,
  handle = HANDLE,
  target = TARGET,
  lockId = "",
  budgetMs = SEGMENT_BUDGET_MS,
  existingData,
  seed,
  onStage: userOnStage,
  onLog,
  onCheckpoint,
} = {}) {
  const existing = existingData || seed || null;
  let cp;
  if (checkpoint && typeof checkpoint === "object") {
    cp = checkpoint;
  } else if (existing) {
    cp = seedCheckpointFromExisting(existing, { handle, target, lockId });
  } else {
    cp = initCheckpoint({ handle, target, lockId });
  }
  if (!cp.handle) cp.handle = handle;
  if (!cp.target) cp.target = target;
  if (lockId && !cp.lockId) cp.lockId = lockId;
  const budget = createBudget(budgetMs);
  const prevHooks = currentHooks;
  function topUpMessage(message) {
    const n = Number(cp.seededCount || 0);
    if (!(n > 0 && cp.target > n)) return message;
    const prefix = `已有 ${n} 位邻居，正在补到 ${cp.target} 位`;
    const text = String(message || "");
    if (!text) return prefix;
    if (text.includes("已有") && text.includes("正在补到")) return text;
    return `${prefix}。${text}`;
  }
  async function onStage(stage, message, progress) {
    const shown = topUpMessage(message);
    await emitLog({ event: "stage", stage, message: shown, progress });
    if (userOnStage) await userOnStage(stage, shown, progress);
  }
  currentHooks = { onStage, onLog, budget, onCheckpoint, checkpoint: cp };
  try {
    const data = await runStage(cp, onStage);
    if (data) return { done: true, data, checkpoint: cp };
    return { done: false, checkpoint: cp };
  } catch (e) {
    if (e && e.name === "CollectSuspend") {
      return { done: false, checkpoint: cp };
    }
    await emitLog({
      event: "error",
      level: "error",
      stage: "error",
      message: e && e.message ? e.message : String(e),
    });
    throw e;
  } finally {
    currentHooks = prevHooks;
  }
}

export async function collectStreet({ handle = HANDLE, target = TARGET, onStage, onLog, onCheckpoint } = {}) {
  let checkpoint = initCheckpoint({ handle, target });
  // 本地一次性跑完全程时不限段预算；线上 Worker 必须走 collectStreetSegment。
  while (true) {
    const result = await collectStreetSegment({
      checkpoint,
      handle,
      target,
      budgetMs: 0,
      onStage,
      onLog,
      onCheckpoint,
    });
    if (result.done) return result.data;
    checkpoint = result.checkpoint;
  }
}

function replyTargetHandle(t) {
  const r = t && t.replying_to;
  if (!r) return "";
  if (typeof r === "string") return String(r).trim().replace(/^@/, "");
  return handleOf(r);
}

function meKeyOf(cp) {
  return cp && cp.me && cp.me.handle
    ? String(cp.me.handle).toLowerCase()
    : String((cp && cp.handle) || "").toLowerCase();
}

function countOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.round(n));
}

function replyStatusId(replyingTo) {
  if (!replyingTo || typeof replyingTo !== "object") return "";
  const raw = replyingTo.status;
  const status = typeof raw === "number" && Number.isSafeInteger(raw)
    ? String(raw)
    : String(raw == null ? "" : raw).trim();
  if (/^\d{2,20}$/.test(status)) return status;
  const url = String(replyingTo.url || "");
  const matched = url.match(/\/status(?:es)?\/(\d{2,20})(?:\D|$)/);
  return matched ? matched[1] : "";
}

// 记到 cp.profiles，供 buildRepliesExtras 本地合并。不写 cp.tweets。
function rememberReplyAuthor(cp, author, fallbackHandle) {
  if (!cp || !author || typeof author !== "object") return;
  const handle = String(fallbackHandle || handleOf(author) || "").trim().replace(/^@+/, "");
  const key = handle.toLowerCase();
  if (!key || key === meKeyOf(cp)) return;
  if (!cp.profiles || typeof cp.profiles !== "object" || Array.isArray(cp.profiles)) cp.profiles = {};
  const prev = cp.profiles[key] && typeof cp.profiles[key] === "object" ? cp.profiles[key] : {};
  const avatar = avatar400(author.avatar_url || "");
  const rawName = String(author.name || "").trim();
  const followers = countOrNull(author.followers);
  const following = countOrNull(author.following);
  const next = {
    handle: prev.handle || handle,
    name: (rawName && rawName.toLowerCase() !== key) ? rawName : (prev.name || rawName || handle),
    avatar_url: avatar || prev.avatar_url || "",
  };
  if (followers != null) next.followers = followers;
  else if (Number.isFinite(prev.followers)) next.followers = prev.followers;
  if (following != null) next.following = following;
  else if (Number.isFinite(prev.following)) next.following = prev.following;
  cp.profiles[key] = next;
}

function replyAuthorAvatar(cp, handle) {
  const key = String(handle || "").replace(/^@+/, "").toLowerCase();
  if (!key || !cp) return "";
  const found = [];
  if (cp.profiles && cp.profiles[key]) found.push(cp.profiles[key]);
  if (cp.repliedToMe && cp.repliedToMe[key]) found.push(cp.repliedToMe[key]);
  for (const u of cp.previousRateUsers || []) {
    if (handleOf(u).toLowerCase() === key) found.push(u);
  }
  for (const u of cp.following || []) {
    if (String((u && u.handle) || "").toLowerCase() === key) found.push(u);
  }
  for (const t of cp.tweets || []) {
    if (handleOf(t && t.author).toLowerCase() === key) found.push(t.author);
  }
  for (const u of found) {
    const url = String((u && u.avatar_url) || "").trim();
    if (url) return url;
  }
  return "";
}

function todayReplyTargets(cp, extraTweets) {
  const meKey = meKeyOf(cp);
  const targets = new Map();
  const take = (t) => {
    if (!t || handleOf(t.author).toLowerCase() !== meKey) return;
    const ts = Number(t.created_timestamp || 0);
    if (!(ts >= cp.start && ts < cp.end)) return;
    if (!t.replying_to) return;
    const handle = replyTargetHandle(t).replace(/^@+/, "");
    const key = handle.toLowerCase();
    if (!key || key === meKey || targets.has(key)) return;
    targets.set(key, handle);
  };
  for (const t of (cp && cp.tweets) || []) take(t);
  for (const t of extraTweets || []) take(t);
  return targets;
}

// 同一页已经返回、但不会收进 cp.tweets 的旧帖：作者若是我今天回过的人，只用 author 补资料。
export function noteReplyTargetAuthors(cp, results) {
  if (!cp || !Array.isArray(results) || !results.length) return;
  const targets = todayReplyTargets(cp, results);
  if (!targets.size) return;
  for (const t of results) {
    const key = handleOf(t && t.author).toLowerCase();
    if (!key || !targets.has(key)) continue;
    rememberReplyAuthor(cp, t.author, targets.get(key));
  }
}


export function limitOverviewAvatars(users, limit = MAX_OVERVIEW_AVATARS) {
  const list = Array.isArray(users) ? users : [];
  const cap = Math.max(0, Math.round(Number(limit) || 0));
  const allowed = new Set();
  return list.map((u) => {
    if (!u || typeof u !== "object") return u;
    const key = String(u.handle || u.screen_name || "").trim().replace(/^@+/, "").toLowerCase();
    if (!key) {
      return u.avatar_url ? { ...u, avatar_url: "" } : u;
    }
    if (allowed.has(key) || allowed.size < cap) {
      allowed.add(key);
      return u;
    }
    if (!u.avatar_url) return u;
    return { ...u, avatar_url: "" };
  });
}

function overviewUserName(cp, handle, fallback) {
  const key = String(handle || "").replace(/^@+/, "").toLowerCase();
  const found = [];
  if (cp && cp.profiles && cp.profiles[key]) found.push(cp.profiles[key]);
  if (cp && cp.repliedToMe && cp.repliedToMe[key]) found.push(cp.repliedToMe[key]);
  for (const u of (cp && cp.previousRateUsers) || []) {
    if (handleOf(u).toLowerCase() === key) found.push(u);
  }
  for (const u of found) {
    const name = String((u && u.name) || "").trim();
    if (name && name.toLowerCase() !== key) return name;
  }
  return String(fallback || handle || "").trim() || handle;
}

export function overviewPriorityUsers(cp) {
  const meKey = meKeyOf(cp);
  const mine = new Set(((cp && cp.iRepliedTo) || []).map((h) => String(h || "").replace(/^@+/, "").toLowerCase()));
  const unreplied = [];
  const replied = [];
  const seen = new Set();
  for (const u of Object.values(repliedToMeToday(cp))) {
    const row = publicReplyUser(u);
    const key = String(row.handle || "").toLowerCase();
    if (!key || key === meKey || seen.has(key)) continue;
    seen.add(key);
    if (mine.has(key)) replied.push(row);
    else unreplied.push(row);
  }
  const byName = (a, b) => String(a.name || a.handle).localeCompare(String(b.name || b.handle), "zh");
  unreplied.sort(byName);
  replied.sort(byName);
  const outbound = [];
  const takeOutbound = (handle, fallbackName) => {
    const h = String(handle || "").replace(/^@+/, "");
    const key = h.toLowerCase();
    if (!key || key === meKey || seen.has(key)) return;
    seen.add(key);
    outbound.push({ handle: h, name: overviewUserName(cp, h, fallbackName || h) });
  };
  for (const t of (cp && cp.tweets) || []) {
    if (handleOf(t && t.author).toLowerCase() !== meKey) continue;
    const ts = Number(t.created_timestamp || 0);
    if (!(ts >= cp.start && ts < cp.end)) continue;
    if (!t.replying_to) continue;
    takeOutbound(replyTargetHandle(t).replace(/^@+/, ""));
  }
  for (const h of (cp && cp.iRepliedTo) || []) takeOutbound(h);
  outbound.sort(byName);
  return [...unreplied, ...replied, ...outbound];
}

export function overviewAvatarAllowedKeys(cp) {
  const allowed = new Set();
  for (const u of overviewPriorityUsers(cp)) {
    const key = String((u && u.handle) || "").replace(/^@+/, "").toLowerCase();
    if (!key) continue;
    if (allowed.size >= MAX_OVERVIEW_AVATARS) break;
    allowed.add(key);
  }
  return allowed;
}

function noteOverviewAvatarCap(cp) {
  if (!cp) return false;
  if (overviewPriorityUsers(cp).length <= MAX_OVERVIEW_AVATARS) return false;
  addCollectWarning(cp, "avatar_capped", OVERVIEW_AVATAR_CAP_MESSAGE);
  return true;
}

export function missingReplyAuthorJobs(cp) {
  const meKey = meKeyOf(cp);
  const miss = cp && cp.replyAuthorMiss && typeof cp.replyAuthorMiss === "object" && !Array.isArray(cp.replyAuthorMiss)
    ? cp.replyAuthorMiss
    : {};
  const jobs = [];
  const seen = new Set();
  for (const t of (cp && cp.tweets) || []) {
    if (handleOf(t.author).toLowerCase() !== meKey) continue;
    const ts = Number(t.created_timestamp || 0);
    if (!(ts >= cp.start && ts < cp.end)) continue;
    if (!t.replying_to) continue;
    const handle = replyTargetHandle(t).replace(/^@+/, "");
    const key = handle.toLowerCase();
    if (!key || key === meKey || seen.has(key)) continue;
    seen.add(key);
    if (replyAuthorAvatar(cp, key) || miss[key]) continue;
    jobs.push({ handle, key, statusId: replyStatusId(t.replying_to) });
  }
  const allowed = overviewAvatarAllowedKeys(cp);
  return jobs.filter((job) => allowed.has(job.key));
}

// 打开对方原帖。不用 /2/profile，失败返回 null，不抛给整次刷新。
export async function fetchStatusAuthor(statusId) {
  const id = String(statusId || "").trim();
  if (!/^\d{2,20}$/.test(id)) return null;
  const path = `/2/status/${encodeURIComponent(id)}`;
  const url = `${BASE}${path}`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    if (currentHooks.budget) currentHooks.budget.noteWork();
    if (res.status === 404 || res.status === 204 || !res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== "object") return null;
    const code = Number(data.code);
    if (Number.isFinite(code) && code >= 400) return null;
    const status = data.status && typeof data.status === "object" ? data.status : null;
    const tweet = data.tweet && typeof data.tweet === "object" ? data.tweet : null;
    const author = (status && status.author) || (tweet && tweet.author) || null;
    if (!author || typeof author !== "object") return null;
    return author;
  } catch (e) {
    if (e && e.name === "CollectSuspend") throw e;
    if (currentHooks.budget) currentHooks.budget.noteWork();
    return null;
  }
}

/** 日常刷新：返回上海时区「昨天 0 点」unix 秒（今天 start − 86400），即拉今天＋昨天共 2 天。
 * 不要把日常窗口扩到 since_day；只有一次性补漏（repair: true）才按 sinceDay 返回更早起点。
 * 不要在页面上为补漏做按钮。
 */
export function repliesHistoryStartForRefresh({ sinceDay, repair = false, now = Date.now() } = {}) {
  if (!repair) {
    const { start } = shanghaiDayBounds(now);
    return start - 86400;
  }
  const day = String(sinceDay || "").trim();
  if (!day) return undefined;
  const bounds = shanghaiDayBoundsFromDay(day);
  return bounds && Number.isFinite(bounds.start) ? bounds.start : undefined;
}

export function initRepliesCheckpoint({ handle = HANDLE, lockId = "", now = Date.now(), historyStart } = {}) {
  const { start, end, day } = shanghaiDayBounds(now);
  const hist = Number(historyStart);
  return {
    kind: "replies",
    v: 1,
    handle: String(handle || HANDLE).replace(/^@+/, ""),
    lockId: String(lockId || ""),
    day,
    start,
    end,
    historyStart: Number.isFinite(hist) && hist > 0 && hist < start ? hist : start,
    stage: "profile",
    segmentNo: 0,
    me: null,
    statusCursor: null,
    statusPage: 0,
    tweets: [],
    tweetIndex: {},
    originals: [],
    replyIndex: 0,
    convCursor: null,
    convPage: 0,
    convSeenIds: [],
    repliedToMe: {},
    iRepliedTo: [],
    profiles: {},
    replyAuthorsDone: false,
    replyAuthorMiss: {},
  };
}

function tweetSnippet(t) {
  return String((t && (t.text || t.raw_text)) || "").replace(/\s+/g, " ").trim();
}

function tweetUrl(t, handle) {
  if (t && t.url) return String(t.url);
  const id = t && t.id;
  if (!id || !handle) return "";
  return `https://x.com/${String(handle).replace(/^@+/, "")}/status/${id}`;
}

function slimReplyOriginal(t, handle) {
  if (!t || !t.id) return null;
  return {
    id: String(t.id),
    text: tweetSnippet(t),
    url: tweetUrl(t, handle),
  };
}

function publicReplyUser(u) {
  const handle = String(u && u.handle || "").replace(/^@+/, "");
  const posts = Array.isArray(u && u.posts) ? u.posts : [];
  return {
    handle,
    name: String((u && u.name) || handle).trim() || handle,
    avatar_url: avatar400((u && u.avatar_url) || ""),
    url: handle ? `https://x.com/${handle}` : "",
    posts,
  };
}

async function runRepliesProfile(cp, onStage) {
  if (cp.me && cp.me.handle) return;
  if (onStage) await onStage("profile", `正在读取 @${cp.handle} 的账号资料`, 4);
  let user;
  try {
    user = await fetchProfile(cp.handle);
  } catch (e) {
    if (e && e.name === "CollectSuspend") throw e;
    if (cp.visitorBackfill) {
      // 临时补全：资料接口失败也不中断，保存进度后下一段重试
      cp.backfillRetryCount = Number(cp.backfillRetryCount || 0) + 1;
      await persistCheckpoint();
      throw new CollectSuspend();
    }
    throw e;
  }
  const u = userFromAuthor(user);
  if (!u) throw new Error(`读取 @${cp.handle} 的账号资料失败`);
  cp.me = u;
  cp.stage = "statuses";
  await persistCheckpoint();
}

/** replies 专用：同一 URL 原样 cursor，404/204/空页固定等 1 秒再重试 5 次。不走 fxGet 的 URLSearchParams / 随机退避。 */
async function fetchRepliesStatusesPage(handle, cursor, { stageMessage, progress } = {}) {
  const path = `/2/profile/${encodeURIComponent(handle)}/statuses`;
  // cursor.bottom 原样拼接，避免 URLSearchParams 改写 + / = 等字符
  let url = `${BASE}${path}?count=100&with_replies=true`;
  if (cursor != null && cursor !== "") url += `&cursor=${cursor}`;
  const shown = url.slice(BASE.length);
  const maxRetries = 5;
  let lastStatus = 0;
  let lastData = null;
  await emitLog({ event: "request_start", message: `请求 ${shown}`, path: shown, attempt: 1, retries: maxRetries + 1 });
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      await emitLog({
        event: "retry",
        level: "warn",
        message: `${shown} 空页/404，等待 1 秒后第 ${attempt + 1}/${maxRetries + 1} 次`,
        path: shown,
        status: lastStatus,
        attempt: attempt + 1,
        retries: maxRetries + 1,
      });
      if (currentHooks.onStage && stageMessage) {
        await currentHooks.onStage("statuses", `${stageMessage}（第 ${attempt + 1} 次重试）`, progress);
      }
      await sleepBudgeted(1000);
    }
    checkYield(Math.min(4000, 12000));
    const started = Date.now();
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      if (currentHooks.budget) currentHooks.budget.noteWork();
      const duration_ms = Date.now() - started;
      if (res.status === 204 || res.status === 404) {
        lastStatus = res.status;
        lastData = res.status === 404 ? await res.json().catch(() => null) : null;
        await emitLog({
          event: "retry",
          level: "warn",
          message: `${shown} → ${res.status}，${duration_ms}ms`,
          path: shown,
          status: res.status,
          duration_ms,
          attempt: attempt + 1,
          retries: maxRetries + 1,
        });
        continue;
      }
      if (res.status === 429 || res.status === 401 || res.status >= 500) {
        lastStatus = res.status;
        lastData = null;
        await emitLog({
          event: "retry",
          level: "warn",
          message: `${shown} → ${res.status}，${duration_ms}ms，按同一地址重试`,
          path: shown,
          status: res.status,
          duration_ms,
          attempt: attempt + 1,
          retries: maxRetries + 1,
        });
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`fxtwitter ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = await res.json().catch(() => null);
      const results = (data && Array.isArray(data.results)) ? data.results : [];
      if (!results.length) {
        lastStatus = 200;
        lastData = data;
        await emitLog({
          event: "retry",
          level: "warn",
          message: `${shown} → 200 空 results，${duration_ms}ms`,
          path: shown,
          status: 200,
          duration_ms,
          attempt: attempt + 1,
          retries: maxRetries + 1,
        });
        continue;
      }
      await emitLog({
        event: "request_ok",
        message: `${shown} → 200，${results.length} 条，用时 ${duration_ms}ms`,
        path: shown,
        status: 200,
        duration_ms,
        attempt: attempt + 1,
      });
      return { status: 200, data, results, exhausted: false };
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      lastStatus = 0;
      lastData = null;
      await emitLog({
        event: "retry",
        level: "warn",
        message: `${shown} 请求异常：${e && e.message ? e.message : e}`,
        path: shown,
        attempt: attempt + 1,
        retries: maxRetries + 1,
      });
    }
  }
  await emitLog({
    event: "request_fail",
    level: "warn",
    message: `${shown} 同一地址重试 ${maxRetries} 次后仍是 404/空页`,
    path: shown,
    status: lastStatus,
    attempt: maxRetries + 1,
    retries: maxRetries + 1,
  });
  return { status: lastStatus, data: lastData, results: [], exhausted: true };
}


/** 临时补全：时间线是否已经翻到 since_day 之前。用于空页/404 时结束往前翻，而不是原地重试。 */
export function backfillTimelinePassedSince(cp) {
  if (!cp || !cp.visitorBackfill) return false;
  if (cp.backfillPassedSince) return true;
  const sinceStart = Number(cp.backfillSinceStart) || 0;
  if (!(sinceStart > 0)) return false;
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : String(cp.handle || "").toLowerCase();
  for (const t of Array.isArray(cp.tweets) ? cp.tweets : []) {
    if (handleOf(t.author).toLowerCase() !== meKey) continue;
    const ts = tweetTimestampSeconds(t);
    if (ts > 0 && ts < sinceStart) return true;
  }
  return false;
}

/** 临时补全：时间线某一页拿不到内容时怎么处理。
 * "end" = 接口 200 且明确没有下一页（时间线到底）；"retry" = 保存进度、下一段重试同一页；"ok" = 正常有内容。 */
export function backfillStatusesPageAction({ exhausted, status, resultsLength, noNext }) {
  const empty = !!exhausted || status === 204 || status === 404 || !resultsLength;
  if (!empty) return "ok";
  if (noNext && status === 200) return "end";
  return "retry";
}

/** 临时补全：会话某一页。404/204/无数据 → 重试。
 * 200 且回复为空 → 这条会话到底。FxTwitter 在没有更多回复时仍会给一个每次都变的 bottom cursor，
 * 不能因为还有下一页标记就重试同一页（主人 2026-12-09 16:49）。 */
export function backfillConversationPageAction({ status, hasData, repliesLength, nextCursor, cursor }) {
  if (status === 204 || status === 404 || !hasData) return "retry";
  if (!repliesLength) return "end";
  return "ok";
}

async function runRepliesStatuses(cp, onStage) {
  const handle = cp.handle;
  const start = cp.start;
  const end = cp.end;
  const hist = Number(cp.historyStart);
  const backfill = !!cp.visitorBackfill;
  // 临时补全（2026-12-09 主人 16:18）：只补 since_day（2026-11-30）当天及之后发出的主贴。
  // 更早发出的主贴下面即使后来有人评论，也不管。时间线翻到 since_day 之前就停，不再翻到底。
  const sinceStart = backfill ? (Number(cp.backfillSinceStart) || 0) : 0;
  const windowStart = backfill
    ? (sinceStart > 0 ? sinceStart : 0)
    : (Number.isFinite(hist) && hist > 0 && hist < start ? hist : start);
  const maxPages = backfill ? Infinity : MAX_STATUS_PAGES;
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : String(cp.handle || "").toLowerCase();
  let cursor = cp.statusCursor || null;
  let stopReason = "";
  for (let page = cp.statusPage || 0; page < maxPages; page++) {
    checkYield();
    // 存档里已经有 since_day 之前的主人帖：不必再请求这一页空页，直接结束往前翻
    if (backfill && backfillTimelinePassedSince(cp)) {
      stopReason = "passed_since_day";
      break;
    }
    // 2 天窗口（只往回 1 天）用「今天和昨天」；更早才叫「回填漏记」
    const daysBack = windowStart < start ? Math.round((start - windowStart) / 86400) : 0;
    const stageMessage = backfill
      ? `临时补全：正在往前拉主贴时间线（第 ${page + 1} 页）`
      : daysBack > 1
      ? `正在拉今天的帖和评论，并回填漏记的天数（第 ${page + 1} 页）`
      : daysBack === 1
        ? `正在拉今天和昨天的帖和评论（第 ${page + 1} 页）`
        : `正在拉今天的帖和评论（第 ${page + 1} 页）`;
    const progress = Math.min(40, 8 + page * 4);
    if (onStage) await onStage("statuses", stageMessage, progress);
    const { status, data, results, exhausted } = await fetchRepliesStatusesPage(handle, cursor, {
      stageMessage,
      progress,
    });
    const next = data && data.cursor ? data.cursor.bottom : null;
    const noNext = next == null || next === "";
    // 规则 3/4：404、204、空 results 重试耗尽 → 停，保留已收窗口内的帖
    if (exhausted || status === 204 || status === 404 || !results.length) {
      if (backfill) {
        // 已经收到 since_day 之前的帖，说明时间线已翻过记录起点。空页/404 不再原地重试，进入打开会话。
        if (backfillTimelinePassedSince(cp)) {
          stopReason = "passed_since_day";
          break;
        }
        // 还没翻到 since_day：接口失败不跳过，保存进度后下一段重试同一页
        if (backfillStatusesPageAction({ exhausted, status, resultsLength: results.length, noNext }) === "end") {
          stopReason = "no_next_cursor";
          break;
        }
        cp.statusCursor = cursor;
        cp.statusPage = page;
        cp.backfillRetryCount = Number(cp.backfillRetryCount || 0) + 1;
        if (onStage) await onStage("statuses", `${stageMessage}：接口没返回，保存进度后继续重试`, progress);
        await persistCheckpoint();
        throw new CollectSuspend();
      }
      cp.statusCursor = cursor;
      cp.statusPage = page;
      stopReason = "rule4_empty_or_404";
      break;
    }
    // 规则 2：本页确实有帖，但没有任何回填窗口内的帖（不限作者）→ 停，本页不收
    const hasInWindow = results.some((t) => {
      const ts = Number(t.created_timestamp || 0);
      return ts >= windowStart && ts < end;
    });
    if (!hasInWindow) {
      cp.statusCursor = cursor;
      cp.statusPage = page;
      stopReason = "rule2_no_today";
      break;
    }
    // 规则 1：窗口内与更旧帖混排也继续；把 [historyStart, 今天结束) 的帖按 id 收进 cp.tweets
    // 今天的红绿圈 / originals / iRepliedTo 仍只看 [cp.start, cp.end)，见 buildRepliesOriginalsAndMine
    noteReplyTargetAuthors(cp, results);
    for (const t of results) {
      const ts = Number(t.created_timestamp || 0) || tweetTimestampSeconds(t);
      if (backfill) {
        // 临时补全只收 since_day 当天及之后、主人自己的帖（含我的回复）。更早发出的主贴不留，也不打开其会话。
        if (ts > 0 && sinceStart > 0 && ts < sinceStart) cp.backfillPassedSince = true;
        if (handleOf(t.author).toLowerCase() !== meKey) continue;
        if (sinceStart > 0 && ts < sinceStart) continue;
        if (ts >= end) continue;
        upsertTweet(cp, t);
        continue;
      }
      if (ts >= windowStart && ts < end) upsertTweet(cp, t);
    }
    // 没有下一页 token 时无法再翻；不用 next===cursor / 条数判断收齐
    if (noNext) {
      cp.statusCursor = cursor;
      cp.statusPage = page;
      stopReason = "no_next_cursor";
      await persistCheckpoint();
      break;
    }
    cursor = next;
    cp.statusCursor = cursor;
    cp.statusPage = page + 1;
    await persistCheckpoint();
    await sleepBudgeted(120);
  }
  if (!stopReason && !backfill && (cp.statusPage || 0) >= MAX_STATUS_PAGES) {
    stopReason = "max_pages";
  }
  if (stopReason) cp.statusStopReason = stopReason;
  if (stopReason === "rule4_empty_or_404" || stopReason === "max_pages") {
    addCollectWarning(cp, "statuses_incomplete", "由于接口问题，拉帖和评论没有拉全。今天的名单和去回天数可能不全，这批数据可能不对。");
  }
  buildRepliesOriginalsAndMine(cp);
  cp.stage = "conversations";
  await persistCheckpoint();
}

/** 第 2 步（打开主贴会话看谁回了主人）的起点：上海时区昨天 0 点，且不早于本次 historyStart。
 * 日常刷新 historyStart = 昨天 0 点 → 今天＋昨天。不要扩到 since_day 全量回填。 */
export function repliesConversationWindowStart(cp) {
  // 临时补全按钮：只打开 since_day（2026-11-30）当天及之后发出的主贴会话。更早发出的主贴不管。
  if (cp && cp.visitorBackfill) {
    const since = Number(cp.backfillSinceStart) || 0;
    return since > 0 ? since : 0;
  }
  const todayStart = Number(cp && cp.start) || 0;
  const yesterdayStart = todayStart - 86400;
  const hist = Number(cp && cp.historyStart);
  if (!Number.isFinite(hist) || hist <= 0 || hist >= todayStart) return todayStart;
  return Math.max(hist, yesterdayStart);
}

export function buildRepliesOriginalsAndMine(cp) {
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : String(cp.handle || "").toLowerCase();
  const tweets = Array.isArray(cp.tweets) ? cp.tweets : [];
  const originals = [];
  const seenOrig = new Set();
  const convOriginals = [];
  const seenConv = new Set();
  const convStart = repliesConversationWindowStart(cp);
  const iReplied = [];
  const seenReplyTo = new Set();
  for (const t of tweets) {
    if (handleOf(t.author).toLowerCase() !== meKey) continue;
    const ts = Number(t.created_timestamp || 0) || tweetTimestampSeconds(t);
    if (ts >= convStart && ts < cp.end && !t.replying_to) {
      const cid = String(t.id || "");
      if (cid && !seenConv.has(cid)) {
        seenConv.add(cid);
        convOriginals.push(t);
      }
    }
    if (ts < cp.start || ts >= cp.end) continue;
    if (!t.replying_to) {
      const tid = String(t.id || "");
      if (tid && !seenOrig.has(tid)) {
        seenOrig.add(tid);
        originals.push(t);
      }
      continue;
    }
    const target = replyTargetHandle(t);
    const key = target.toLowerCase();
    if (!key || key === meKey || seenReplyTo.has(key)) continue;
    seenReplyTo.add(key);
    iReplied.push(key);
  }
  const byTs = (a, b) => Number(a.created_timestamp || 0) - Number(b.created_timestamp || 0);
  originals.sort(byTs);
  convOriginals.sort(byTs);
  // cp.originals 仍只放今天的主贴（originals_today / 今日展示不变）；会话另用 conversationOriginals（今天＋昨天）
  cp.originals = originals.map(slimTweet);
  cp.conversationOriginals = convOriginals.map(slimTweet);
  cp.conversationIncludesYesterday = !cp.visitorBackfill && convStart < cp.start;
  cp.iRepliedTo = iReplied;
  if (!cp.repliedToMe) cp.repliedToMe = {};
}

/** 会话里存的对方回复落在哪个上海日历日：回复时间（created_timestamp 或 id 还原），取不到再看所属主贴时间。 */
export function visitorReplyShanghaiDay(reply, post) {
  const replyTs = tweetTimestampSeconds(reply);
  if (replyTs) return shanghaiDayFromTs(replyTs);
  const postTs = tweetTimestampSeconds(post);
  if (postTs) return shanghaiDayFromTs(postTs);
  return "";
}

/** 取 cp.repliedToMe 中只含指定上海日回复的副本（不改 cp）。时间完全取不到的，按今天算（兼容旧数据）。 */
export function repliedToMeForDay(cp, day) {
  const want = String(day || "");
  const today = String((cp && cp.day) || "");
  const out = {};
  for (const [key, u] of Object.entries((cp && cp.repliedToMe) || {})) {
    if (!u || typeof u !== "object") continue;
    const posts = Array.isArray(u.posts) ? u.posts : [];
    if (!posts.length) {
      if (want === today) out[key] = u;
      continue;
    }
    const keptPosts = [];
    for (const post of posts) {
      if (!post || typeof post !== "object") continue;
      const replies = Array.isArray(post.replies) ? post.replies : [];
      if (!replies.length) {
        const d = visitorReplyShanghaiDay(null, post) || today;
        if (d === want) keptPosts.push(post);
        continue;
      }
      const kept = replies.filter((r) => (visitorReplyShanghaiDay(r, post) || today) === want);
      if (kept.length) keptPosts.push({ ...post, replies: kept });
    }
    if (keptPosts.length) out[key] = { ...u, posts: keptPosts };
  }
  return out;
}

export function repliedToMeToday(cp) {
  return repliedToMeForDay(cp, String((cp && cp.day) || ""));
}

async function runRepliesConversations(cp, onStage) {
  // 今天＋昨天发出的主贴（旧 checkpoint 没有 conversationOriginals 时退回只看今天）
  const originals = Array.isArray(cp.conversationOriginals)
    ? cp.conversationOriginals
    : (Array.isArray(cp.originals) ? cp.originals : []);
  const backfill = !!cp.visitorBackfill;
  const convLabel = backfill
    ? `临时补全：正在打开 ${cp.backfillSinceDay || "记录起点"} 以来主贴的会话`
    : cp.conversationIncludesYesterday ? "正在看谁回了今天和昨天的主贴" : "正在看谁回了今天的主贴";
  if (onStage && (cp.replyIndex || 0) === 0 && !cp.convCursor) {
    await onStage("conversations", convLabel, 45);
  }
  if (!cp.repliedToMe) cp.repliedToMe = {};
  for (let i = cp.replyIndex || 0; i < originals.length; i++) {
    const post = originals[i];
    if (onStage) {
      await onStage(
        "conversations",
        `${convLabel}（${i + 1}/${originals.length}）`,
        45 + Math.floor((50 * i) / Math.max(1, originals.length))
      );
    }
    if (Number(post.replies || 0) === 0 && !backfill) {
      cp.replyIndex = i + 1;
      cp.convCursor = null;
      cp.convPage = 0;
      cp.convSeenIds = [];
      await persistCheckpoint();
      continue;
    }
    try {
      const done = await paginateRepliesConversation(cp, post);
      if (!done) return;
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      console.warn("replies conversation failed", post.id, e);
      if (backfill) {
        // 临时补全：这一条主贴的会话没拉到，不跳过；保存进度，下一段重试同一条
        cp.backfillRetryCount = Number(cp.backfillRetryCount || 0) + 1;
        await persistCheckpoint();
        await sleepBudgeted(1000);
        throw new CollectSuspend();
      }
      noteConversationFail(cp, post);
    }
    cp.replyIndex = i + 1;
    cp.convCursor = null;
    cp.convPage = 0;
    cp.convSeenIds = [];
    await persistCheckpoint();
  }
  flushConversationWarnings(cp, "replies");
  cp.stage = "done";
  await persistCheckpoint();
}

async function paginateRepliesConversation(cp, post) {
  const statusId = String(post && post.id || "");
  const postInfo = slimReplyOriginal(post, cp.handle);
  if (postInfo) {
    const postTs = tweetTimestampSeconds(post);
    if (postTs) postInfo.created_timestamp = postTs;
  }

  const seen = new Set(Array.isArray(cp.convSeenIds) ? cp.convSeenIds : []);
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : String(cp.handle || "").toLowerCase();
  const backfill = !!cp.visitorBackfill;
  let cursor = cp.convCursor || null;
  // 临时补全：会话翻页不设 20 页上限，直到接口明确没有下一页
  const maxPages = backfill ? Infinity : MAX_CONV_PAGES;
  for (let i = cp.convPage || 0; i < maxPages; i++) {
    checkYield();
    const params = cursor ? { cursor } : null;
    const { status, data } = await fxGet(`/2/conversation/${encodeURIComponent(String(statusId))}`, params, {
      retries: 3,
      timeoutMs: 8000,
      backoffMax: 2000,
      stage: "conversations",
    });
    if (status === 204 || status === 404 || !data) {
      if (backfill && backfillConversationPageAction({ status, hasData: !!data, repliesLength: 0, nextCursor: null, cursor }) === "retry") {
        // 临时补全：404/204 不当成「没有回复」，保存进度后下一段重试同一页
        cp.backfillRetryCount = Number(cp.backfillRetryCount || 0) + 1;
        cp.convCursor = cursor;
        cp.convPage = i;
        cp.convSeenIds = [...seen];
        await persistCheckpoint();
        await sleepBudgeted(1000);
        throw new CollectSuspend();
      }
      if (i === 0 && Number((post && post.replies) || 0) > 0) noteConversationFail(cp, post);
      cp.convCursor = cursor;
      cp.convPage = i;
      cp.convSeenIds = [...seen];
      await persistCheckpoint();
      return true;
    }
    const replies = data.replies || [];
    if (!replies.length) {
      if (backfill) {
        // 200 空回复页：这条会话到底，接着下一条。不因会变的下一页标记重试同一页
        const emptyNext = data.cursor && data.cursor.bottom;
        if (backfillConversationPageAction({ status, hasData: true, repliesLength: 0, nextCursor: emptyNext, cursor }) === "retry") {
          cp.backfillRetryCount = Number(cp.backfillRetryCount || 0) + 1;
          cp.convCursor = cursor;
          cp.convPage = i;
          cp.convSeenIds = [...seen];
          await persistCheckpoint();
          await sleepBudgeted(1000);
          throw new CollectSuspend();
        }
        cp.convCursor = cursor;
        cp.convPage = i;
        cp.convSeenIds = [...seen];
        await persistCheckpoint();
        return true;
      }
      if (i === 0 && Number((post && post.replies) || 0) > 0) noteConversationFail(cp, post);
      cp.convCursor = cursor;
      cp.convPage = i;
      cp.convSeenIds = [...seen];
      await persistCheckpoint();
      return true;
    }
    let added = 0;
    for (const t of replies) {
      const tid = String(t.id || "");
      if (tid && seen.has(tid)) continue;
      if (tid) seen.add(tid);
      added += 1;
      const u = userFromAuthor(t.author);
      if (!u) continue;
      const key = u.handle.toLowerCase();
      if (!key || key === meKey) continue;
      if (!cp.repliedToMe[key]) cp.repliedToMe[key] = publicReplyUser(u);
      if (postInfo && postInfo.id) {
        const posts = Array.isArray(cp.repliedToMe[key].posts) ? cp.repliedToMe[key].posts : [];
        let found = posts.find((item) => String(item.id) === String(postInfo.id));
        if (!found) {
          found = { id: postInfo.id, text: postInfo.text || "", url: postInfo.url || "", replies: [] };
          if (postInfo.created_timestamp) found.created_timestamp = postInfo.created_timestamp;
          posts.push(found);
        } else if (!found.created_timestamp && postInfo.created_timestamp) {
          found.created_timestamp = postInfo.created_timestamp;
        }
        if (!Array.isArray(found.replies)) found.replies = [];
        const replyId = String(t.id || "");
        const replyText = tweetSnippet(t);
        if (replyId && !found.replies.some((item) => String(item.id) === replyId)) {
          // 记下对方这条回复的时间，供按上海日入账「对方来过」
          const replyTs = tweetTimestampSeconds(t);
          found.replies.push(replyTs ? { id: replyId, text: replyText, created_timestamp: replyTs } : { id: replyId, text: replyText });
        }
        cp.repliedToMe[key].posts = posts;
      }
    }
    const next = data.cursor && data.cursor.bottom;
    const done = !next || next === cursor || added === 0;
    cursor = done ? cursor : next;
    cp.convCursor = cursor;
    cp.convPage = done ? i : i + 1;
    cp.convSeenIds = [...seen];
    await persistCheckpoint();
    if (done) return true;
    await sleepBudgeted(120);
  }
  return true;
}

function buildRepliesResult(cp) {
  noteOverviewAvatarCap(cp);
  const mine = new Set((cp.iRepliedTo || []).map((h) => String(h || "").toLowerCase()));
  const unreplied = [];
  const replied = [];
  // replies:data 的「今天」只含上海当天来回的回复；昨天的回复只进昨天的日记录
  for (const u of Object.values(repliedToMeToday(cp))) {
    const row = publicReplyUser(u);
    if (!row.handle) continue;
    if (mine.has(row.handle.toLowerCase())) replied.push(row);
    else unreplied.push(row);
  }
  const byName = (a, b) => String(a.name || a.handle).localeCompare(String(b.name || b.handle), "zh");
  unreplied.sort(byName);
  replied.sort(byName);
  return {
    kind: "replies",
    handle: cp.handle,
    name: (cp.me && cp.me.name) || cp.handle,
    avatar_url: (cp.me && cp.me.avatar_url) || "",
    day: cp.day,
    collected_at: formatShanghai(),
    originals_today: (cp.originals || []).length,
    unreplied_count: unreplied.length,
    replied_count: replied.length,
    unreplied,
    replied,
    warnings: publicCollectWarnings(cp),
  };
}

async function runRepliesAuthorFill(cp, onStage) {
  if (!cp.replyAuthorMiss || typeof cp.replyAuthorMiss !== "object" || Array.isArray(cp.replyAuthorMiss)) {
    cp.replyAuthorMiss = {};
  }
  const capped = noteOverviewAvatarCap(cp);
  const jobs = missingReplyAuthorJobs(cp);
  if (!jobs.length) {
    if (capped && onStage) await onStage("replyAuthors", OVERVIEW_AVATAR_CAP_MESSAGE, 44);
    cp.replyAuthorsDone = true;
    cp.stage = "done";
    await persistCheckpoint();
    return;
  }
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    if (!overviewAvatarAllowedKeys(cp).has(job.key)) {
      if (onStage) await onStage("replyAuthors", OVERVIEW_AVATAR_CAP_MESSAGE, 44);
      break;
    }
    const progress = Math.min(44, 41 + Math.floor((3 * i) / Math.max(1, jobs.length)));
    if (onStage) {
      await onStage("replyAuthors", `正在补 @${job.handle} 的头像（${i + 1}/${jobs.length}）`, progress);
    }
    if (!job.statusId) {
      cp.replyAuthorMiss[job.key] = "no_status";
      await persistCheckpoint();
      continue;
    }
    // 本段剩余时间不够再开一条原帖请求时先挂起，下一段从还没头像的人继续。
    checkYield(8000);
    let author = null;
    try {
      author = await fetchStatusAuthor(job.statusId);
    } catch (e) {
      if (e && e.name === "CollectSuspend") throw e;
      author = null;
    }
    if (author) rememberReplyAuthor(cp, author, job.handle);
    if (!replyAuthorAvatar(cp, job.handle)) cp.replyAuthorMiss[job.key] = "fail";
    await persistCheckpoint();
    await sleepBudgeted(120);
  }
  cp.replyAuthorsDone = true;
  cp.stage = "done";
  await persistCheckpoint();
}

async function runRepliesAudit(cp, onStage) {
  if (cp.stage === "profile") await runRepliesProfile(cp, onStage);
  if (cp.stage === "statuses") await runRepliesStatuses(cp, onStage);
  if (cp.stage === "conversations") await runRepliesConversations(cp, onStage);
  if (cp.stage === "done" && !cp.replyAuthorsDone) {
    if (cp.visitorBackfill) {
      // 临时补全不改今日总览，不用补头像
      cp.replyAuthorsDone = true;
    } else {
      cp.stage = "replyAuthors";
      await persistCheckpoint();
    }
  }
  if (cp.stage === "replyAuthors") await runRepliesAuthorFill(cp, onStage);
  if (cp.stage === "done") {
    if (onStage) await onStage("done", "完成", 100);
    return buildRepliesResult(cp);
  }
  return null;
}

export async function collectRepliesSegment({
  checkpoint,
  handle = HANDLE,
  lockId = "",
  budgetMs = SEGMENT_BUDGET_MS,
  onStage: userOnStage,
  onLog,
  onCheckpoint,
} = {}) {
  let cp;
  if (checkpoint && typeof checkpoint === "object") {
    cp = checkpoint;
  } else {
    cp = initRepliesCheckpoint({ handle, lockId });
  }
  if (!cp.handle) cp.handle = handle;
  if (lockId && !cp.lockId) cp.lockId = lockId;
  if (!cp.kind) cp.kind = "replies";
  const budget = createBudget(budgetMs);
  const prevHooks = currentHooks;
  async function onStage(stage, message, progress) {
    await emitLog({ event: "stage", stage, message, progress });
    if (userOnStage) await userOnStage(stage, message, progress);
  }
  currentHooks = { onStage, onLog, budget, onCheckpoint, checkpoint: cp };
  try {
    const data = await runRepliesAudit(cp, onStage);
    if (data) return { done: true, data, checkpoint: cp };
    return { done: false, checkpoint: cp };
  } catch (e) {
    if (e && e.name === "CollectSuspend") {
      return { done: false, checkpoint: cp };
    }
    await emitLog({
      event: "error",
      level: "error",
      stage: "error",
      message: e && e.message ? e.message : String(e),
    });
    throw e;
  } finally {
    currentHooks = prevHooks;
  }
}

