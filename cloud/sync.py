#!/usr/bin/env python3
"""把本地 AI 办公室 status/*.json 合并后推送到 Cloudflare Worker。

仅使用 Python 3 标准库。口令只从权限 600 的文件读取，绝不打印口令。
默认口令路径只是字符串，未显式配置且未使用时不会去读。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import stat
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Optional

# 默认路径都相对当前用户的家目录（~），换机器不用改代码；生产上请用环境变量或命令行参数显式指定。
DEFAULT_STATUS_DIR = os.path.expanduser("~/ai-office/status")
# 仅作为默认路径字符串。不要在未指定且不需要口令时读取该路径。
DEFAULT_TOKEN_FILE = os.path.expanduser("~/cloudflare/sync-token")
DEFAULT_STATE_FILE = os.path.expanduser("~/ai-office-cloud/sync-state/last-ok.hash")
DEFAULT_PIPELINES_DIR = os.path.expanduser("~/pipelines")
DEFAULT_INTERVAL = 5
DEFAULT_MIN_INTERVAL = 2
DEFAULT_MAX_ATTEMPTS = 5
MAX_BACKOFF_SEC = 60
USER_AGENT = "ai-office-sync/1.0"
ALLOWED_STATUS = {
    "idle",
    "running",
    "waiting",
    "blocked",
    "billing",
    "done",
    "offline",
}

# 流水线交接单：只允许这 8 个摘要字段上传；history、budget、inputs、goal 等一律丢弃。
PIPELINE_SUMMARY_FIELDS = (
    "id",
    "project",
    "stage",
    "state",
    "owner",
    "next",
    "gate",
    "updated_at",
)
PIPELINE_STATES = {"ready", "running", "review", "blocked", "waiting_user", "done"}
PIPELINE_GATES = {"none", "user_confirm", "spend", "publish", "external_send", "error"}
# 与 STATUS-SPEC / sw.js IDS 对齐；owner、next 只允许已知 Bot id。
PIPELINE_BOT_IDS = {
    "grokbot",
    "openai",
    "deepseek",
    "gemini",
    "workbuddy",
    "codex",
    "volcano",
    "eggbot",
    "instabox",
    "github",
    "claude",
}
PIPELINE_ID_RE = re.compile(r"^[\w./-]{1,120}$")
PIPELINE_TOKEN_RE = re.compile(r"^[\w./ -]{1,60}$")
# re.ASCII：\d 只匹配 0-9，避免全角/阿拉伯数字混进时间戳。
PIPELINE_TS_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$",
    re.ASCII,
)
MAX_PIPELINE_ITEMS = 200
MAX_PIPELINE_FILE_BYTES = 256 * 1024

log = logging.getLogger("ai-office-sync")


def setup_logging() -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    log.handlers.clear()
    log.addHandler(handler)
    log.setLevel(logging.INFO)
    log.propagate = False


def list_status_files(status_dir: Path) -> list[Path]:
    if not status_dir.is_dir():
        raise FileNotFoundError(f"状态目录不存在: {status_dir}")
    files: list[Path] = []
    for entry in sorted(status_dir.iterdir(), key=lambda p: p.name):
        name = entry.name
        if name.startswith("."):
            continue
        if name.endswith(".tmp"):
            continue
        if not name.endswith(".json"):
            continue
        if not entry.is_file():
            continue
        files.append(entry)
    return files


def load_status_item(path: Path) -> Optional[dict[str, Any]]:
    try:
        text = path.read_text(encoding="utf-8")
        obj = json.loads(text)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        log.warning("跳过坏文件 %s: %s", path.name, type(exc).__name__)
        return None
    if not isinstance(obj, dict) or not obj.get("id"):
        log.warning("跳过无效对象 %s: 缺少 id 或不是 JSON 对象", path.name)
        return None
    status = obj.get("status")
    if status is not None and status not in ALLOWED_STATUS:
        log.warning("文件 %s 的 status=%r 不在约定取值内，仍会收录", path.name, status)
    return obj


def merge_status_dir(status_dir: Path) -> dict[str, Any]:
    items: dict[str, Any] = {}
    for path in list_status_files(status_dir):
        obj = load_status_item(path)
        if obj is None:
            continue
        item_id = str(obj["id"])
        if item_id in items:
            log.warning("重复 id %s（文件 %s），后读入的覆盖先前值", item_id, path.name)
        items[item_id] = obj
    canonical = json.dumps(items, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    updated: Optional[str] = None
    for obj in items.values():
        ts = obj.get("updated_at") or ""
        if isinstance(ts, str) and ts > (updated or ""):
            updated = ts
    return {"updated_at": updated, "hash": digest, "items": items}


def summarize_pipeline_card(obj: Any) -> Optional[dict[str, Any]]:
    """交接单 -> 摘要。只保留 8 个字段，且每个字段按白名单/格式校验；不合格的字段置 None。"""
    if not isinstance(obj, dict):
        return None
    raw_id = obj.get("id")
    if not isinstance(raw_id, str) or not PIPELINE_ID_RE.match(raw_id.strip()):
        return None
    out: dict[str, Any] = {"id": raw_id.strip()}
    for key in PIPELINE_SUMMARY_FIELDS[1:]:
        value = obj.get(key)
        cleaned: Optional[str] = None
        if isinstance(value, str):
            value = value.strip()
            if key == "state":
                cleaned = value if value in PIPELINE_STATES else None
            elif key == "gate":
                cleaned = value if value in PIPELINE_GATES else None
            elif key == "updated_at":
                cleaned = value if PIPELINE_TS_RE.match(value) else None
            elif key in ("owner", "next"):
                cleaned = value if value in PIPELINE_BOT_IDS else None
            else:
                cleaned = value if PIPELINE_TOKEN_RE.match(value) else None
        out[key] = cleaned
    return out


def list_pipeline_files(pipelines_dir: Path) -> list[Path]:
    """只读 <dir>/<项目>/*.json 一层；跳过 archive/、隐藏文件、.tmp、符号链接。"""
    if not pipelines_dir.is_dir():
        raise FileNotFoundError(f"流水线目录不存在: {pipelines_dir}")
    files: list[Path] = []
    for project in sorted(pipelines_dir.iterdir(), key=lambda p: p.name):
        if project.name.startswith(".") or project.is_symlink() or not project.is_dir():
            continue
        for entry in sorted(project.iterdir(), key=lambda p: p.name):
            name = entry.name
            if name.startswith(".") or not name.endswith(".json"):
                continue
            if entry.is_symlink() or not entry.is_file():
                continue
            files.append(entry)
    return files


def merge_pipelines_dir(pipelines_dir: Path) -> dict[str, Any]:
    items: dict[str, Any] = {}
    for path in list_pipeline_files(pipelines_dir):
        try:
            size = path.stat().st_size
        except OSError as exc:
            log.warning("跳过交接单 %s: %s", path.name, type(exc).__name__)
            continue
        if size > MAX_PIPELINE_FILE_BYTES:
            log.warning("跳过过大交接单 %s: %s bytes", path.name, size)
            continue
        try:
            obj = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            log.warning("跳过坏交接单 %s: %s", path.name, type(exc).__name__)
            continue
        card = summarize_pipeline_card(obj)
        if card is None:
            log.warning("跳过无效交接单 %s: 缺少合法 id 或不是对象", path.name)
            continue
        items[card["id"]] = card
        if len(items) >= MAX_PIPELINE_ITEMS:
            log.warning("交接单超过 %s 张，其余忽略", MAX_PIPELINE_ITEMS)
            break
    canonical = json.dumps(items, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    updated: Optional[str] = None
    for card in items.values():
        ts = card.get("updated_at") or ""
        if ts > (updated or ""):
            updated = ts
    return {"updated_at": updated, "hash": digest, "items": items}


def derive_pipelines_url(status_url: Optional[str]) -> Optional[str]:
    """--url 以 /status 结尾时，自动换成 /pipelines；否则必须显式给 --pipelines-url。"""
    if not status_url:
        return None
    trimmed = status_url.strip().rstrip("/")
    if trimmed.endswith("/status"):
        return trimmed[: -len("/status")] + "/pipelines"
    return None


def export_pipelines(pipelines_dir: Path, out_file: Path) -> dict[str, Any]:
    """把摘要写到本地文件（供 web 本地模式读取）。不联网、不读口令。"""
    payload = merge_pipelines_dir(pipelines_dir)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_file.with_name(out_file.name + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(out_file)
    return payload


def run_pipelines_once(
    *,
    pipelines_dir: Path,
    state_file: Path,
    url: Optional[str],
    token_file: Optional[Path],
    force: bool,
    dry_run: bool,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    sleep_fn: Callable[[float], None] = time.sleep,
    opener: Optional[Callable[..., Any]] = None,
    token_value: Optional[str] = None,
) -> dict[str, Any]:
    payload = merge_pipelines_dir(pipelines_dir)
    digest = payload_hash(payload)
    prev = read_saved_hash(state_file)
    log.info(
        "流水线摘要 hash=%s count=%s prev=%s",
        short_hash(digest),
        len(payload["items"]),
        short_hash(prev or ""),
    )
    if dry_run:
        return {"pushed": False, "dry_run": True, "hash": digest, "payload": payload}
    if not force and prev == digest:
        return {"pushed": False, "dry_run": False, "hash": digest, "payload": payload}
    if not url:
        raise RuntimeError("流水线端点未提供（--pipelines-url，或 --url 以 /status 结尾）")
    validate_url(url)
    if token_value is None:
        if token_file is None:
            raise RuntimeError("未指定口令文件")
        token_value = read_sync_token(token_file)
    synced = push_with_retry(
        url,
        token_value,
        payload,
        max_attempts=max_attempts,
        sleep_fn=sleep_fn,
        opener=opener,
        remerge=lambda: merge_pipelines_dir(pipelines_dir),
    )
    write_saved_hash(state_file, payload_hash(synced))
    return {"pushed": True, "dry_run": False, "hash": payload_hash(synced), "payload": synced}


def payload_hash(payload: dict[str, Any]) -> str:
    return str(payload.get("hash") or "")


def read_saved_hash(state_file: Path) -> Optional[str]:
    try:
        text = state_file.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return None
    except OSError as exc:
        log.warning("读取本地 hash 文件失败: %s", type(exc).__name__)
        return None
    return text or None


def write_saved_hash(state_file: Path, digest: str) -> None:
    state_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_file.with_name(state_file.name + ".tmp")
    tmp.write_text(digest + "\n", encoding="utf-8")
    tmp.replace(state_file)


def token_file_mode(path: Path) -> int:
    st = path.stat()
    return stat.S_IMODE(st.st_mode)


def read_sync_token(token_file: Path) -> str:
    if not token_file.exists():
        raise RuntimeError(f"口令文件不存在: {token_file}")
    mode = token_file_mode(token_file)
    if mode != 0o600:
        raise RuntimeError(
            f"口令文件权限必须是 600，当前是 {mode:o}: {token_file}"
        )
    token = token_file.read_text(encoding="utf-8").strip()
    if not token:
        raise RuntimeError("口令文件为空")
    if "\n" in token or "\r" in token:
        # strip() already removed surrounding newlines; leftover means mid-file break
        raise RuntimeError("口令文件格式无效")
    return token


def validate_url(url: str) -> str:
    if not url or not url.startswith(("http://", "https://")):
        raise RuntimeError("端点 URL 必须通过 --url 或环境变量 SYNC_URL 提供，且以 http:// 或 https:// 开头")
    return url


def short_hash(digest: str) -> str:
    return digest[:12] if digest else "-"


def put_status(
    url: str,
    token: str,
    payload: dict[str, Any],
    opener: Optional[Callable[..., Any]] = None,
) -> tuple[int, bool]:
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="PUT",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        },
    )
    open_fn = opener or urllib.request.urlopen
    with open_fn(req, timeout=30) as resp:
        status = int(getattr(resp, "status", 200))
        raw = resp.read()
    written = True
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict) and "written" in parsed:
                written = bool(parsed["written"])
        except (UnicodeError, json.JSONDecodeError):
            pass
    return status, written


def push_with_retry(
    url: str,
    token: str,
    payload: dict[str, Any],
    *,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    sleep_fn: Callable[[float], None] = time.sleep,
    opener: Optional[Callable[..., Any]] = None,
    remerge: Optional[Callable[[], dict[str, Any]]] = None,
) -> dict[str, Any]:
    """失败则指数退避重试；退避期间可重新合并，始终推最新一份。"""
    delay = 1.0
    last_error = "unknown"
    current = payload
    attempts = max(1, max_attempts)
    for attempt in range(1, attempts + 1):
        try:
            status, written = put_status(url, token, current, opener=opener)
            if 200 <= status < 300:
                log.info(
                    "synced hash=%s http=%s written=%s attempt=%s",
                    short_hash(payload_hash(current)),
                    status,
                    written,
                    attempt,
                )
                return current
            last_error = f"http_{status}"
            log.warning(
                "推送失败 hash=%s http=%s attempt=%s",
                short_hash(payload_hash(current)),
                status,
                attempt,
            )
        except urllib.error.HTTPError as exc:
            last_error = f"http_{exc.code}"
            log.warning(
                "推送失败 hash=%s http=%s attempt=%s",
                short_hash(payload_hash(current)),
                exc.code,
                attempt,
            )
        except urllib.error.URLError:
            last_error = "network_error"
            log.warning(
                "网络错误 hash=%s attempt=%s",
                short_hash(payload_hash(current)),
                attempt,
            )
        except TimeoutError:
            last_error = "timeout"
            log.warning(
                "请求超时 hash=%s attempt=%s",
                short_hash(payload_hash(current)),
                attempt,
            )
        if attempt >= attempts:
            break
        log.info(
            "retry in %ss attempt=%s hash=%s",
            int(delay),
            attempt,
            short_hash(payload_hash(current)),
        )
        sleep_fn(delay)
        delay = min(delay * 2, MAX_BACKOFF_SEC)
        if remerge is not None:
            current = remerge()
    raise RuntimeError(f"推送失败: {last_error}")


def summarize(payload: dict[str, Any]) -> str:
    items = payload.get("items") or {}
    ids = ",".join(sorted(items.keys())) if items else "(无)"
    return (
        f"hash={payload_hash(payload)} "
        f"updated_at={payload.get('updated_at')} "
        f"count={len(items)} ids={ids}"
    )


def run_once(
    *,
    status_dir: Path,
    state_file: Path,
    url: Optional[str],
    token_file: Optional[Path],
    force: bool,
    dry_run: bool,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    sleep_fn: Callable[[float], None] = time.sleep,
    opener: Optional[Callable[..., Any]] = None,
    token_value: Optional[str] = None,
) -> dict[str, Any]:
    payload = merge_status_dir(status_dir)
    digest = payload_hash(payload)
    prev = read_saved_hash(state_file)
    log.info("合并完成 %s prev=%s", summarize(payload), short_hash(prev or ""))

    if dry_run:
        if force:
            action = "force-would-push"
        elif prev == digest:
            action = "would-skip"
        else:
            action = "would-push"
        log.info("dry-run %s hash=%s", action, digest)
        return {"pushed": False, "dry_run": True, "hash": digest, "payload": payload}

    if not force and prev == digest:
        log.info("hash 未变化，跳过推送 hash=%s", short_hash(digest))
        return {"pushed": False, "dry_run": False, "hash": digest, "payload": payload}

    if token_value is None:
        if token_file is None:
            raise RuntimeError("未指定口令文件")
        token_value = read_sync_token(token_file)
    if not url:
        raise RuntimeError("端点 URL 必须通过 --url 或环境变量 SYNC_URL 提供")
    validate_url(url)

    synced = push_with_retry(
        url,
        token_value,
        payload,
        max_attempts=max_attempts,
        sleep_fn=sleep_fn,
        opener=opener,
        remerge=lambda: merge_status_dir(status_dir),
    )
    write_saved_hash(state_file, payload_hash(synced))
    return {"pushed": True, "dry_run": False, "hash": payload_hash(synced), "payload": synced}


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="合并 status/*.json（STATUS_DIR）并在 hash 变化时 PUT 到 Worker /status"
    )
    parser.add_argument(
        "--status-dir",
        default=os.environ.get("STATUS_DIR", DEFAULT_STATUS_DIR),
        help="状态 JSON 目录（也可用环境变量 STATUS_DIR）",
    )
    parser.add_argument(
        "--token-file",
        default=os.environ.get("SYNC_TOKEN_FILE", DEFAULT_TOKEN_FILE),
        help="SYNC_TOKEN 文件路径，权限必须是 600（也可用环境变量 SYNC_TOKEN_FILE）",
    )
    parser.add_argument(
        "--url",
        default=os.environ.get("SYNC_URL", ""),
        help="Worker 的 /status 端点（也可用环境变量 SYNC_URL）",
    )
    parser.add_argument(
        "--state-file",
        default=os.environ.get("SYNC_STATE_FILE", DEFAULT_STATE_FILE),
        help="保存上次成功推送 hash 的本地文件",
    )
    parser.add_argument("--once", action="store_true", help="只运行一轮（可与 --force 合用做全量推送）")
    parser.add_argument("--force", action="store_true", help="忽略本地 hash，强制推送")
    parser.add_argument("--loop", action="store_true", help="循环运行，仅在 hash 变化时推送")
    parser.add_argument(
        "--interval",
        type=float,
        default=float(os.environ.get("SYNC_INTERVAL", DEFAULT_INTERVAL)),
        help=f"循环间隔秒数，默认 {DEFAULT_INTERVAL}",
    )
    parser.add_argument(
        "--min-interval",
        type=float,
        default=float(os.environ.get("SYNC_MIN_INTERVAL", DEFAULT_MIN_INTERVAL)),
        help=f"两次实际推送的最短间隔秒数，默认 {DEFAULT_MIN_INTERVAL}",
    )
    parser.add_argument("--dry-run", action="store_true", help="只打印合并摘要和 hash，不读口令、不发请求")
    parser.add_argument(
        "--max-attempts",
        type=int,
        default=int(os.environ.get("SYNC_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS)),
        help="单轮推送最大尝试次数",
    )
    parser.add_argument(
        "--pipelines-dir",
        default=os.environ.get("PIPELINES_DIR", DEFAULT_PIPELINES_DIR),
        help="交接单目录（读 <dir>/*/*.json；只上传 8 个摘要字段）",
    )
    parser.add_argument(
        "--pipelines-url",
        default=os.environ.get("SYNC_PIPELINES_URL", ""),
        help="Worker 的 /pipelines 端点；不填则由 --url（以 /status 结尾）推出",
    )
    parser.add_argument(
        "--pipelines-state-file",
        default=os.environ.get("SYNC_PIPELINES_STATE_FILE", ""),
        help="流水线上次成功推送 hash 文件；默认在 --state-file 同目录的 pipelines-last-ok.hash",
    )
    parser.add_argument("--no-pipelines", action="store_true", help="不同步流水线摘要，只推 /status")
    parser.add_argument(
        "--export-pipelines",
        default="",
        metavar="FILE",
        help="只把流水线摘要写到本地 JSON 文件后退出（不联网、不读口令）",
    )
    args = parser.parse_args(argv)
    if args.once and args.loop:
        parser.error("--once 与 --loop 不能同时使用")
    if not args.once and not args.loop:
        args.once = True
    if args.interval <= 0:
        parser.error("--interval 必须大于 0")
    if args.min_interval < 0:
        parser.error("--min-interval 不能为负")
    if args.max_attempts < 1:
        parser.error("--max-attempts 必须至少为 1")
    return args


