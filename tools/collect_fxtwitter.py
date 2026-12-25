#!/usr/bin/env python3
"""Collect today's X-street neighbors from the public fxtwitter API.

Rule:
  1. Unique users who replied under the owner's original posts today (Asia/Shanghai).
  2. If fewer than TARGET, fill with users the owner replied to today.
  Skip the owner. Do not backfill from the following timeline / following list.
"""
from __future__ import annotations

import json
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

BASE = "https://api.fxtwitter.com"
UA = "XStreetRefresh/1.0 (+https://x-following-houses.tiandi-zhang.workers.dev)"
HANDLE = "tiandi_zhang"
TARGET = 50
SH = timezone(timedelta(hours=8))
MAX_STATUS_PAGES = 30
MAX_CONV_PAGES = 20
MAX_RETRIES = 8
MAX_LIST_PAGES = 90

StageCb = Callable[[str, str, int | None], None]


def now_sh() -> datetime:
    return datetime.now(SH)


def shanghai_day_bounds(when: datetime | None = None) -> tuple[int, int, str]:
    dt = when or now_sh()
    day = dt.astimezone(SH).date()
    start = datetime(day.year, day.month, day.day, tzinfo=SH)
    end = start + timedelta(days=1)
    return int(start.timestamp()), int(end.timestamp()), day.isoformat()


def avatar_400(url: str | None) -> str:
    if not url:
        return ""
    return re.sub(r"_(normal|bigger|mini|reasonably_small|200x200|x96|x400)\.", "_400x400.", url)


def handle_of(obj: dict | None) -> str:
    if not obj:
        return ""
    return str(obj.get("screen_name") or obj.get("handle") or "").strip().lstrip("@")


def user_from_author(author: dict | None) -> dict | None:
    if not author:
        return None
    handle = handle_of(author)
    if not handle:
        return None
    followers = author.get("followers")
    try:
        followers = max(0, int(followers or 0))
    except (TypeError, ValueError):
        followers = 0
    return {
        "handle": handle,
        "name": str(author.get("name") or handle).strip() or handle,
        "followers": followers,
        "avatar_url": avatar_400(author.get("avatar_url") or ""),
    }


