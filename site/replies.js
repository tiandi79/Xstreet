const DEFAULT_HANDLE = "tiandi_zhang";

const $ = (id) => document.getElementById(id);
const handleInput = $("handle");
const form = $("form");
const btn = $("btn");
const errorEl = $("error");
const noticeEl = $("notice");
const warningEl = $("collect-warning");
const countsEl = $("counts");
const subEl = $("sub");
const progressWrap = $("progress-wrap");
const progressMsg = $("progress-msg");
const bar = $("bar");
const shareBtn = $("share-btn");
let lastData = null;
let lastHandle = "";

function normalizeHandle(raw) {
  const h = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
  return /^[a-z0-9_]{1,15}$/.test(h) ? h : "";
}

function currentHandle() {
  const fromInput = normalizeHandle(handleInput.value);
  if (fromInput) return fromInput;
  const q = new URLSearchParams(location.search);
  return normalizeHandle(q.get("handle") || q.get("me") || "") || DEFAULT_HANDLE;
}

function setQuery(handle) {
  const url = new URL(location.href);
  url.searchParams.set("handle", handle);
  url.searchParams.delete("me");
  history.replaceState(null, "", url);
}

function showError(msg) {
  errorEl.hidden = !msg;
  errorEl.textContent = msg || "";
  if (!msg) handleInput.classList.remove("invalid");
}

function showNotice(msg) {
  if (!noticeEl) return;
  noticeEl.hidden = !msg;
  noticeEl.textContent = msg || "";
}

function showCollectWarning(warnings) {
  if (!warningEl) return;
  const lines = Array.isArray(warnings)
    ? warnings.map((w) => (typeof w === "string" ? w : (w && w.message) || "")).filter(Boolean)
    : (warnings ? [String(warnings)] : []);
  warningEl.hidden = !lines.length;
  warningEl.textContent = lines.join("\n");
}

function setProgress(show, message, progress) {
  progressWrap.classList.toggle("show", !!show);
  if (message) progressMsg.textContent = message;
  const n = Math.max(0, Math.min(100, Number(progress) || 0));
  bar.style.width = n + "%";
}

function profileUrl(user) {
  if (user && user.url) return user.url;
  const handle = user && user.handle ? String(user.handle).replace(/^@+/, "") : "";
  return handle ? "https://x.com/" + handle : "";
}

function card(user, kind) {
  const url = profileUrl(user);
  const name = user.name || user.handle || "";
  const handle = user.handle ? "@" + String(user.handle).replace(/^@+/, "") : "";
  const avatar = user.avatar_url || "";
  const badge = kind === "unreplied" ? "还没去回对方主贴" : "已经回过对方主贴";
  const el = document.createElement(url ? "a" : "div");
  el.className = "card " + kind;
  if (url) {
    el.href = url;
    el.target = "_blank";
    el.rel = "noopener noreferrer";
  }
  const pic = document.createElement("img");
  pic.className = "avatar";
  pic.alt = name;
  pic.src = avatar || "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#ddd"/><circle cx="32" cy="24" r="12" fill="#bbb"/><ellipse cx="32" cy="54" rx="20" ry="16" fill="#bbb"/></svg>');
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.innerHTML = `<p class="name"></p><p class="handle"></p><p class="url"></p><span class="badge"></span>`;
  tip.querySelector(".name").textContent = name;
  tip.querySelector(".handle").textContent = handle;
  tip.querySelector(".url").textContent = url;
  tip.querySelector(".badge").textContent = badge;
  function clip(text, n) {
    const s = String(text || "").trim();
    if (!s) return "";
    return s.length > n ? s.slice(0, n) + "…" : s;
  }
  const posts = Array.isArray(user.posts) ? user.posts.filter((item) => item && (item.text || item.url || (item.replies && item.replies.length))) : [];
  if (posts.length) {
    const box = document.createElement("div");
    box.className = "posts";
    for (const post of posts) {
      const postLabel = document.createElement("p");
      postLabel.className = "posts-label";
      postLabel.textContent = "回了你这条主贴：";
      const postText = document.createElement("p");
      postText.className = "post-text";
      postText.textContent = clip(post.text, 80) || post.url || "（主贴内容未取到）";
      box.append(postLabel, postText);
      const replies = Array.isArray(post.replies) ? post.replies : [];
      const replyLabel = document.createElement("p");
      replyLabel.className = "posts-label";
      replyLabel.textContent = replies.length > 1 ? "对方的回复：" : "对方的回复：";
      box.appendChild(replyLabel);
      if (!replies.length) {
        const miss = document.createElement("p");
        miss.className = "reply-text";
        miss.textContent = "（回复内容未取到）";
        box.appendChild(miss);
      } else {
        for (const reply of replies) {
          const replyText = document.createElement("p");
          replyText.className = "reply-text";
          replyText.textContent = clip(reply.text, 100) || "（回复内容未取到）";
          box.appendChild(replyText);
        }
      }
    }
    tip.appendChild(box);
  }
  el.append(pic, tip);
  return el;
}

