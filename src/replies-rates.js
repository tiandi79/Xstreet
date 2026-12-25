/**
 * X互动助手「互动率」新功能（独立模块）。
 * 不修改 collect.js 里的旧 replies 算法；只从 checkpoint 另算。
 *
 * 口径：只统计我回过的人；当天有回/有来各算 1 天；
 * 累计互动率 = 对方来过的天数 / 我去回过的天数。
 */
import { avatar400, formatShanghai, shanghaiDayFromTs, limitOverviewAvatars, repliedToMeToday, visitorReplyShanghaiDay } from "./collect.js";

function handleOf(obj) {
  if (!obj || typeof obj !== "object") return "";
  return String(obj.screen_name || obj.handle || "").trim().replace(/^@/, "");
}

function replyTargetHandle(t) {
  const r = t && t.replying_to;
  if (!r) return "";
  if (typeof r === "string") return String(r).trim().replace(/^@/, "");
  return handleOf(r);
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

export function dayFlag(v) {
  return Math.max(0, Math.round(Number(v) || 0)) > 0 ? 1 : 0;
}

export function interactionRate(myDays, theirDays) {
  const my = Math.max(0, Math.round(Number(myDays) || 0));
  const their = Math.max(0, Math.round(Number(theirDays) || 0));
  if (my <= 0) {
    return { my_n: my, their_n: their, rate: null, rate_pct: null, rate_label: "暂无分数（我还没回过）" };
  }
  const rate = their / my;
  const rate_pct = Math.round(rate * 100);
  return { my_n: my, their_n: their, rate, rate_pct, rate_label: `${rate_pct}%` };
}

export const OUTBOUND_AUDIENCE_RATIO = 1.8;

function countOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.round(n));
}

/** Same 大V test as orange avatar row. Missing either count => not 大V. */
export function isOutboundAudienceBigV(u) {
  const followers = countOrNull(u && u.followers);
  const following = countOrNull(u && u.following);
  return followers != null && following != null &&
    following >= 0 && followers > following * OUTBOUND_AUDIENCE_RATIO;
}

/** Build handle-> {followers,following} from already-stored profile rows. */
export function audienceCountMap(sources) {
  const map = new Map();
  for (const src of sources || []) {
    const list = Array.isArray(src) ? src : (src && typeof src === "object" ? Object.values(src) : []);
    for (const u of list) {
      if (!u || typeof u !== "object") continue;
      const key = String(u.handle || u.screen_name || "").trim().replace(/^@+/, "").toLowerCase();
      if (!key) continue;
      const followers = countOrNull(u.followers);
      const following = countOrNull(u.following);
      if (followers == null && following == null) continue;
      const prev = map.get(key) || {};
      map.set(key, {
        ...(followers != null ? { followers } : (prev.followers != null ? { followers: prev.followers } : {})),
        ...(following != null ? { following } : (prev.following != null ? { following: prev.following } : {})),
      });
    }
  }
  return map;
}

/** Display/serve helper: copy followers/following onto rate users without touching my_n/their_n/rate. */
export function attachAudienceCounts(users, sources) {
  const map = audienceCountMap(sources);
  if (!Array.isArray(users) || (!map.size && !users.some((u) => countOrNull(u && u.followers) != null))) {
    return Array.isArray(users) ? users : [];
  }
  return users.map((u) => {
    if (!u || typeof u !== "object") return u;
    const key = String(u.handle || "").trim().replace(/^@+/, "").toLowerCase();
    const meta = (key && map.get(key)) || {};
    const followers = countOrNull(u.followers) != null ? countOrNull(u.followers) : countOrNull(meta.followers);
    const following = countOrNull(u.following) != null ? countOrNull(u.following) : countOrNull(meta.following);
    if (followers == null && following == null) return u;
    return {
      ...u,
      ...(followers != null ? { followers } : {}),
      ...(following != null ? { following } : {}),
    };
  });
}

function countTheirRepliesOnMyPosts(u) {
  let n = 0;
  for (const post of (u && Array.isArray(u.posts) ? u.posts : [])) {
    const replies = Array.isArray(post && post.replies) ? post.replies : [];
    n += replies.length;
  }
  return n;
}

