#!/usr/bin/env python3
"""检查 e-learning.moe.edu.cn 的登录状态与课程学习进度（只读，供定时巡检使用）。"""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import urllib.request
from html.parser import HTMLParser

import certifi
from Crypto.Cipher import AES

CHROME_PROFILE = os.path.expanduser(
    "~/Library/Application Support/Google/Chrome/Profile 4"
)
COOKIE_DB = os.path.join(CHROME_PROFILE, "Cookies")
MY_COURSE_URL = "https://e-learning.moe.edu.cn/program/online_learning.php?act=my_course"
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def decrypt_chrome_cookies(host_suffix="moe.edu.cn"):
    if not os.path.exists(COOKIE_DB):
        raise RuntimeError(f"找不到 Chrome Cookie 数据库：{COOKIE_DB}")
    password = subprocess.check_output(
        ["security", "find-generic-password", "-w", "-s", "Chrome Safe Storage", "-a", "Chrome"]
    ).strip()
    key = hashlib.pbkdf2_hmac("sha1", password, b"saltysalt", 1003, 16)
    iv = b" " * 16

    with tempfile.TemporaryDirectory() as tmp:
        db_copy = os.path.join(tmp, "Cookies")
        shutil.copy2(COOKIE_DB, db_copy)
        conn = sqlite3.connect(db_copy)
        rows = conn.execute(
            "select host_key, name, encrypted_value from cookies where host_key like ?",
            (f"%{host_suffix}%",),
        ).fetchall()
        conn.close()

    cookies = []
    for host, name, encrypted in rows:
        if encrypted[:3] in (b"v10", b"v11"):
            plain = AES.new(key, AES.MODE_CBC, iv).decrypt(encrypted[3:])
            plain = plain[: -plain[-1]]
            host_hash = hashlib.sha256(host.encode()).digest()
            if len(plain) > 32 and plain[:32] == host_hash:
                plain = plain[32:]
            value = plain.decode("utf-8", "replace")
        else:
            continue
        cookies.append((host, name, value))
    return cookies


class CourseListParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_progress = []
        self.completed = 0
        self._row = None
        self._td_class = None
        self._text = []
        self._link_onclick = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "tr":
            self._row = {
                "status": None,
                "title": "",
                "learned": "",
                "duration": "",
                "url": "",
            }
            cls = attrs.get("class", "")
            if "study_status_1" in cls:
                self._row["status"] = "in_progress"
            elif "study_status_3" in cls:
                self._row["status"] = "completed"
        elif self._row is not None:
            if tag == "td":
                self._td_class = attrs.get("class", "")
                self._text = []
            elif tag == "a" and attrs.get("onclick"):
                match = re.search(r"detail\('([^']+)'\)", attrs["onclick"])
                if match:
                    self._row["url"] = match.group(1)

    def handle_data(self, data):
        if self._row is not None and self._td_class:
            self._text.append(data)

    def handle_endtag(self, tag):
        if self._row is None:
            return
        if tag == "td" and self._td_class:
            text = "".join(self._text).strip()
            if "list-two" in self._td_class and not self._row["title"]:
                self._row["title"] = text
            elif "list-four" in self._td_class:
                self._row["duration"] = text
            elif "list-five" in self._td_class:
                self._row["learned"] = text
            self._td_class = None
            self._text = []
        elif tag == "tr":
            if self._row["status"] == "in_progress":
                self.in_progress.append(self._row)
            elif self._row["status"] == "completed":
                self.completed += 1
            self._row = None


def fetch_status():
    cookies = decrypt_chrome_cookies()
    cookie_header = "; ".join(f"{name}={value}" for _, name, value in cookies)
    req = urllib.request.Request(
        MY_COURSE_URL,
        headers={
            "User-Agent": UA,
            "Cookie": cookie_header,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9",
        },
    )
    ssl_context = ssl.create_default_context(cafile=certifi.where())
    with urllib.request.urlopen(req, timeout=20, context=ssl_context) as resp:
        html = resp.read().decode("utf-8", "replace")
        http_status = resp.status

    logged_in = 'id="username"' not in html and "wrap-login" not in html
    result = {
        "loggedIn": logged_in,
        "httpStatus": http_status,
        "inProgressCount": 0,
        "completedCount": 0,
        "courses": [],
    }
    if logged_in:
        parser = CourseListParser()
        parser.feed(html)
        result["inProgressCount"] = len(parser.in_progress)
        result["completedCount"] = parser.completed
        result["courses"] = parser.in_progress

    script_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "moe.user.js")
    if os.path.exists(script_path):
        text = open(script_path, encoding="utf-8").read()
        match = re.search(r"@version\s+([^\s]+)", text)
        result["localScriptVersion"] = match.group(1) if match else None

    return result


if __name__ == "__main__":
    try:
        print(json.dumps(fetch_status(), ensure_ascii=False, indent=2))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
