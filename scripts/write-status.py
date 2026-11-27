#!/usr/bin/env python3
"""Atomically write status/<id>.json (write to .tmp, then replace)."""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

VALID_STATUSES = (
    "idle",
    "running",
    "waiting",
    "blocked",
    "billing",
    "done",
    "offline",
)
DEFAULT_DIR = os.environ.get("AI_OFFICE_STATUS_DIR", "status")
TZ_SHANGHAI = timezone(timedelta(hours=8))


def main() -> int:
    p = argparse.ArgumentParser(description="Atomically write one AI Office status JSON file.")
    p.add_argument("--dir", default=DEFAULT_DIR, help="status directory (default: $AI_OFFICE_STATUS_DIR or ./status)")
    p.add_argument("--id", required=True, help="bot id, e.g. github")
    p.add_argument("--name", default="", help="display name")
    p.add_argument("--role", default="", help="role")
    p.add_argument("--model", default="", help="model name")
    p.add_argument("--status", required=True, choices=VALID_STATUSES)
    p.add_argument("--task", default="", help="one-line current task; do not write secrets")
    p.add_argument("--updated-at", default="", help="ISO 8601 timestamp; default is now in +08:00")
    args = p.parse_args()

    if not args.id or "/" in args.id or "\\" in args.id or args.id in (".", ".."):
        print("invalid id", file=sys.stderr)
        return 2

    updated_at = args.updated_at.strip() or datetime.now(TZ_SHANGHAI).isoformat(timespec="seconds")
    payload = {
        "id": args.id,
        "name": args.name,
        "role": args.role,
        "model": args.model,
        "status": args.status,
        "task": args.task,
        "updated_at": updated_at,
    }

    dest_dir = Path(args.dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"{args.id}.json"
    tmp = dest_dir / f"{args.id}.json.tmp"
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, dest)
    print(dest)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