/** 从 checkpoint.tweets 另记「我回了谁」；不碰 iRepliedTo。 */
export function buildMyRepliesDetail(cp) {
  const meKey = cp.me && cp.me.handle ? String(cp.me.handle).toLowerCase() : String(cp.handle || "").toLowerCase();
  const tweets = Array.isArray(cp.tweets) ? cp.tweets : [];
  const byUser = {};
  for (const t of tweets) {
    if (handleOf(t.author).toLowerCase() !== meKey) continue;
    const ts = Number(t.created_timestamp || 0);
    if (ts < cp.start || ts >= cp.end) continue;
    if (!t.replying_to) continue;
    const target = replyTargetHandle(t);
    const key = target.toLowerCase();
    if (!key || key === meKey) continue;
    const handle = target.replace(/^@+/, "") || key;
    if (!byUser[key]) {
      const r = t.replying_to && typeof t.replying_to === "object" ? t.replying_to : null;
      let url = (r && (r.profile_url || r.url)) || (handle ? `https://x.com/${handle}` : "");
      if (url && url.includes("/status/")) url = handle ? `https://x.com/${handle}` : "";
      byUser[key] = {
        handle,
        name: handle,
        avatar_url: "",
        url,
        my_reply_count: 0,
        my_replies: [],
      };
    }
    byUser[key].my_reply_count += 1;
    const replyId = String(t.id || "");
    if (replyId && !byUser[key].my_replies.some((item) => String(item.id) === replyId)) {
      const toStatus = t.replying_to && typeof t.replying_to === "object" ? String(t.replying_to.status || "") : "";
      const toUrl = t.replying_to && typeof t.replying_to === "object" ? String(t.replying_to.url || "") : "";
      byUser[key].my_replies.push({
        id: replyId,
        text: tweetSnippet(t),
        url: tweetUrl(t, cp.handle),
        to_status: toStatus,
        to_url: toUrl,
      });
    }
  }
  return byUser;
}

/**
 * 新结果：outbound_only + users_today（只含我回过的人，当天 my_day/their_day 各最多 1）。
 * 不进 replies:data。
 */
