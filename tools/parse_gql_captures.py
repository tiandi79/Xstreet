#!/usr/bin/env python3
"""Parse intercepted X GraphQL timeline JSON → street data.json following list."""
from __future__ import annotations
import json, re, sys
from pathlib import Path

ME_HANDLE = "tiandi_zhang"
TARGET = 100

def is_mostly_chinese(text: str) -> bool:
    if not text:
        return False
    t = text
    if not t.strip():
        return False
    # strip urls/mentions/hashtags lightly
    t2 = re.sub(r'https?://\S+', '', t)
    t2 = re.sub(r'[@#]\w+', '', t2)
    chars = [c for c in t2 if not c.isspace()]
    if not chars:
        return False
    cjk = sum(1 for c in chars if '\u4e00' <= c <= '\u9fff')
    return cjk / len(chars) >= 0.3

def walk(obj, out_users: dict, out_posts: list, out_mutual: set):
    if isinstance(obj, dict):
        # user object variants
        leg = obj.get("legacy") if isinstance(obj.get("legacy"), dict) else None
        core = obj.get("core") if isinstance(obj.get("core"), dict) else None
        uname = None
        name = None
        followers = None
        avatar = None
        if core and core.get("screen_name"):
            uname = core.get("screen_name")
            name = core.get("name") or uname
        if obj.get("screen_name") and not uname:
            uname = obj.get("screen_name")
            name = obj.get("name") or uname
        if leg:
            if not uname:
                uname = leg.get("screen_name")
                name = leg.get("name") or uname
            if "followers_count" in leg:
                followers = leg.get("followers_count")
            avatar = leg.get("profile_image_url_https") or avatar
        pm = obj.get("public_metrics") if isinstance(obj.get("public_metrics"), dict) else None
        if pm and "followers_count" in pm:
            followers = pm.get("followers_count")
        if obj.get("avatar") and isinstance(obj["avatar"], dict):
            avatar = obj["avatar"].get("image_url") or avatar
        rest = obj.get("avatar") if isinstance(obj.get("avatar"), dict) else None
        rp = obj.get("relationship_perspectives") if isinstance(obj.get("relationship_perspectives"), dict) else None
        if uname and rp and rp.get("followed_by") is True:
            out_mutual.add(str(uname).lstrip("@"))
        # result.__typename User
        if uname and followers is not None:
            h = str(uname).lstrip("@")
            prev = out_users.get(h)
            if not prev or (followers or 0) >= (prev.get("followers") or 0):
                if avatar and "_normal." in avatar:
                    avatar = avatar.replace("_normal.", "_400x400.")
                rec = {
                    "handle": h,
                    "name": str(name or h),
                    "followers": int(followers or 0),
                    "avatar_url": avatar,
                }
                if h in out_mutual or (prev and prev.get("mutual")):
                    rec["mutual"] = True
                out_users[h] = rec
            elif h in out_mutual and prev is not None:
                prev["mutual"] = True
        # tweet text for chinese filter + author order
        full = None
        if leg and "full_text" in leg:
            full = leg.get("full_text")
        if obj.get("full_text"):
            full = obj.get("full_text")
        if obj.get("text") and not full:
            full = obj.get("text")
        note = obj.get("note_tweet") if isinstance(obj.get("note_tweet"), dict) else None
        if note:
            nt = note.get("note_tweet_results", {}).get("result", {})
            if isinstance(nt, dict) and nt.get("text"):
                full = nt.get("text")
        # author handle near tweet
        user_results = None
        for key in ("user_results", "userResults"):
            if isinstance(obj.get(key), dict):
                user_results = obj[key]
        author = None
        if user_results and isinstance(user_results.get("result"), dict):
            ur = user_results["result"]
            if ur.get("__typename") == "User" or "legacy" in ur or "core" in ur:
                c = ur.get("core") or {}
                lg = ur.get("legacy") or {}
                author = c.get("screen_name") or lg.get("screen_name")
                # ensure user recorded
                walk(ur, out_users, out_posts, out_mutual)
        if full is not None and author:
            out_posts.append({"handle": str(author).lstrip("@"), "text": full})
        for v in obj.values():
            walk(v, out_users, out_posts, out_mutual)
    elif isinstance(obj, list):
        for x in obj:
            walk(x, out_users, out_posts, out_mutual)

def main():
    paths = [Path(p) for p in sys.argv[1:]]
    if not paths:
        paths = sorted(Path("/workspace/x-street/gql-capture").glob("*.json"))
    users: dict = {}
    posts: list = []
    mutual: set = set()
    for p in paths:
        data = json.loads(p.read_text())
        if isinstance(data, list):
            for item in data:
                body = item.get("body", item)
                walk(body, users, posts, mutual)
        else:
            walk(data, users, posts, mutual)
    # any followed_by === true marks the handle as mutual, even if seen on another occurrence
    for h, u in users.items():
        if h in mutual:
            u["mutual"] = True
    # order by first chinese post appearance
    ordered = []
    seen = set()
    for post in posts:
        h = post["handle"]
        if h.lower() == ME_HANDLE.lower():
            continue
        if h in seen:
            continue
        if not is_mostly_chinese(post.get("text") or ""):
            continue
        if h not in users:
            continue
        seen.add(h)
        ordered.append(users[h])
        if len(ordered) >= TARGET:
            break
    # if not enough chinese, fill with remaining users in post order
    if len(ordered) < TARGET:
        for post in posts:
            h = post["handle"]
            if h.lower() == ME_HANDLE.lower() or h in seen or h not in users:
                continue
            seen.add(h)
            ordered.append(users[h])
            if len(ordered) >= TARGET:
                break
    out = {
        "users_found": len(users),
        "posts_seen": len(posts),
        "chinese_or_selected": len(ordered),
        "following": [
            {
                "rank": i + 1,
                **{k: u[k] for k in ("handle", "name", "followers", "avatar_url") if u.get(k) is not None},
                **({"mutual": True} if u.get("mutual") else {}),
            }
            for i, u in enumerate(ordered[:TARGET])
        ],
    }
    Path("/workspace/x-street/gql-capture/parsed.json").write_text(json.dumps(out, ensure_ascii=False, indent=2))
    print(json.dumps({k: out[k] for k in ("users_found", "posts_seen", "chinese_or_selected")}, ensure_ascii=False))
    print("wrote", "/workspace/x-street/gql-capture/parsed.json", "n=", len(out["following"]))

if __name__ == "__main__":
    main()