function renderList(id, countId, users, kind) {
  const box = $(id);
  box.replaceChildren();
  const list = Array.isArray(users) ? users : [];
  $(countId).textContent = list.length ? `（${list.length}）` : "";
  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = kind === "unreplied" ? "这次拉到的人里，没有还没去回对方主贴的。" : "这次还没有已经回过对方主贴的人。";
    box.appendChild(empty);
    return;
  }
  for (const u of list) box.appendChild(card(u, kind));
}

function renderData(data, handle) {
  lastHandle = handle;
  lastData = data || null;
  if (shareBtn) shareBtn.disabled = !data;
  showCollectWarning(data && data.warnings);
  if (!data) {
    countsEl.hidden = true;
    $("unreplied").replaceChildren();
    $("replied").replaceChildren();
    $("unreplied-n").textContent = "";
    $("replied-n").textContent = "";
    subEl.textContent = "还没有 @" + handle + " 的名单，点刷新生成。";
    return;
  }
  const unreplied = data.unreplied_count || (data.unreplied || []).length;
  const replied = data.replied_count || (data.replied || []).length;
  countsEl.hidden = false;
  countsEl.textContent = `今天有 ${unreplied + replied} 人回过你的主贴：其中你还没去回对方主贴的有 ${unreplied} 人，已经回过对方主贴的有 ${replied} 人。`;
  subEl.textContent = `@${data.handle || handle}${data.day ? " · " + data.day : ""}${data.collected_at ? " · 更新于 " + data.collected_at : ""}`;
  renderList("unreplied", "unreplied-n", data.unreplied, "unreplied");
  renderList("replied", "replied-n", data.replied, "replied");
}