export function buildRepliesExtras(cp) {
  // Only local checkpoint / previously stored metadata; never fetch profiles here.
  const profiles = new Map();
  const sources = [
    ...(cp.previousRateUsers || []), ...Object.values(cp.profiles || {}),
    ...(cp.following || []), ...(cp.tweets || []).map(t => t.author),
    ...Object.values(cp.repliedToMe || {}),
  ];
  for (const u of sources) {
    const key = handleOf(u).toLowerCase();
    if (!key) continue;
    const prev = profiles.get(key) || {};
    profiles.set(key, {
      // Preserve cached audience counts across persists; never fetch profiles here.
      ...(Number.isFinite(u.followers) ? { followers: u.followers } : Number.isFinite(prev.followers) ? { followers: prev.followers } : {}),
      ...(Number.isFinite(u.following) ? { following: u.following } : Number.isFinite(prev.following) ? { following: prev.following } : {}),
      avatar_url: u.avatar_url || prev.avatar_url || "",
      name: u.name && u.name.toLowerCase() !== key ? u.name : (prev.name || u.name || key),
    });
  }
  const myByUser = buildMyRepliesDetail(cp);
  // 今日互动总览 / extras 的「今天」只算上海当天来回的回复；昨天主贴会话里昨天的回复不混进来
  const todayVisitors = repliedToMeToday(cp);
  const visitors = Object.fromEntries(Object.entries(todayVisitors).map(([h, u]) => [
    (handleOf(u) || h).toLowerCase(), u,
  ]));
  const visited = new Set(Object.keys(visitors));
  const byName = (a, b) => String(a.name || a.handle).localeCompare(String(b.name || b.handle), "zh");
  const outbound_only = [];
  const users_today = [];
  const mineHandles = new Set((cp.iRepliedTo || []).map(h => String(h).toLowerCase()));
  const came_today = Object.entries(todayVisitors).map(([key, u]) => ({
    ...u, handle: handleOf(u) || key,
    avatar_url: avatar400(u.avatar_url || (profiles.get(key.toLowerCase()) || {}).avatar_url || ""),
    ring: mineHandles.has((handleOf(u) || key).toLowerCase()) ? "came-replied" : "came-unreplied",
  })).sort((a, b) => Number(a.ring === "came-replied") - Number(b.ring === "came-replied") || byName(a, b));

  for (const [key, mineRow] of Object.entries(myByUser)) {
    const myReplyCount = Math.max(0, Math.round(Number(mineRow.my_reply_count) || 0));
    if (!dayFlag(myReplyCount)) continue;
    const came = visited.has(key);
    let theirReplyCount = 0;
    const metadata = profiles.get(key) || {};
    let avatar = mineRow.avatar_url || metadata.avatar_url || "";
    let name = metadata.name || mineRow.name || mineRow.handle;
    let url = mineRow.url || "";
    let posts = [];
    if (came && visitors[key]) {
      const u = visitors[key];
      theirReplyCount = countTheirRepliesOnMyPosts(u);
      avatar = u.avatar_url || avatar;
      name = u.name || name;
      url = u.url || url;
      posts = Array.isArray(u.posts) ? u.posts : [];
    }
    const my_day = 1;
    // 只要当天来过我主贴（在 repliedToMe 里）就算 1，不看条数，也不因回复正文没取到而算 0
    const their_day = came ? 1 : 0;
    const rateInfo = interactionRate(my_day, their_day);
    const row = {
      handle: String(mineRow.handle || "").replace(/^@+/, ""),
      name: String(name || mineRow.handle || "").trim() || key,
      avatar_url: avatar400(avatar || ""),
      url: url || `https://x.com/${String(mineRow.handle || "").replace(/^@+/, "")}`,
      ...(Number.isFinite(metadata.followers) ? { followers: metadata.followers } : {}),
      ...(Number.isFinite(metadata.following) ? { following: metadata.following } : {}),
      my_reply_count: myReplyCount,
      their_reply_on_my_post_count: theirReplyCount,
      my_day,
      their_day,
      my_replies: Array.isArray(mineRow.my_replies) ? mineRow.my_replies : [],
      posts,
      ...rateInfo,
    };
    users_today.push(row);
    if (!came) outbound_only.push(row);
  }
  outbound_only.sort(byName);
  users_today.sort(byName);
  const cameN = came_today.length;
  const cappedOverview = limitOverviewAvatars([...came_today, ...outbound_only]);
  return {
    kind: "replies_extras",
    handle: cp.handle,
    day: cp.day,
    collected_at: formatShanghai(),
    came_today: cappedOverview.slice(0, cameN),
    outbound_only: cappedOverview.slice(cameN),
    outbound_only_count: outbound_only.length,
    users_today,
    note: "互动率 = 对方来过我主贴的天数 ÷ 我去回过对方的天数。从上线后第一次刷新起按上海日历日累计，只统计我回过的人；同一天回几条都只算 1 天。刷新时会按已拉到的回复时间戳补记漏掉的去回天数。",
  };
}

export function buildRepliesDayRecord(extras) {
  const data = extras && typeof extras === "object" ? extras : null;
  if (!data) return null;
  const day = String(data.day || "");
  const handle = String(data.handle || "").replace(/^@+/, "");
  if (!day || !handle) return null;
  const src = Array.isArray(data.users_today) ? data.users_today : [];
  const seen = new Set();
  const users = [];
  for (const u of src) {
    const h = String((u && u.handle) || "").replace(/^@+/, "").toLowerCase();
    if (!h || seen.has(h)) continue;
    seen.add(h);
    const my_day = dayFlag(u.my_day != null ? u.my_day : (u.my_reply_count ?? u.my_n));
    if (!my_day) continue;
    const their_day = dayFlag(
      u.their_day != null ? u.their_day : (u.their_reply_on_my_post_count ?? u.their_n)
    );
    const followers = countOrNull(u.followers);
    const following = countOrNull(u.following);
    users.push({
      handle: String(u.handle || "").replace(/^@+/, ""),
      name: String(u.name || u.handle || "").trim() || h,
      avatar_url: avatar400(u.avatar_url || ""),
      url: u.url || `https://x.com/${String(u.handle || "").replace(/^@+/, "")}`,
      ...(followers != null ? { followers } : {}),
      ...(following != null ? { following } : {}),
      my_day: 1,
      their_day,
      my_reply_count: 1,
      their_reply_on_my_post_count: their_day,
    });
  }
  return {
    kind: "replies_day",
    handle,
    day,
    collected_at: data.collected_at || formatShanghai(),
    users,
  };
}

