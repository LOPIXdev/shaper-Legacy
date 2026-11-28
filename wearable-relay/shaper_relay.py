import asyncio
import json
import logging
import os
from datetime import datetime, timezone

from flask import Flask, jsonify, request
from telethon import TelegramClient
from telethon.errors import TimeoutError as TelethonTimeoutError

API_ID = int(os.environ["SHAPER_TELEGRAM_API_ID"])
API_HASH = os.environ["SHAPER_TELEGRAM_API_HASH"]
BOT_USERNAME = os.environ["SHAPER_TELEGRAM_BOT_USERNAME"]
SESSION_FILE = os.environ["SHAPER_TELEGRAM_SESSION_FILE"]
CACHE_FILE = os.environ["SHAPER_RELAY_CACHE_FILE"]
NORMAL_REPLY_TIMEOUT_SECONDS = 12
DRAPOR_REPLY_TIMEOUT_SECONDS = 2

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
)

app = Flask(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _write_cache(command: str, reply_text: str, received_at: str) -> None:
    payload = {
        "command": command,
        "reply_text": reply_text,
        "received_at": received_at,
    }
    tmp_path = f"{CACHE_FILE}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=True)
        handle.write("\n")
    os.replace(tmp_path, CACHE_FILE)


def _read_cache():
    if not os.path.exists(CACHE_FILE):
        return None

    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None

    if not isinstance(data, dict):
        return None

    return data


def _error_response(command, error_code, http_status):
    payload = {
        "status": "error",
        "command": command,
        "reply_text": None,
        "received_at": None,
        "error": error_code,
    }
    return jsonify(payload), http_status


def _reply_timeout_seconds(command: str) -> int:
    normalized = (command or "").strip().lower()
    if normalized == "drapor":
        return DRAPOR_REPLY_TIMEOUT_SECONDS
    return NORMAL_REPLY_TIMEOUT_SECONDS


async def _send_and_wait(command: str):
    reply_timeout_seconds = _reply_timeout_seconds(command)

    async with TelegramClient(SESSION_FILE, API_ID, API_HASH) as client:
        bot = await client.get_entity(BOT_USERNAME)
        async with client.conversation(bot, timeout=reply_timeout_seconds) as conv:
            await conv.send_message(command)
            try:
                response = await conv.get_response()
            except TelethonTimeoutError:
                return None

        if response.sender_id != bot.id:
            return None

        reply_text = (response.raw_text or "").strip()
        if not reply_text:
            return None

        received_at = _now_iso()
        _write_cache(command, reply_text, received_at)
        return {
            "reply_text": reply_text,
            "received_at": received_at,
        }


@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok", "service": "shaper-relay"})


@app.route("/shaper/last-reply", methods=["GET"])
def shaper_last_reply():
    cached = _read_cache()
    if not cached:
        return jsonify({"status": "empty", "reply_text": None})

    return jsonify(
        {
            "status": "ok",
            "reply_text": cached.get("reply_text"),
            "received_at": cached.get("received_at"),
            "command": cached.get("command"),
        }
    )


@app.route("/shaper", methods=["POST"])
def shaper():
    ts = _now_iso()
    data = request.get_json(silent=True)
    if not data or "command" not in data:
        logging.warning("%s | 400 missing command", ts)
        return (
            jsonify(
                {
                    "status": "error",
                    "command": None,
                    "reply_text": None,
                    "received_at": None,
                    "error": "missing_command",
                }
            ),
            400,
        )

    command = data["command"]
    logging.info("%s | command received", ts)

    try:
        result = asyncio.run(_send_and_wait(command))
    except ValueError:
        logging.warning("%s | relay failure (value error)", ts)
        return _error_response(command, "conversation_setup_failed", 502)
    except Exception:
        logging.warning("%s | relay failure", ts)
        return _error_response(command, "telegram_send_failed", 502)

    if result is None:
        return jsonify(
            {
                "status": "pending",
                "command": command,
                "reply_text": None,
                "received_at": None,
            }
        )

    return jsonify(
        {
            "status": "sent",
            "command": command,
            "reply_text": result["reply_text"],
            "received_at": result["received_at"],
        }
    )


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5001)