def fx_get(path: str, params: dict | None = None, retries: int = MAX_RETRIES) -> tuple[int, Any]:
    url = BASE + path
    if params:
        q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None and v != ""})
        url = url + "?" + q
    last_err = None
    for attempt in range(retries):
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                status = resp.getcode()
                raw = resp.read()
                if status == 204 or not raw:
                    return 204, None
                return status, json.loads(raw.decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            raw = e.read() if e.fp else b""
            if e.code == 204:
                return 204, None
            # 404 can be end-of-list OR a flaky empty page; retry then return 404 to caller
            if e.code == 404:
                try:
                    payload = json.loads(raw.decode("utf-8", "replace")) if raw else None
                except Exception:
                    payload = None
                wait = min(12, (0.4 * (2 ** attempt)) + random.random())
                time.sleep(wait)
                last_err = f"HTTP 404: {raw[:200]!r}"
                if attempt == retries - 1:
                    return 404, payload
                continue
            if e.code in (429, 500, 502, 503, 504, 401):
                wait = min(20, (0.6 * (2 ** attempt)) + random.random())
                time.sleep(wait)
                last_err = f"HTTP {e.code}: {raw[:200]!r}"
                continue
            raise RuntimeError(f"fxtwitter {path} HTTP {e.code}: {raw[:300]!r}") from e
        except Exception as e:
            wait = min(20, (0.6 * (2 ** attempt)) + random.random())
            time.sleep(wait)
            last_err = str(e)
            continue
    raise RuntimeError(f"fxtwitter {path} failed after retries: {last_err}")


def fetch_profile(handle: str) -> dict:
    code, data = fx_get(f"/2/profile/{urllib.parse.quote(handle)}")
    if code != 200 or not data or not data.get("user"):
        raise RuntimeError(f"profile {handle} failed: {code} {data}")
    return data["user"]


def paginate_statuses(
    handle: str,
    start: int,
    with_replies: bool,
    on_stage: StageCb | None = None,
    label: str = "正在拉今天的帖",
) -> list[dict]:
    out: list[dict] = []
    cursor = None
    seen_ids: set[str] = set()
    for page in range(MAX_STATUS_PAGES):
        if on_stage:
            on_stage("statuses", f"{label}（第 {page + 1} 页）", min(90, 8 + page * 4))
        params = {"count": 100, "with_replies": "true" if with_replies else "false"}
        if cursor:
            params["cursor"] = cursor
        code, data = fx_get(f"/2/profile/{urllib.parse.quote(handle)}/statuses", params)
        if code in (204, 404) or not data:
            break
        results = data.get("results") or []
        if not results:
            break
        owner_ts: list[int] = []
        for t in results:
            tid = str(t.get("id") or "")
            if tid and tid in seen_ids:
                continue
            if tid:
                seen_ids.add(tid)
            out.append(t)
            if handle_of(t.get("author")).lower() == handle.lower():
                ts = int(t.get("created_timestamp") or 0)
                if ts:
                    owner_ts.append(ts)
        # Owner tweets come newest-first; once a page already contains
        # something older than today, later pages won't have more of today.
        if owner_ts and min(owner_ts) < start:
            break
        cur = (data.get("cursor") or {}).get("bottom")
        if not cur or cur == cursor:
            break
        cursor = cur
        time.sleep(0.15)
    return out


def fetch_today_statuses(handle: str, start: int, on_stage: StageCb | None = None) -> list[dict]:
    """Merge with_replies=true and false. Each view can omit posts the other has."""
    by_id: dict[str, dict] = {}
    for wr, label in (
        (True, "正在拉今天的帖和评论"),
        (False, "正在拉今天的原帖"),
    ):
        batch = paginate_statuses(handle, start, wr, on_stage, label)
        if not batch:
            time.sleep(0.8)
            batch = paginate_statuses(handle, start, wr, on_stage, label)
        if not batch:
            print(f"warn: statuses with_replies={wr} returned no tweets", file=sys.stderr)
        for t in batch:
            tid = str(t.get("id") or "")
            if not tid:
                continue
            prev = by_id.get(tid)
            # Prefer the copy that still looks like an original post
            if prev and prev.get("replying_to") is None and t.get("replying_to"):
                continue
            by_id[tid] = t
    return list(by_id.values())


def paginate_conversation(status_id: str) -> list[dict]:
    out: list[dict] = []
    cursor = None
    seen: set[str] = set()
    for _ in range(MAX_CONV_PAGES):
        params = {}
        if cursor:
            params["cursor"] = cursor
        code, data = fx_get(f"/2/conversation/{urllib.parse.quote(str(status_id))}", params or None)
        if code == 204 or not data:
            break
        replies = data.get("replies") or []
        if not replies:
            break
        new = 0
        for t in replies:
            tid = str(t.get("id") or "")
            if tid and tid in seen:
                continue
            if tid:
                seen.add(tid)
            out.append(t)
            new += 1
        cur = (data.get("cursor") or {}).get("bottom")
        if not cur or cur == cursor or new == 0:
            break
        cursor = cur
        time.sleep(0.12)
    return out



def paginate_follow_list(handle: str, kind: str, on_stage: StageCb | None = None) -> set[str]:
    """Return lowercase handles from following or followers. Do not keep full profiles."""
    if kind not in ("following", "followers"):
        raise ValueError(kind)
    label = "关注" if kind == "following" else "粉丝"
    out: set[str] = set()
    cursor = None
    empty_retries = 0
    for page in range(MAX_LIST_PAGES):
        if on_stage:
            on_stage("mutual", f"正在标互关（{label}第 {page + 1} 页，已 {len(out)} 人）", min(96, 86 + page // 10))
        params = {"count": 100}
        if cursor:
            params["cursor"] = cursor
        try:
            code, data = fx_get(f"/2/profile/{urllib.parse.quote(handle)}/{kind}", params)
        except Exception as e:
            print(f"warn: {kind} page {page + 1} failed: {e}", file=sys.stderr)
            empty_retries += 1
            if empty_retries >= 4:
                break
            time.sleep(1.0 + empty_retries)
            continue
        if code in (204, 404) or not data:
            empty_retries += 1
            if empty_retries >= 4:
                break
            time.sleep(0.8 + empty_retries * 0.4)
            continue
        results = data.get("results") or []
        if not results:
            empty_retries += 1
            if empty_retries >= 4:
                break
            time.sleep(0.8)
            continue
        empty_retries = 0
        new = 0
        for u in results:
            h = handle_of(u).lower()
            if h and h not in out:
                out.add(h)
                new += 1
        cur = (data.get("cursor") or {}).get("bottom")
        if not cur or cur == cursor or new == 0:
            break
        cursor = cur
        time.sleep(0.18)
    return out


def fetch_mutual_handles(handle: str, on_stage: StageCb | None = None) -> set[str]:
    following_set = paginate_follow_list(handle, "following", on_stage)
    followers_set = paginate_follow_list(handle, "followers", on_stage)
    return following_set & followers_set

def collect(
    handle: str = HANDLE,
    target: int = TARGET,
    on_stage: StageCb | None = None,
) -> dict:
    start, end, day = shanghai_day_bounds()
    if on_stage:
        on_stage("profile", "正在读取账号资料", 4)
    profile = fetch_profile(handle)
    me = user_from_author(profile)
    if not me:
        raise RuntimeError("profile missing screen_name")
    me_key = me["handle"].lower()

    if on_stage:
        on_stage("statuses", "正在拉今天的帖", 10)
    tweets = fetch_today_statuses(handle, start=start, on_stage=on_stage)

    def is_today_owner(t: dict) -> bool:
        if handle_of(t.get("author")).lower() != me_key:
            return False
        ts = int(t.get("created_timestamp") or 0)
        return start <= ts < end

    originals: list[dict] = []
    seen_orig: set[str] = set()
    for t in tweets:
        if not is_today_owner(t):
            continue
        if t.get("replying_to"):
            continue
        tid = str(t.get("id") or "")
        if not tid or tid in seen_orig:
            continue
        seen_orig.add(tid)
        originals.append(t)
    # Process earlier posts first so rank is a stable "appeared today" order
    originals.sort(key=lambda t: int(t.get("created_timestamp") or 0))

    following: list[dict] = []
    seen_users: set[str] = set()
    profiles_by_handle: dict[str, dict] = {}

    def remember_author(author: dict | None) -> None:
        u = user_from_author(author)
        if u:
            profiles_by_handle[u["handle"].lower()] = u

    for t in tweets:
        remember_author(t.get("author"))

    def add_user(u: dict, src: str) -> bool:
        key = u["handle"].lower()
        if not key or key == me_key or key in seen_users:
            return False
        seen_users.add(key)
        item = {
            "rank": len(following) + 1,
            "handle": u["handle"],
            "name": u["name"],
            "followers": u["followers"],
            "avatar_url": u["avatar_url"],
            "via": src,
        }
        following.append(item)
        return True

    if on_stage:
        on_stage("replies", "正在看谁回了", 35)
    step1 = 0
    for i, post in enumerate(originals):
        if len(following) >= target:
            break
        if on_stage:
            on_stage(
                "replies",
                f"正在看谁回了（{i + 1}/{len(originals)}）",
                35 + int(40 * (i / max(1, len(originals)))),
            )
        if int(post.get("replies") or 0) == 0:
            continue
        try:
            replies = paginate_conversation(str(post["id"]))
        except Exception as e:
            print(f"warn: conversation {post.get('id')} failed: {e}", file=sys.stderr)
            continue
        for r in replies:
            remember_author(r.get("author"))
            u = user_from_author(r.get("author"))
            if not u:
                continue
            if add_user(u, "step1"):
                step1 += 1
                if len(following) >= target:
                    break

    step2 = 0
    if len(following) < target:
        if on_stage:
            on_stage("backfill", "正在补我今天回复过的人", 80)
        my_replies = []
        seen_reply_ids: set[str] = set()
        for t in tweets:
            if not is_today_owner(t):
                continue
            rt = t.get("replying_to")
            if not rt:
                continue
            tid = str(t.get("id") or "")
            if tid and tid in seen_reply_ids:
                continue
            if tid:
                seen_reply_ids.add(tid)
            my_replies.append(t)
        my_replies.sort(key=lambda t: int(t.get("created_timestamp") or 0))
        missing: list[str] = []
        for t in my_replies:
            if len(following) >= target:
                break
            rt = t.get("replying_to") or {}
            target_handle = handle_of(rt if isinstance(rt, dict) else None)
            if not target_handle:
                continue
            key = target_handle.lower()
            if key == me_key or key in seen_users:
                continue
            u = profiles_by_handle.get(key)
            if not u:
                missing.append(target_handle)
                u = {"handle": target_handle, "name": target_handle, "followers": 0, "avatar_url": ""}
            if add_user(u, "step2"):
                step2 += 1
        # Cheap profile fill only for step2 users we didn't already see in the feed
        for h in missing:
            if len(following) >= target:
                break
            try:
                u = user_from_author(fetch_profile(h))
                time.sleep(0.12)
            except Exception as e:
                print(f"warn: profile {h} failed: {e}", file=sys.stderr)
                continue
            if not u:
                continue
            # update in place if already added
            for item in following:
                if item["handle"].lower() == u["handle"].lower():
                    item["name"] = u["name"]
                    item["followers"] = u["followers"]
                    item["avatar_url"] = u["avatar_url"]
                    break

    if on_stage:
        on_stage("mutual", "正在标互关", 86)
    try:
        mutual_set = fetch_mutual_handles(handle, on_stage)
    except Exception as e:
        print(f"warn: mutual list failed: {e}", file=sys.stderr)
        mutual_set = set()
    mutual_count = 0
    for item in following:
        if item["handle"].lower() in mutual_set:
            item["mutual"] = True
            mutual_count += 1

    collected_at = now_sh().strftime("%Y-%m-%d %H:%M:%S") + " Asia/Shanghai"
    n = len(following)
    source = f"今天回过我的人，不足再补我今天回复过的人 · {day} · n={n}"
    if on_stage:
        on_stage("done", "完成", 100)

    # Only flag mutual:true on the current neighbors. Do not dump the full lists.
    public = []
    for item in following:
        row = {
            "rank": item["rank"],
            "handle": item["handle"],
            "name": item["name"],
            "followers": item["followers"],
            "avatar_url": item["avatar_url"],
        }
        if item.get("mutual"):
            row["mutual"] = True
        public.append(row)

    return {
        "me": me,
        "source": source,
        "collected_at": collected_at,
        "step1_count": step1,
        "step2_count": step2,
        "mutual_count": mutual_count,
        "target": target,
        "day": day,
        "originals_today": len(originals),
        "following": public,
        # debug-only, stripped when writing site/data.json? I'll keep counts only in public file.
        "_debug": {
            "original_ids": [str(t.get("id")) for t in originals],
            "original_texts": [(str(t.get("id")), (t.get("text") or "").replace("\n", " ")[:40], t.get("replies"), t.get("created_timestamp")) for t in originals],
            "via": [{"handle": x["handle"], "via": x["via"]} for x in following],
        },
    }


def main() -> int:
    out_path = sys.argv[1] if len(sys.argv) > 1 else "/workspace/x-street/site/data.json"

    def on_stage(stage: str, msg: str, pct: int | None) -> None:
        print(f"[{stage}] {pct if pct is not None else '-'}% {msg}", flush=True)

    data = collect(on_stage=on_stage)
    debug = data.pop("_debug", None)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("wrote", out_path)
    print("me.followers", data["me"]["followers"], "name", data["me"]["name"])
    print("day", data["day"], "collected_at", data["collected_at"])
    print("originals_today", data["originals_today"])
    print("step1", data["step1_count"], "step2", data["step2_count"], "mutual", data.get("mutual_count"), "n", len(data["following"]))
    print("source", data["source"])
    if debug:
        print("originals:")
        for oid, text, replies, ts in debug["original_texts"]:
            print(f"  {oid} replies={replies} {text}")
        print("neighbors:")
        via = {x["handle"]: x["via"] for x in debug["via"]}
        for p in data["following"]:
            print(f"  #{p['rank']:02d} {via.get(p['handle'])} @{p['handle']} {p['name']} f={p['followers']}{' 互关' if p.get('mutual') else ''}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