export function accumulateRepliesStats(prevStats, dayRecord) {
  const day = dayRecord && dayRecord.day ? String(dayRecord.day) : "";
  const handle = dayRecord && dayRecord.handle
    ? String(dayRecord.handle).replace(/^@+/, "")
    : (prevStats && prevStats.handle) || "";
  const emptyNote = "互动率 = 对方来过我主贴的天数 ÷ 我去回过对方的天数。从上线后第一次刷新起按上海日历日累计，只统计我回过的人。刷新时会按已拉到的回复时间戳补记漏掉的去回天数。";
  if (!day || !handle) {
    return prevStats && typeof prevStats === "object"
      ? prevStats
      : {
          kind: "replies_stats",
          handle: handle || "",
          updated_at: formatShanghai(),
          since_day: "",
          days: [],
          users: [],
          note: emptyNote,
        };
  }

  const daysSet = new Set(
    Array.isArray(prevStats && prevStats.days) ? prevStats.days.map(String) : []
  );
  const byUser = new Map();
  for (const u of (prevStats && Array.isArray(prevStats.users) ? prevStats.users : [])) {
    const key = String(u.handle || "").toLowerCase();
    if (!key) continue;
    const followers = countOrNull(u.followers);
    const following = countOrNull(u.following);
    byUser.set(key, {
      handle: String(u.handle || "").replace(/^@+/, ""),
      name: String(u.name || u.handle || "").trim(),
      avatar_url: avatar400(u.avatar_url || ""),
      url: u.url || "",
      ...(followers != null ? { followers } : {}),
      ...(following != null ? { following } : {}),
      my_n: Math.max(0, Math.round(Number(u.my_n) || 0)),
      their_n: Math.max(0, Math.round(Number(u.their_n) || 0)),
      days: Math.max(0, Math.round(Number(u.days) || 0)),
      last_day: String(u.last_day || ""),
      day_contrib: u.day_contrib && typeof u.day_contrib === "object" ? { ...u.day_contrib } : {},
    });
  }

  for (const row of byUser.values()) {
    const old = row.day_contrib && row.day_contrib[day];
    if (!old) continue;
    row.my_n = Math.max(0, row.my_n - dayFlag(old.my_n ?? old.my_day));
    row.their_n = Math.max(0, row.their_n - dayFlag(old.their_n ?? old.their_day));
    delete row.day_contrib[day];
    if (row.last_day === day) {
      const remain = Object.keys(row.day_contrib).sort();
      row.last_day = remain.length ? remain[remain.length - 1] : "";
    }
    row.days = Object.keys(row.day_contrib).length;
  }

  for (const u of (Array.isArray(dayRecord.users) ? dayRecord.users : [])) {
    const key = String(u.handle || "").toLowerCase();
    if (!key) continue;
    const my_day = dayFlag(u.my_day != null ? u.my_day : (u.my_reply_count ?? u.my_n));
    if (!my_day) continue;
    const their_day = dayFlag(
      u.their_day != null ? u.their_day : (u.their_reply_on_my_post_count ?? u.their_n)
    );
    let row = byUser.get(key);
    if (!row) {
      row = {
        handle: String(u.handle || "").replace(/^@+/, ""),
        name: String(u.name || u.handle || "").trim() || key,
        avatar_url: avatar400(u.avatar_url || ""),
        url: u.url || `https://x.com/${String(u.handle || "").replace(/^@+/, "")}`,
        my_n: 0,
        their_n: 0,
        days: 0,
        last_day: "",
        day_contrib: {},
      };
      byUser.set(key, row);
    }
    if (u.name) row.name = String(u.name).trim() || row.name;
    if (u.avatar_url) row.avatar_url = avatar400(u.avatar_url);
    if (u.url) row.url = u.url;
    {
      const followers = countOrNull(u.followers);
      const following = countOrNull(u.following);
      if (followers != null) row.followers = followers;
      if (following != null) row.following = following;
    }
    row.my_n += my_day;
    row.their_n += their_day;
    row.day_contrib[day] = { my_n: my_day, their_n: their_day, my_day, their_day };
    row.days = Object.keys(row.day_contrib).length;
    if (!row.last_day || day >= row.last_day) row.last_day = day;
  }

  daysSet.add(day);
  const days = [...daysSet].sort();
  const users = [];
  for (const row of byUser.values()) {
    if (row.my_n <= 0) continue;
    const rateInfo = interactionRate(row.my_n, row.their_n);
    users.push({
      handle: row.handle,
      name: row.name || row.handle,
      avatar_url: row.avatar_url || "",
      url: row.url || (row.handle ? `https://x.com/${row.handle}` : ""),
      ...(countOrNull(row.followers) != null ? { followers: countOrNull(row.followers) } : {}),
      ...(countOrNull(row.following) != null ? { following: countOrNull(row.following) } : {}),
      my_n: row.my_n,
      their_n: row.their_n,
      rate: rateInfo.rate,
      rate_pct: rateInfo.rate_pct,
      rate_label: rateInfo.rate_label,
      days: row.days,
      last_day: row.last_day,
      day_contrib: row.day_contrib,
    });
  }
  users.sort((a, b) => {
    const ar = a.rate == null ? -1 : a.rate;
    const br = b.rate == null ? -1 : b.rate;
    if (br !== ar) return br - ar;
    return String(a.name || a.handle).localeCompare(String(b.name || b.handle), "zh");
  });

  return {
    kind: "replies_stats",
    handle,
    updated_at: formatShanghai(),
    since_day: days[0] || day,
    latest_day: days[days.length - 1] || day,
    days,
    days_count: days.length,
    users,
    note: emptyNote,
  };
}



