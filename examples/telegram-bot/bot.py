#!/usr/bin/env python3
"""Contoh bot Telegram long-polling (stdlib saja, tanpa dependency npm/pip).

Token dibaca dari .env (TELEGRAM_BOT_TOKEN=...), TIDAK dari app_config.json.
State offset disimpan di offset.json agar ikut tersinkron lewat snapshot vault.
"""
import json
import os
import signal
import sys
import time
import urllib.parse
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
OFFSET_FILE = os.path.join(BASE_DIR, "offset.json")
RUNNING = True


def load_dotenv():
    env_path = os.path.join(BASE_DIR, ".env")
    try:
        with open(env_path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = val
    except FileNotFoundError:
        pass


def load_offset():
    try:
        with open(OFFSET_FILE, "r", encoding="utf-8") as fh:
            return int(json.load(fh).get("offset", 0))
    except Exception:
        return 0


def save_offset(offset):
    tmp = OFFSET_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"offset": offset}, fh)
    os.replace(tmp, OFFSET_FILE)


def api(token, method, params=None):
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = urllib.parse.urlencode(params or {}).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    with urllib.request.urlopen(req, timeout=40) as res:
        return json.loads(res.read().decode("utf-8"))


def handle_signal(signum, _frame):
    global RUNNING
    RUNNING = False
    print(f"[telegram-bot] menerima sinyal {signum}; berhenti dengan rapi", flush=True)


def main():
    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    load_dotenv()
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        print("[telegram-bot] TELEGRAM_BOT_TOKEN belum ada di .env", flush=True)
        return 2
    offset = load_offset()
    print("[telegram-bot] mulai long polling", flush=True)
    while RUNNING:
        try:
            data = api(token, "getUpdates", {"offset": offset, "timeout": 25})
        except Exception as err:
            print(f"[telegram-bot] getUpdates gagal: {err}", flush=True)
            time.sleep(3)
            continue
        if not data.get("ok"):
            print(f"[telegram-bot] respons Telegram tidak ok: {data.get('description')}", flush=True)
            time.sleep(3)
            continue
        for upd in data.get("result", []):
            update_id = int(upd.get("update_id", 0))
            if update_id >= offset:
                offset = update_id + 1
                save_offset(offset)
            msg = upd.get("message") or {}
            chat = (msg.get("chat") or {}).get("id")
            text = (msg.get("text") or "").strip()
            if chat and text:
                reply = f"echo: {text}"
                try:
                    api(token, "sendMessage", {"chat_id": chat, "text": reply})
                except Exception as err:
                    print(f"[telegram-bot] sendMessage gagal: {err}", flush=True)
    save_offset(offset)
    print("[telegram-bot] selesai", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
