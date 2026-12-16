#!/usr/bin/env python3
"""單沖開盤取樣守護程序（2026-12-16）。

hook 輪詢曾出現約 10 分鐘空檔（12/16 09:02-09:18 無輪詢），
取樣跟著斷。改由本程序在背景獨立取樣：交易日 08:59-09:15
每分鐘跑一次 burst_scan.py，結果 payload 依序寫入 queue.json，
hook 輪詢只負責讀 queue 喚醒通知；輪詢空檔不再影響取樣序列。
09:15 後自動結束（聊天回報規則不變）。
"""
import fcntl
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone, timedelta

TW_TZ = timezone(timedelta(hours=8))
STATE_DIR = os.environ.get(
    "BURST_STATE_DIR", os.path.expanduser("~/hooks/state/tw-burst-monitor"))
QUEUE_PATH = os.path.join(STATE_DIR, "queue.json")
SCAN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "burst_scan.py")


def load_queue():
    try:
        with open(QUEUE_PATH, encoding="utf-8") as f:
            q = json.load(f)
        return q if isinstance(q, list) else []
    except Exception:
        return []


def save_queue(q):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = QUEUE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(q[-40:], f, ensure_ascii=False)
    os.replace(tmp, QUEUE_PATH)


def run_scan(extra_args):
    try:
        out = subprocess.run(
            [sys.executable, SCAN] + extra_args,
            capture_output=True, text=True, timeout=110)
        line = (out.stdout or "").strip().splitlines()
        return json.loads(line[-1]) if line else {"wake": False, "reason": "empty"}
    except Exception as e:
        return {"wake": False, "reason": f"sampler_scan_failed:{e}"}


def main():
    test = "--test" in sys.argv
    os.makedirs(STATE_DIR, exist_ok=True)
    lock_f = open(os.path.join(STATE_DIR, "sampler.lock"), "w")
    try:
        fcntl.flock(lock_f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0  # 已有守護程序在跑
    if test:
        for i in range(3):
            payload = run_scan(["--force", "--dry-run"])
            payload["sampler_test"] = i
            q = load_queue()
            q.append(payload)
            save_queue(q)
            print(json.dumps({"sample": i, "checked": payload.get("checked"),
                              "missing": payload.get("missing"),
                              "duration_secs": payload.get("duration_secs")},
                             ensure_ascii=False), flush=True)
            if i < 2:
                time.sleep(15)
        return 0
    while True:
        now = datetime.now(TW_TZ)
        mins = now.hour * 60 + now.minute
        if now.weekday() >= 5 or mins >= 9 * 60 + 15:
            return 0
        if mins < 8 * 60 + 59:
            time.sleep(min(30, max(1, (8 * 60 + 59 - mins) * 60 - now.second)))
            continue
        # 對齊每分鐘 :05 取樣，09:00-09:14 共 15 個取樣點
        payload = run_scan([])
        payload["sampler"] = True
        q = load_queue()
        q.append(payload)
        save_queue(q)
        now = datetime.now(TW_TZ)
        # 睡到下一分鐘 :05
        target = now.replace(second=5, microsecond=0) + timedelta(minutes=1)
        time.sleep(max(1, (target - now).total_seconds()))


if __name__ == "__main__":
    sys.exit(main())