function profileMap(list) {
  const map = new Map();
  for (const u of list || []) {
    const handle = String((u && (u.handle || u.screen_name)) || "").trim().replace(/^@+/, "");
    const key = handle.toLowerCase();
    if (!key) continue;
    const prev = map.get(key) || {};
    const followers = countOrNull(u && u.followers);
    const following = countOrNull(u && u.following);
    map.set(key, {
      handle: handle || prev.handle || key,
      name: String((u && u.name) || prev.name || handle || key).trim() || key,
      avatar_url: avatar400((u && u.avatar_url) || prev.avatar_url || ""),
      url: (u && u.url) || prev.url || (handle ? `https://x.com/${handle}` : ""),
      ...(followers != null ? { followers } : (countOrNull(prev.followers) != null ? { followers: countOrNull(prev.followers) } : {})),
      ...(following != null ? { following } : (countOrNull(prev.following) != null ? { following: countOrNull(prev.following) } : {})),
    });
  }
  return map;
}

function slimDayUser(u, profiles) {
  const handle = String((u && (u.handle || u.screen_name)) || "").trim().replace(/^@+/, "");
  const key = handle.toLowerCase();
  const meta = (key && profiles && profiles.get(key)) || {};
  const my_day = dayFlag(u && (u.my_day != null ? u.my_day : (u.my_reply_count ?? u.my_n)));
  const their_day = dayFlag(
    u && (u.their_day != null ? u.their_day : (u.their_reply_on_my_post_count ?? u.their_n))
  );
  const followers = countOrNull(u && u.followers) != null ? countOrNull(u.followers) : countOrNull(meta.followers);
  const following = countOrNull(u && u.following) != null ? countOrNull(u.following) : countOrNull(meta.following);
  return {
    handle: handle || meta.handle || key,
    name: String((u && u.name) || meta.name || handle || key).trim() || key,
    avatar_url: avatar400((u && u.avatar_url) || meta.avatar_url || ""),
    url: (u && u.url) || meta.url || (handle ? `https://x.com/${handle}` : ""),
    ...(followers != null ? { followers } : {}),
    ...(following != null ? { following } : {}),
    my_day,
    their_day,
    my_reply_count: 1,
    their_reply_on_my_post_count: their_day,
  };
}