async function getJson(url, opts) {
  const res = await fetch(url, { cache: "no-store", ...(opts || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 202) {
    const err = new Error(data.message || data.error || ("HTTP " + res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

let pollTimer = 0;
function stopPoll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = 0;
  btn.disabled = false;
  if (backfillBtn) backfillBtn.disabled = false;
}

const BACKFILL_HANDLE = "tiandi_zhang";
const backfillBtn = $("backfill-btn");

function syncBackfillButton() {
  if (!backfillBtn) return;
  backfillBtn.hidden = currentHandle() !== BACKFILL_HANDLE;
}

async function startBackfill() {
  if (!backfillBtn) return;
  const typed = normalizeHandle(handleInput.value);
  if (typed && typed !== BACKFILL_HANDLE) {
    syncBackfillButton();
    return;
  }
  showError("");
  showNotice("");
  backfillBtn.disabled = true;
  btn.disabled = true;
  setProgress(true, "临时补全：正在开始…", 1);
  try {
    const out = await getJson("/api/replies/backfill-visitors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle: BACKFILL_HANDLE }),
    });
    if (!out.accepted) {
      showNotice(out.reason === "running" ? "现在有刷新或补全在跑，等它结束再点" : (out.message || "没有开始补全"));
    }
    stopPoll();
    pollTimer = setInterval(async () => {
      try {
        const state = await poll(BACKFILL_HANDLE);
        if (state !== "running") stopPoll();
      } catch (e) {
        // 看进度失败不代表补全中断：服务端会自己续跑，继续看
      }
    }, 3000);
  } catch (e) {
    showError(e.message || "开始补全失败");
    stopPoll();
  }
}

if (backfillBtn) backfillBtn.addEventListener("click", startBackfill);
handleInput.addEventListener("input", syncBackfillButton);

async function loadData(handle) {
  const out = await getJson("/api/replies?handle=" + encodeURIComponent(handle));
  renderData(out.data, handle);
  return out;
}

async function poll(handle) {
  const out = await getJson("/api/replies/status?handle=" + encodeURIComponent(handle));
  const status = out.status || {};
  if (status.state === "running") {
    setProgress(true, status.message || "正在整理…", status.progress || 0);
    return "running";
  }
  if (status.state === "error") {
    setProgress(false);
    const msg = status.error || status.message || "刷新失败";
    showError(msg);
    if (/找不到 @|账号不存在|账号格式不对/.test(msg)) handleInput.classList.add("invalid");
    await loadData(handle);
    return "error";
  }
  setProgress(false);
  await loadData(handle);
  return status.state || "done";
}

async function refresh(handle) {
  showError("");
  showNotice("");
  showCollectWarning([]);
  btn.disabled = true;
  setProgress(true, "开始整理今天的回复…", 2);
  try {
    const out = await getJson("/api/replies/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle }),
    });
    if (out.reason === "busy") {
      setProgress(false);
      showError(out.message || "现在有人在刷新，请稍后再试");
      stopPoll();
      return;
    }
    if (out.reason === "fresh" || out.reason === "running" || out.accepted) {
      if (out.reason === "fresh") {
        setProgress(false);
        const freshMsg = (out.status && out.status.message) || "1小时内已有这份名单，直接使用已有数据";
        showNotice(freshMsg);
        await loadData(handle);
        stopPoll();
        return;
      }
    }
    const first = await poll(handle);
    if (first !== "running") {
      stopPoll();
      return;
    }
    stopPoll();
    pollTimer = setInterval(async () => {
      try {
        const state = await poll(handle);
        if (state !== "running") stopPoll();
      } catch (e) {
        showError(e.message || "看进度失败");
        stopPoll();
      }
    }, 2000);
  } catch (e) {
    setProgress(false);
    showError(e.message || "刷新失败");
    stopPoll();
  }
}

form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const raw = String(handleInput.value || "").trim();
  const handle = normalizeHandle(raw);
  if (!handle) {
    handleInput.classList.add("invalid");
    handleInput.focus();
    showError(raw ? "账号格式不对：只要 1–15 位字母、数字或下划线，例如 tiandi_zhang" : "请输入 X 账号");
    return;
  }
  handleInput.classList.remove("invalid");
  handleInput.value = handle;
  setQuery(handle);
  refresh(handle);
});

(async function init() {
  const handle = currentHandle();
  handleInput.value = handle;
  setQuery(handle);
  syncBackfillButton();
  try {
    const out = await loadData(handle);
    const status = out.status || {};
    if (status.state === "running") {
      btn.disabled = true;
      setProgress(true, status.message || "正在整理…", status.progress || 0);
      pollTimer = setInterval(async () => {
        try {
          const state = await poll(handle);
          if (state !== "running") stopPoll();
        } catch (e) {
          showError(e.message || "看进度失败");
          stopPoll();
        }
      }, 2000);
    }
  } catch (e) {
    showError(e.message || "读取名单失败");
  }
})();

const SHARE_ORIGIN = "https://replies.tiandiyoyo.com/";
function sharePageUrl(handle) {
  const u = new URL(SHARE_ORIGIN);
  if (handle && handle !== DEFAULT_HANDLE) u.searchParams.set("handle", handle);
  return u.toString();
}

function shareTodayStamp() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shareText(handle, data) {
  return shareTodayStamp() + "的X互动助手信息";
}

function shareCutElement(root) {
  const rows = Array.from(root.querySelectorAll("#rates-list .rate-row"));
  if (rows.length) return rows[Math.min(2, rows.length - 1)];
  return root.querySelector("#rates-outbound") || root.querySelector(".wrap");
}

function shareCaptureRange() {
  const wrap = document.querySelector(".wrap");
  if (!wrap) throw new Error("页面还没画出来");
  const pad = 24;
  const wrapRect = wrap.getBoundingClientRect();
  const cut = shareCutElement(document);
  const cutRect = cut ? cut.getBoundingClientRect() : wrapRect;
  const top = Math.max(0, window.scrollY + wrapRect.top - pad);
  const bottom = Math.max(top + 1, window.scrollY + cutRect.bottom + 16);
  const left = window.scrollX + wrapRect.left - pad;
  const right = window.scrollX + wrapRect.right + pad;
  return { top, bottom, left, right };
}

function nextPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (!blob) reject(new Error("配图生成失败"));
        else resolve(blob);
      }, "image/png");
    } catch (e) {
      reject(e);
    }
  });
}