def main(argv: Optional[list[str]] = None) -> int:
    setup_logging()
    args = parse_args(argv)
    status_dir = Path(args.status_dir)
    state_file = Path(args.state_file)
    token_file = Path(args.token_file)
    url = args.url.strip() or None
    last_push_ts = 0.0
    pipelines_dir = Path(args.pipelines_dir)
    pipelines_url = args.pipelines_url.strip() or derive_pipelines_url(url)
    pipelines_state = (
        Path(args.pipelines_state_file)
        if args.pipelines_state_file
        else state_file.with_name("pipelines-last-ok.hash")
    )

    if args.export_pipelines:
        try:
            payload = export_pipelines(pipelines_dir, Path(args.export_pipelines))
        except (OSError, FileNotFoundError) as exc:
            log.error("导出失败: %s", type(exc).__name__)
            return 1
        log.info("已导出流水线摘要 count=%s hash=%s", len(payload["items"]), short_hash(payload["hash"]))
        return 0

    def pipelines_cycle(force: bool) -> None:
        if args.no_pipelines:
            return
        try:
            run_pipelines_once(
                pipelines_dir=pipelines_dir,
                state_file=pipelines_state,
                url=pipelines_url,
                token_file=None if args.dry_run else token_file,
                force=force,
                dry_run=args.dry_run,
                max_attempts=args.max_attempts,
            )
        except FileNotFoundError as exc:
            log.warning("%s，跳过流水线同步", exc)
        except RuntimeError as exc:
            # 口令/端点问题已由 /status 那一路报告；这里只记录，不影响状态同步
            log.warning("流水线同步失败: %s", exc)

    def cycle(force: bool) -> dict[str, Any]:
        nonlocal last_push_ts
        now = time.time()
        if (
            not args.dry_run
            and force is False
            and last_push_ts
            and (now - last_push_ts) < args.min_interval
        ):
            # 最短写入间隔：本轮若原本就要因 hash 变化而推，则推迟到下一轮。
            # 先合并看一眼是否真的需要推，避免误推迟 force。
            payload = merge_status_dir(status_dir)
            prev = read_saved_hash(state_file)
            if prev == payload_hash(payload):
                return {"pushed": False, "hash": payload_hash(payload), "payload": payload}
            log.info("距上次推送不足 %s 秒，本轮跳过", args.min_interval)
            return {"pushed": False, "deferred": True, "hash": payload_hash(payload), "payload": payload}
        result = run_once(
            status_dir=status_dir,
            state_file=state_file,
            url=url,
            token_file=None if args.dry_run else token_file,
            force=force,
            dry_run=args.dry_run,
            max_attempts=args.max_attempts,
        )
        if result.get("pushed"):
            last_push_ts = time.time()
        pipelines_cycle(force)
        return result

    try:
        if args.once:
            # --once 默认按 hash 变化才推；加 --force 则忽略 hash 全量推送。
            cycle(force=args.force)
            return 0
        assert args.loop
        log.info("进入循环 interval=%s", args.interval)
        while True:
            try:
                cycle(force=args.force)
            except Exception as exc:  # 网络等错误：记录后进入下一轮
                # 不把异常原文中可能出现的 URL 查询串完整打出
                log.warning("本轮失败，下一轮继续: %s", type(exc).__name__)
            time.sleep(args.interval)
    except KeyboardInterrupt:
        log.info("收到中断，退出")
        return 0
    except RuntimeError as exc:
        log.error("%s", exc)
        return 2 if "权限必须是 600" in str(exc) or "口令文件" in str(exc) else 1
    except FileNotFoundError as exc:
        log.error("%s", exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