/** 日记录并集：已有的 1 不覆盖成 0；只保留我去回过的人。 */
export function mergeDayRecords(existing, incoming, profiles) {
  const base = incoming && incoming.day ? incoming : existing;
  if (!base || !base.day) return existing || incoming || null;
  const handle = String((incoming && incoming.handle) || (existing && existing.handle) || "").replace(/^@+/, "");
  const map = new Map();
  const add = (u) => {
    const row = slimDayUser(u, profiles);
    const key = String(row.handle || "").toLowerCase();
    if (!key) return;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, row);
      return;
    }
    prev.my_day = dayFlag(prev.my_day) || dayFlag(row.my_day) ? 1 : 0;
    prev.their_day = dayFlag(prev.their_day) || dayFlag(row.their_day) ? 1 : 0;
    prev.their_reply_on_my_post_count = prev.their_day;
    if (row.name) prev.name = row.name;
    if (row.avatar_url) prev.avatar_url = row.avatar_url;
    if (row.url) prev.url = row.url;
    if (countOrNull(row.followers) != null) prev.followers = countOrNull(row.followers);
    if (countOrNull(row.following) != null) prev.following = countOrNull(row.following);
  };
  for (const u of (existing && Array.isArray(existing.users) ? existing.users : [])) add(u);
  for (const u of (incoming && Array.isArray(incoming.users) ? incoming.users : [])) add(u);
  const users = [...map.values()].filter((u) => u.my_day === 1);
  return {
    kind: "replies_day",
    handle,
    day: String(base.day),
    collected_at: (incoming && incoming.collected_at) || (existing && existing.collected_at) || formatShanghai(),
    users,
  };
}

/**
 * 从会话里存下的对方回复，按「对方那条回复发生的上海日历日」生成「对方来过」日记录。
 * my_day 记 0，由 mergeDayRecords 与已存日记录 / 我去回过的日记录做并集；只保留我去回过的人。
 * 只取 [fromDay, toDay]（日常为昨天＋今天），不扩到更早。
 */
export function dayRecordsFromVisitorReplies(cp, { handle, fromDay, toDay, profiles } = {}) {
  const meKey = String((cp && cp.me && cp.me.handle) || (cp && cp.handle) || handle || "").trim().replace(/^@+/, "").toLowerCase();
  const from = String(fromDay || "");
  const to = String(toDay || "");
  const byDay = new Map();
  for (const [h, u] of Object.entries((cp && cp.repliedToMe) || {})) {
    if (!u || typeof u !== "object") continue;
    const visitor = (handleOf(u) || String(h || "")).replace(/^@+/, "");
    const key = visitor.toLowerCase();
    if (!key || key === meKey) continue;
    const days = new Set();
    const posts = Array.isArray(u.posts) ? u.posts : [];
    for (const post of posts) {
      const replies = Array.isArray(post && post.replies) ? post.replies : [];
      if (!replies.length) {
        const d = visitorReplyShanghaiDay(null, post);
        if (d) days.add(d);
        continue;
      }
      for (const r of replies) {
        const d = visitorReplyShanghaiDay(r, post);
        if (d) days.add(d);
      }
    }
    for (const day of days) {
      if (from && day < from) continue;
      if (to && day > to) continue;
      if (!byDay.has(day)) byDay.set(day, new Map());
      const users = byDay.get(day);
      if (users.has(key)) continue;
      users.set(key, slimDayUser({
        handle: visitor || key,
        name: u.name,
        avatar_url: u.avatar_url,
        my_day: 0,
        their_day: 1,
      }, profiles));
    }
  }
  const out = [];
  for (const day of [...byDay.keys()].sort()) {
    out.push({
      kind: "replies_day",
      handle: String(handle || (cp && cp.handle) || "").replace(/^@+/, ""),
      day,
      collected_at: formatShanghai(),
      users: [...byDay.get(day).values()],
    });
  }
  return out;
}