function frameSize(frame) {
  return {
    w: frame.width || frame.videoWidth || frame.displayWidth || 0,
    h: frame.height || frame.videoHeight || frame.displayHeight || 0,
  };
}

async function waitVideoFrame(video) {
  if (video.requestVideoFrameCallback) {
    await new Promise((resolve) => video.requestVideoFrameCallback(() => resolve()));
    return;
  }
  await sleep(80);
}

async function grabFrame(video, track) {
  if (typeof ImageCapture === "function") {
    try {
      return await new ImageCapture(track).grabFrame();
    } catch (e) {}
  }
  await waitVideoFrame(video);
  const shot = document.createElement("canvas");
  shot.width = video.videoWidth;
  shot.height = video.videoHeight;
  shot.getContext("2d").drawImage(video, 0, 0);
  return shot;
}

async function openTabCapture() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    throw new Error("这个浏览器不能截当前页面");
  }
  const opts = {
    video: true,
    audio: false,
    preferCurrentTab: true,
    selfBrowserSurface: "include",
    surfaceSwitching: "exclude",
    monitorTypeSurfaces: "exclude",
  };
  if (typeof CaptureController === "function") {
    try {
      const controller = new CaptureController();
      controller.setFocusBehavior("no-focus-change");
      opts.controller = controller;
    } catch (e) {}
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(opts);
  } catch (e) {
    if (e && (e.name === "NotAllowedError" || e.name === "AbortError")) {
      throw new Error("没有授权截图");
    }
    throw new Error((e && e.message) || "这个浏览器不能截当前页面");
  }
  const track = stream.getVideoTracks()[0];
  const surface = track && track.getSettings ? track.getSettings().displaySurface : "";
  if (surface && surface !== "browser") {
    stream.getTracks().forEach((item) => item.stop());
    throw new Error("请分享当前这个标签页");
  }
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();
  const started = Date.now();
  while (video.videoWidth < 2 && Date.now() - started < 3000) await nextPaint();
  if (video.videoWidth < 2) {
    stream.getTracks().forEach((item) => item.stop());
    throw new Error("没有截到页面");
  }
  return { stream, video, track };
}

function hideShareChrome() {
  const saved = [];
  const targets = [];
  const progress = document.getElementById("progress-wrap");
  if (progress) targets.push(progress);
  document.querySelectorAll("a.home").forEach((el) => targets.push(el));
  const hint = document.getElementById("share-hint");
  if (hint) targets.push(hint);
  const err = document.getElementById("error");
  if (err && (err.hidden || !String(err.textContent || "").trim())) targets.push(err);
  for (const el of targets) {
    saved.push({
      el,
      display: el.style.getPropertyValue("display"),
      priority: el.style.getPropertyPriority("display"),
    });
    el.style.setProperty("display", "none", "important");
  }
  return saved;
}

function restoreShareChrome(saved) {
  for (const item of saved || []) {
    if (!item || !item.el) continue;
    if (item.display) item.el.style.setProperty("display", item.display, item.priority || "");
    else item.el.style.removeProperty("display");
  }
}

function drawShareWatermark(ctx, canvas, scaleX, scaleY, fit) {
  const sx = scaleX * fit;
  const sy = scaleY * fit;
  const fontPx = Math.max(1, Math.round(16 * sy));
  ctx.save();
  ctx.fillStyle = "rgba(28,25,20,0.45)";
  ctx.font = fontPx + 'px "PingFang SC", "Noto Sans SC", "Source Han Sans SC", system-ui, sans-serif';
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  ctx.fillText(
    "replies.tiandiyoyo.com",
    Math.round(24 * sx),
    canvas.height - Math.round(14 * sy)
  );
  ctx.restore();
}

