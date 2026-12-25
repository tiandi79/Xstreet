/**
 * 互动率新栏：独立脚本，不改 replies.js。
 * 数据来自 /api/replies/rates（旁路），不碰旧 /api/replies 的 data。
 */
(function () {
  const DEFAULT_HANDLE = "tiandi_zhang";
  const $ = (id) => document.getElementById(id);

  function normalizeHandle(raw) {
    const h = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
    return /^[a-z0-9_]{1,15}$/.test(h) ? h : "";
  }

  function currentHandle() {
    const input = $("handle");
    const fromInput = input ? normalizeHandle(input.value) : "";
    if (fromInput) return fromInput;
    const q = new URLSearchParams(location.search);
    return normalizeHandle(q.get("handle") || q.get("me") || "") || DEFAULT_HANDLE;
  }

  function profileUrl(user) {
    if (user && user.url) return user.url;
    const handle = user && user.handle ? String(user.handle).replace(/^@+/, "") : "";
    return handle ? "https://x.com/" + handle : "";
  }

  function placeholderAvatar() {
    return "data:image/svg+xml," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#ddd"/><circle cx="32" cy="24" r="12" fill="#bbb"/><ellipse cx="32" cy="54" rx="20" ry="16" fill="#bbb"/></svg>'
    );
  }

  const AVATAR_CAP = 100;
  const AVATAR_CAP_MESSAGE = "今日互动总览的头像已满 100 个，后面的不会再去获取。";

  function limitOverviewAvatars(users) {
    const list = Array.isArray(users) ? users : [];
    const allowed = new Set();
    return list.map((u) => {
      const key = normalizeHandle(u && u.handle);
      if (!key) return u && u.avatar_url ? { ...u, avatar_url: "" } : u;
      if (allowed.has(key) || allowed.size < AVATAR_CAP) {
        allowed.add(key);
        return u;
      }
      if (!u || !u.avatar_url) return u;
      return { ...u, avatar_url: "" };
    });
  }

  function uniqueOverviewCount(users) {
    const seen = new Set();
    for (const u of users || []) {
      const key = normalizeHandle(u && u.handle);
      if (key) seen.add(key);
    }
    return seen.size;
  }

  function showAvatarCapNotice(show) {
    const el = $("avatar-cap-notice");
    if (!el) return;
    el.hidden = !show;
    el.textContent = show ? AVATAR_CAP_MESSAGE : "";
  }

  function clip(text, n) {
    const s = String(text || "").trim();
    if (!s) return "";
    return s.length > n ? s.slice(0, n) + "…" : s;
  }

  function avatar400(url) {
    return String(url || "").replace(/_(normal|bigger|mini|200x200)\./, "_400x400.");
  }

  function outboundCard(user) {
    const url = profileUrl(user);
    const name = user.name || user.handle || "";
    const handle = user.handle ? "@" + String(user.handle).replace(/^@+/, "") : "";
    const el = document.createElement(url ? "a" : "div");
    el.className = "card " + (user.ring || "outbound");
    if (url) {
      el.href = url;
      el.target = "_blank";
      el.rel = "noopener noreferrer";
    }
    const pic = document.createElement("img");
    pic.className = "avatar";
    pic.alt = name;
    pic.onerror = () => { pic.onerror = null; pic.src = placeholderAvatar(); };
    pic.src = avatar400(user.avatar_url) || placeholderAvatar();
    const tip = document.createElement("div");
    tip.className = "tip";
    tip.innerHTML = '<p class="name"></p><p class="handle"></p><p class="url"></p><span class="badge"></span>';
    tip.querySelector(".name").textContent = name;
    tip.querySelector(".handle").textContent = handle;
    tip.querySelector(".url").textContent = url;
    tip.querySelector(".badge").textContent = user.ring === "came-unreplied"
      ? "回过你 · 你还没去回" : user.ring === "came-replied"
      ? "回过你 · 你已回" : "你回了、对方没来";
    const mine = Array.isArray(user.my_replies) ? user.my_replies : [];
    const box = document.createElement("div");
    box.className = "posts";
    const label = document.createElement("p");
    label.className = "posts-label";
    const isCame = String(user.ring || "").startsWith("came-");
    const myN = user.my_reply_count != null ? user.my_reply_count : mine.length;
    label.textContent = isCame ? "今天回过你的主贴" : myN ? "你今天回了对方 " + myN + " 次：" : "你今天回了对方：";
    box.appendChild(label);
    if (isCame) {
      // The old cards retain their full post/reply tooltips unchanged.
    } else if (!mine.length) {
      const miss = document.createElement("p");
      miss.className = "reply-text";
      miss.textContent = "（回复原文未取到）";
      box.appendChild(miss);
    } else {
      for (const reply of mine) {
        const p = document.createElement("p");
        p.className = "reply-text";
        p.textContent = clip(reply.text, 100) || "（回复原文未取到）";
        box.appendChild(p);
      }
    }
    tip.appendChild(box);
    el.append(pic, tip);
    return el;
  }

  function rateClass(pct, my) {
    if (my <= 0 || pct == null) return "na";
    if (pct <= 0) return "zero";
    if (pct < 50) return "mid";
    return "high";
  }

  function sortUsers(users, mode) {
    const list = Array.isArray(users) ? users.slice() : [];
    const nameCmp = (a, b) => String(a.name || a.handle).localeCompare(String(b.name || b.handle), "zh");
    if (mode === "rate_asc") {
      list.sort((a, b) => {
        const ar = a.rate == null ? Infinity : a.rate;
        const br = b.rate == null ? Infinity : b.rate;
        return ar - br || nameCmp(a, b);
      });
    } else if (mode === "my_desc") {
      list.sort((a, b) => (Number(b.my_n) || 0) - (Number(a.my_n) || 0) || nameCmp(a, b));
    } else if (mode === "name") {
      list.sort(nameCmp);
    } else {
      list.sort((a, b) => {
        const ar = a.rate == null ? -1 : a.rate;
        const br = b.rate == null ? -1 : b.rate;
        return br - ar || nameCmp(a, b);
      });
    }
    return list;
  }

  let lastPayload = null;
  let repliesData = null;

  function combinedUsers(payload) {
    const same = repliesData && normalizeHandle(repliesData.handle) === normalizeHandle(payload && payload.handle)
      && repliesData.day === (payload && payload.day);
    const front = same ? [
      ...(repliesData.unreplied || []).map(u => ({...u, ring: "came-unreplied"})),
      ...(repliesData.replied || []).map(u => ({...u, ring: "came-replied"})),
    ] : ((payload && payload.came_today) || []);
    const seen = new Set();
    const list = [...front, ...((payload && payload.outbound_only) || [])].filter(u => {
      const key = normalizeHandle(u.handle);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return limitOverviewAvatars(list);
  }

  function ringGroupOf(user) {
    const ring = String((user && user.ring) || "");
    if (ring === "came-unreplied") return "came-unreplied";
    if (ring === "came-replied") return "came-replied";
    return "outbound";
  }

  const RING_ROWS = [
    { key: "came-unreplied", label: "回过你·你还没去回" },
    { key: "came-replied", label: "回过你·你已回" },
    { key: "outbound", label: "你回了、对方没来" },
  ];

  const OUTBOUND_AUDIENCE_RATIO = 1.8;

  // Same 大V test for orange avatar row and rate ranking.
  // Missing followers/following => not treated as 大V.
  function isOutboundAudienceBigV(u) {
    return !!(u && Number.isFinite(u.followers) && Number.isFinite(u.following) &&
      u.following >= 0 && u.followers > u.following * OUTBOUND_AUDIENCE_RATIO);
  }

  // Rate list: only hide 大V who never came (their_n === 0).
  function shouldHideFromRateRanking(u) {
    return (Number(u && u.their_n) || 0) === 0 && isOutboundAudienceBigV(u);
  }

  function renderOutbound(list) {
    const box = $("rates-outbound");
    const countEl = $("rates-outbound-n");
    if (!box) return;
    box.replaceChildren();
    const raw = Array.isArray(list) ? list : [];
    showAvatarCapNotice(uniqueOverviewCount(raw) > AVATAR_CAP);
    const users = raw.filter(u =>
      ringGroupOf(u) !== "outbound" || !isOutboundAudienceBigV(u)
    );
    if (countEl) countEl.textContent = users.length ? "（" + users.length + "）" : "";
    if (!users.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "今天还没有互动名单。";
      box.appendChild(empty);
      return;
    }
    const groups = { "came-unreplied": [], "came-replied": [], outbound: [] };
    for (const u of users) groups[ringGroupOf(u)].push(u);
    for (const row of RING_ROWS) {
      const items = groups[row.key];
      if (!items.length) continue;
      const group = document.createElement("div");
      group.className = "outbound-row outbound-row-" + row.key;
      const label = document.createElement("p");
      label.className = "outbound-row-label";
      label.textContent = row.label + "（" + items.length + "）";
      const listEl = document.createElement("div");
      listEl.className = "list outbound-row-list";
      for (const u of items) listEl.appendChild(outboundCard(u));
      group.append(label, listEl);
      box.appendChild(group);
    }
  }

  const RATES_LIST_LIMIT = 50;

  function renderRates(stats) {
    const box = $("rates-list");
    const countEl = $("rates-n");
    const hintEl = $("rates-hint");
    const noteEl = $("rates-note");
    if (!box) return;
    const users = (stats && Array.isArray(stats.users) ? stats.users : [])
      .filter((u) => !shouldHideFromRateRanking(u));
    const mode = ($("rates-sort") && $("rates-sort").value) || "my_desc";
    const sorted = sortUsers(users, mode);
    const shown = sorted.slice(0, RATES_LIST_LIMIT);
    if (countEl) {
      if (!sorted.length) countEl.textContent = "";
      else if (sorted.length > RATES_LIST_LIMIT) countEl.textContent = "（前 " + RATES_LIST_LIMIT + " / 共 " + sorted.length + "）";
      else countEl.textContent = "（" + sorted.length + "）";
    }
    if (noteEl) {
      const note = (stats && stats.note) || "";
      noteEl.hidden = !note;
      noteEl.textContent = note;
    }
    if (hintEl) {
      const since = stats && stats.since_day ? "从 " + stats.since_day + " 起累计" : "还没有按日存档（刷新成功后开始）";
      hintEl.textContent = "互动率 = 对方来过你主贴的天数 ÷ 你去回过对方的天数。" + since + "。只统计你回过的人；同一天回几条都只算 1 天。刷新时会按回复时间戳补记漏掉的去回天数。";
    }
    box.replaceChildren();
    if (!shown.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "还没有累计分数。点刷新成功后，会从今天起按天记下来。";
      box.appendChild(empty);
      return;
    }
    for (const u of shown) {
      const url = profileUrl(u);
      const row = document.createElement(url ? "a" : "div");
      row.className = "rate-row";
      if (url) {
        row.href = url;
        row.target = "_blank";
        row.rel = "noopener noreferrer";
      }
      const pic = document.createElement("img");
      pic.className = "avatar";
      pic.alt = u.name || u.handle || "";
      pic.onerror = () => { pic.onerror = null; pic.src = placeholderAvatar(); };
      pic.src = avatar400(u.avatar_url) || placeholderAvatar();
      const meta = document.createElement("div");
      meta.className = "meta";
      const name = document.createElement("p");
      name.className = "name";
      name.textContent = u.name || u.handle || "";
      const handle = document.createElement("p");
      handle.className = "handle";
      handle.textContent = u.handle ? "@" + String(u.handle).replace(/^@+/, "") : "";
      const counts = document.createElement("p");
      counts.className = "counts-line";
      const my = Number(u.my_n) || 0;
      const their = Number(u.their_n) || 0;
      counts.textContent = "我去回过 " + my + " 天 / 对方来过 " + their + " 天";
      meta.append(name, handle, counts);
      const pcts = document.createElement("div");
      pcts.className = "rate-pcts";
      const pct = document.createElement("div");
      const ratePct = u.rate_pct == null && u.rate == null
        ? null
        : (u.rate_pct != null ? u.rate_pct : Math.round(Number(u.rate) * 100));
      pct.className = "rate-pct " + rateClass(ratePct, my);
      pct.textContent = my <= 0 ? "暂无" : ratePct + "%";
      pcts.appendChild(pct);
      const gMy = Number(u.global_my_n) || 0;
      const gPct = u.global_rate_pct == null && u.global_rate == null
        ? null
        : (u.global_rate_pct != null ? u.global_rate_pct : Math.round(Number(u.global_rate) * 100));
      if (gMy > 0 && gPct != null) {
        const gp = document.createElement("div");
        gp.className = "rate-pct-global";
        gp.textContent = gPct + "%";
        pcts.appendChild(gp);
      }
      row.append(pic, meta, pcts);
      box.appendChild(row);
    }
  }

  function renderAll(payload) {
    lastPayload = payload || null;
    renderOutbound(combinedUsers(payload));
    renderRates(payload && payload.stats);
  }

  async function loadRates(handle) {
    const h = handle || currentHandle();
    try {
      const res = await fetch("/api/replies/rates?handle=" + encodeURIComponent(h), { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return;
      renderAll(data);
    } catch (e) {
      // 新栏失败不影响旧红绿圈
    }
  }

  // 旧 replies.js 拉完名单或刷新完成后，旁路再拉互动率
  const origFetch = window.fetch.bind(window);
  window.fetch = async function patchedFetch(input, init) {
    const res = await origFetch(input, init);
    try {
      const url = String(typeof input === "string" ? input : (input && input.url) || "");
      if (/\/api\/replies(\?|$)/.test(url) && !(init && init.method && String(init.method).toUpperCase() !== "GET")) {
        const h = currentHandle();
        res.clone().json().then(body => {
          if (body && body.data) {
            repliesData = body.data;
            if (lastPayload) renderOutbound(combinedUsers(lastPayload));
          }
          setTimeout(() => loadRates(h), 0);
        }).catch(() => {});
      }
      if (/\/api\/replies\/status/.test(url)) {
        res.clone().json().then((body) => {
          const st = (body && body.status && body.status.state) || "";
          if (st && st !== "running") setTimeout(() => loadRates(currentHandle()), 50);
        }).catch(() => {});
      }
    } catch (e) {}
    return res;
  };

  const sortEl = $("rates-sort");
  if (sortEl) {
    sortEl.addEventListener("change", () => {
      if (lastPayload) renderRates(lastPayload.stats);
    });
  }

  const form = $("form");
  if (form) {
    form.addEventListener("submit", () => {
      setTimeout(() => loadRates(currentHandle()), 300);
    });
  }

  loadRates(currentHandle());
})();