/**
 * 从已拉到的推文时间戳按上海日历日生成「我去回过」日记录。
 * 不含「对方来过」（时间戳 alone 无法判断），their_day 先记 0，由 merge 保留已有值。
 */
export function dayRecordsFromMyReplies(tweets, { handle, meHandle, fromDay, toDay, profiles } = {}) {
  const meKey = String(meHandle || handle || "").trim().replace(/^@+/, "").toLowerCase();
  const from = String(fromDay || "");
  const to = String(toDay || "");
  const byDay = new Map();
  for (const t of (Array.isArray(tweets) ? tweets : [])) {
    if (!t || !t.replying_to) continue;
    if (handleOf(t.author).toLowerCase() !== meKey) continue;
    const day = shanghaiDayFromTs(t.created_timestamp);
    if (!day) continue;
    if (from && day < from) continue;
    if (to && day > to) continue;
    const target = replyTargetHandle(t);
    const key = target.toLowerCase();
    if (!key || key === meKey) continue;
    if (!byDay.has(day)) byDay.set(day, new Map());
    const users = byDay.get(day);
    if (users.has(key)) continue;
    users.set(key, slimDayUser({
      handle: target.replace(/^@+/, "") || key,
      my_day: 1,
      their_day: 0,
    }, profiles));
  }
  const out = [];
  for (const day of [...byDay.keys()].sort()) {
    out.push({
      kind: "replies_day",
      handle: String(handle || meHandle || "").replace(/^@+/, ""),
      day,
      collected_at: formatShanghai(),
      users: [...byDay.get(day).values()],
    });
  }
  return out;
}


/** 全局互动率：所有用过本页的人，对同一目标把「来过天数」「去回过天数」分别加总再相除。不改个人 interactionRate。 */
export function aggregateGlobalRates(statsList) {
  const map = new Map();
  for (const stats of statsList || []) {
    if (!stats || !Array.isArray(stats.users)) continue;
    for (const u of stats.users) {
      const key = String((u && u.handle) || "").trim().replace(/^@+/, "").toLowerCase();
      if (!key) continue;
      const my = Math.max(0, Math.round(Number(u.my_n) || 0));
      if (my <= 0) continue;
      const their = Math.max(0, Math.round(Number(u.their_n) || 0));
      const row = map.get(key) || { my_n: 0, their_n: 0 };
      row.my_n += my;
      row.their_n += their;
      map.set(key, row);
    }
  }
  return map;
}

export function withGlobalRates(stats, globalMap) {
  if (!stats || typeof stats !== "object" || !Array.isArray(stats.users)) return stats;
  return {
    ...stats,
    users: stats.users.map((u) => {
      const key = String((u && u.handle) || "").trim().replace(/^@+/, "").toLowerCase();
      const g = key && globalMap ? globalMap.get(key) : null;
      const info = g && g.my_n > 0 ? interactionRate(g.my_n, g.their_n) : { rate: null, rate_pct: null };
      return {
        ...u,
        global_my_n: g ? g.my_n : 0,
        global_their_n: g ? g.their_n : 0,
        global_rate: info.rate,
        global_rate_pct: info.rate_pct,
      };
    }),
  };
}

export function publicStatsPayload(stats) {
  if (!stats || typeof stats !== "object") return null;
  const users = Array.isArray(stats.users)
    ? stats.users.map((u) => {
        const { day_contrib, ...rest } = u || {};
        return rest;
      })
    : [];
  return {
    kind: "replies_stats",
    handle: stats.handle || "",
    updated_at: stats.updated_at || "",
    since_day: stats.since_day || "",
    latest_day: stats.latest_day || "",
    days: Array.isArray(stats.days) ? stats.days : [],
    days_count: stats.days_count || (Array.isArray(stats.days) ? stats.days.length : 0),
    users,
    note: stats.note || "互动率 = 对方来过我主贴的天数 ÷ 我去回过对方的天数。从上线后第一次刷新起按上海日历日累计，只统计我回过的人。刷新时会按已拉到的回复时间戳补记漏掉的去回天数。",
  };
}