async function buildShareImage() {
  setShareHint("请在弹窗里分享当前标签页");
  const savedX = window.scrollX;
  const savedY = window.scrollY;
  let chrome = null;
  let cap = null;
  try {
    chrome = hideShareChrome();
    cap = await openTabCapture();
    await nextPaint();
    const range = shareCaptureRange();
    const { video, track } = cap;
    const scaleX = video.videoWidth / window.innerWidth;
    const scaleY = video.videoHeight / window.innerHeight;
    if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX < 0.2 || scaleX > 6) {
      throw new Error("截到的不是当前页面");
    }
    const srcX = Math.max(0, Math.round((range.left - window.scrollX) * scaleX));
    const srcR = Math.min(video.videoWidth, Math.round((range.right - window.scrollX) * scaleX));
    const srcW = Math.max(1, srcR - srcX);
    const cssH = range.bottom - range.top;
    const outW = srcW;
    const contentH = Math.max(1, Math.round(cssH * scaleY));
    const footerH = Math.max(1, Math.round(44 * scaleY));
    const outH = contentH + footerH;
    const maxSide = 16384;
    const fit = Math.min(1, maxSide / outW, maxSide / outH);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(outW * fit));
    canvas.height = Math.max(1, Math.round(outH * fit));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#f4f1ea";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    let y = range.top;
    for (let guard = 0; y < range.bottom - 1 && guard < 40; guard++) {
      window.scrollTo(0, y);
      await nextPaint();
      await sleep(60);
      await waitVideoFrame(video);
      await waitVideoFrame(video);
      const frame = await grabFrame(video, track);
      const size = frameSize(frame);
      const scrolled = window.scrollY;
      const visTop = Math.max(y, scrolled);
      const visBot = Math.min(range.bottom, scrolled + window.innerHeight);
      if (visBot > visTop && size.w > 0 && size.h > 0) {
        const sx = Math.max(0, Math.min(size.w - 1, srcX));
        const sy = Math.max(0, Math.min(size.h - 1, Math.round((visTop - scrolled) * scaleY)));
        const sw = Math.max(1, Math.min(size.w - sx, srcW));
        const sh = Math.max(1, Math.min(size.h - sy, Math.round((visBot - visTop) * scaleY)));
        const dy = Math.round((visTop - range.top) * scaleY * fit);
        const dh = Math.max(1, Math.round((visBot - range.top) * scaleY * fit) - dy);
        ctx.drawImage(frame, sx, sy, sw, sh, 0, dy, canvas.width, dh);
      }
      if (frame.close) frame.close();
      const next = Math.min(range.bottom, scrolled + window.innerHeight);
      if (next <= y + 1) break;
      y = next;
    }
    drawShareWatermark(ctx, canvas, scaleX, scaleY, fit);
    return await canvasToBlob(canvas);
  } finally {
    if (cap && cap.stream) cap.stream.getTracks().forEach((item) => item.stop());
    restoreShareChrome(chrome);
    setShareHint("");
    window.scrollTo(savedX, savedY);
  }
}

function downloadBlob(blob, filename) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30 * 1000);
}

function setShareHint(msg) {
  let el = document.getElementById("share-hint");
  if (!msg) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement("p");
    el.id = "share-hint";
    el.className = "share-hint";
    const formEl = document.getElementById("form");
    formEl.insertAdjacentElement("afterend", el);
  }
  el.textContent = msg;
}

let shareBusy = false;

async function shareToX() {
  const handle = lastHandle || currentHandle();
  if (shareBusy) return;
  if (!lastData) {
    showError("先刷新出名单再发");
    return;
  }
  showError("");
  shareBusy = true;
  const win = window.open("about:blank", "_blank");
  try {
    const blob = await buildShareImage();
    const day = lastData.day || "";
    downloadBlob(blob, "replies-" + handle + (day ? "-" + day : "") + ".png");
    const intent = "https://x.com/intent/post?text=" + encodeURIComponent(shareText(handle, lastData));
    if (win && !win.closed) {
      win.location.href = intent;
      setShareHint("配图已下载。在刚打开的发帖框里附上这张图，再按发送。");
    } else {
      setShareHint("配图已下载。浏览器拦住了发帖窗口，打开 X 后附上这张图再发送。");
    }
  } catch (e) {
    if (win && !win.closed) {
      try { win.close(); } catch (err) {}
    }
    showError(e.message || "截图失败");
    setShareHint("");
  } finally {
    shareBusy = false;
  }
}

if (shareBtn) shareBtn.addEventListener("click", shareToX);
