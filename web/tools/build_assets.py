#!/usr/bin/env python3
"""
AI 办公室 v3 前端素材构建脚本（可重复运行、幂等）。

从 config/characters.json 读取源图路径：
- scene.background_src     -> assets/office-bg.webp (保持原尺寸, quality ~85)
- characters[*].sprites.*  -> assets/sprites/<id>-<pose>.webp
                              (计算 alpha > 20 的包围框, 清理 alpha <= 20 杂边,
                               按包围框裁剪并等比缩至高 600, 在 manifest 记录 bbox)
- characters[*].avatar_src -> assets/avatars/<id>.webp (256x256, 缺源图但已有 webp 时保留)

并输出 assets/manifest.json 供前端精准锚点定位与动态替换素材。
仅依赖 Pillow；缺文件时打印警告并跳过，不报错退出。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

ALPHA_THRESHOLD = 20
OPAQUE_ALPHA_THRESHOLD = 250
SPRITE_TARGET_HEIGHT = 600
AVATAR_SIZE = (256, 256)
BG_QUALITY = 85
SPRITE_QUALITY = 85
AVATAR_QUALITY = 85
POSE_KEYS = ("seated", "walk", "rest")

try:
    RESAMPLE_LANCZOS = Image.Resampling.LANCZOS
except AttributeError:
    RESAMPLE_LANCZOS = Image.LANCZOS


def resolve_src_path(web_dir: Path, raw_path: str) -> Path:
    path = Path(raw_path)
    if path.is_absolute():
        return path
    return (web_dir / path).resolve()


def normalize_alpha(
    img: Image.Image,
    low_threshold: int = ALPHA_THRESHOLD,
    opaque_threshold: int = OPAQUE_ALPHA_THRESHOLD,
) -> Image.Image:
    """将 alpha <= low_threshold 的像素 RGBA 清零，并将 alpha >= opaque_threshold 的像素 alpha 设为 255。"""
    rgba = img.convert("RGBA")
    r, g, b, a = rgba.split()
    mask = a.point(lambda v: 255 if v > low_threshold else 0)
    a_norm = a.point(lambda v: 255 if v >= opaque_threshold else (v if v > low_threshold else 0))
    zero = Image.new("L", rgba.size, 0)
    return Image.merge(
        "RGBA",
        (
            Image.composite(r, zero, mask),
            Image.composite(g, zero, mask),
            Image.composite(b, zero, mask),
            a_norm,
        ),
    )


def snap_opaque_alpha(img: Image.Image, opaque_threshold: int = OPAQUE_ALPHA_THRESHOLD) -> Image.Image:
    """缩放后将 alpha >= opaque_threshold 的主体像素统一归到 255，避免轻微半透。"""
    rgba = img.convert("RGBA")
    r, g, b, a = rgba.split()
    a_snapped = a.point(lambda v: 255 if v >= opaque_threshold else v)
    return Image.merge("RGBA", (r, g, b, a_snapped))


def build_background(src_path: Path, out_path: Path) -> dict[str, Any] | None:
    if not src_path.is_file():
        print(f"[WARN] 缺少底图文件，已跳过：{src_path}", file=sys.stderr)
        if out_path.is_file():
            with Image.open(out_path) as existing:
                w, h = existing.size
            return {
                "path": "assets/office-bg.webp",
                "width": w,
                "height": h,
            }
        return None

    with Image.open(src_path) as raw:
        img = raw.convert("RGB")
        width, height = img.size
        out_path.parent.mkdir(parents=True, exist_ok=True)
        img.save(out_path, format="WEBP", quality=BG_QUALITY, method=6)

    print(f"[OK] background -> {out_path.name} ({width}x{height})")
    return {
        "path": "assets/office-bg.webp",
        "width": width,
        "height": height,
    }


def build_sprite(
    member_id: str,
    pose: str,
    src_path: Path,
    out_path: Path,
) -> dict[str, Any] | None:
    if not src_path.is_file():
        print(f"[WARN] 缺少角色素材 ({member_id}/{pose})，已跳过：{src_path}", file=sys.stderr)
        return None

    with Image.open(src_path) as raw:
        orig_w, orig_h = raw.size
        cleaned = normalize_alpha(raw, ALPHA_THRESHOLD, OPAQUE_ALPHA_THRESHOLD)
        alpha_band = cleaned.getchannel("A")
        bbox = alpha_band.getbbox()
        if bbox is None:
            print(
                f"[WARN] 角色素材无 alpha>{ALPHA_THRESHOLD} 像素 ({member_id}/{pose})，已跳过：{src_path}",
                file=sys.stderr,
            )
            return None

        cropped = cleaned.crop(bbox)
        cropped_w, cropped_h = cropped.size

        target_h = SPRITE_TARGET_HEIGHT
        target_w = max(1, round(cropped_w * target_h / cropped_h))
        resized = snap_opaque_alpha(
            cropped.resize((target_w, target_h), resample=RESAMPLE_LANCZOS),
            OPAQUE_ALPHA_THRESHOLD,
        )

        out_path.parent.mkdir(parents=True, exist_ok=True)
        resized.save(out_path, format="WEBP", quality=SPRITE_QUALITY, method=6)

    rel_path = f"assets/sprites/{out_path.name}"
    print(
        f"[OK] sprite/{member_id}/{pose} -> {out_path.name} {target_w}x{target_h} "
        f"(bbox {list(bbox)}, cropped {cropped_w}x{cropped_h} from {orig_w}x{orig_h})"
    )
    return {
        "path": rel_path,
        "width": target_w,
        "height": target_h,
        "cropped": True,
        "cropped_width": cropped_w,
        "cropped_height": cropped_h,
        "original_width": orig_w,
        "original_height": orig_h,
        "bbox": list(bbox),
        "alpha_threshold": ALPHA_THRESHOLD,
    }


def build_avatar(
    member_id: str,
    src_path: Path | None,
    out_path: Path,
) -> dict[str, Any] | None:
    if src_path is None or not src_path.is_file():
        if src_path is not None:
            print(f"[WARN] 缺少头像源文件 ({member_id})，已跳过重编：{src_path}", file=sys.stderr)
        if out_path.is_file():
            with Image.open(out_path) as existing:
                w, h = existing.size
            return {
                "path": f"assets/avatars/{out_path.name}",
                "width": w,
                "height": h,
            }
        return None

    with Image.open(src_path) as raw:
        cleaned = normalize_alpha(raw, ALPHA_THRESHOLD, OPAQUE_ALPHA_THRESHOLD)
        fitted = snap_opaque_alpha(
            ImageOps.fit(
                cleaned,
                AVATAR_SIZE,
                method=RESAMPLE_LANCZOS,
                centering=(0.5, 0.5),
            ),
            OPAQUE_ALPHA_THRESHOLD,
        )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        fitted.save(out_path, format="WEBP", quality=AVATAR_QUALITY, method=6)

    print(f"[OK] avatar/{member_id} -> {out_path.name} ({AVATAR_SIZE[0]}x{AVATAR_SIZE[1]})")
    return {
        "path": f"assets/avatars/{out_path.name}",
        "width": AVATAR_SIZE[0],
        "height": AVATAR_SIZE[1],
    }


def clean_stale_sprite_webps(out_dir: Path, expected_names: set[str]) -> list[str]:
    """清理 assets/sprites 下不再由当前 config 产出的旧 .webp 文件。"""
    if not out_dir.is_dir() or not expected_names:
        return []

    out_dir_resolved = out_dir.resolve()
    removed: list[str] = []
    for entry in sorted(out_dir.iterdir()):
        if entry.is_symlink() or not entry.is_file():
            continue
        if entry.suffix.lower() != ".webp":
            continue
        if entry.resolve().parent != out_dir_resolved:
            continue
        if entry.name not in expected_names:
            entry.unlink()
            rel = f"assets/sprites/{entry.name}"
            removed.append(rel)
            print(f"[CLEAN] 删除过期 .webp：{rel}")
    return removed


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    web_dir = script_dir.parent
    config_path = web_dir / "config" / "characters.json"

    if not config_path.is_file():
        print(f"[WARN] 缺少配置文件：{config_path}", file=sys.stderr)
        return 1

    with config_path.open("r", encoding="utf-8") as fp:
        config = json.load(fp)

    assets_dir = web_dir / "assets"
    out_sprites_dir = assets_dir / "sprites"
    out_avatars_dir = assets_dir / "avatars"

    assets_dir.mkdir(parents=True, exist_ok=True)
    out_sprites_dir.mkdir(parents=True, exist_ok=True)
    out_avatars_dir.mkdir(parents=True, exist_ok=True)

    manifest: dict[str, Any] = {
        "version": 3.1,
        "alpha_threshold": ALPHA_THRESHOLD,
        "opaque_alpha_threshold": OPAQUE_ALPHA_THRESHOLD,
        "sprite_target_height": SPRITE_TARGET_HEIGHT,
        "avatar_size": AVATAR_SIZE[0],
        "bg_quality": BG_QUALITY,
        "background": None,
        "sprites": {},
        "avatars": {},
    }

    scene_cfg = config.get("scene") or {}
    bg_src_raw = scene_cfg.get("background_src")
    if isinstance(bg_src_raw, str) and bg_src_raw.strip():
        bg_info = build_background(
            resolve_src_path(web_dir, bg_src_raw.strip()),
            assets_dir / "office-bg.webp",
        )
        if bg_info is not None:
            manifest["background"] = bg_info
    else:
        print("[WARN] config.scene.background_src 未配置，跳过底图构建", file=sys.stderr)

    expected_sprite_names: set[str] = set()
    characters = config.get("characters") or []
    for char in characters:
        member_id = str(char.get("id") or "").strip()
        if not member_id:
            continue

        sprites_cfg = char.get("sprites") or {}
        pose_map: dict[str, Any] = {}
        for pose in POSE_KEYS:
            src_raw = sprites_cfg.get(pose)
            if not isinstance(src_raw, str) or not src_raw.strip():
                continue
            out_name = f"{member_id}-{pose}.webp"
            expected_sprite_names.add(out_name)
            info = build_sprite(
                member_id,
                pose,
                resolve_src_path(web_dir, src_raw.strip()),
                out_sprites_dir / out_name,
            )
            if info is not None:
                pose_map[pose] = info

        if pose_map:
            manifest["sprites"][member_id] = pose_map

        avatar_src_raw = char.get("avatar_src")
        avatar_src_path = (
            resolve_src_path(web_dir, avatar_src_raw.strip())
            if isinstance(avatar_src_raw, str) and avatar_src_raw.strip()
            else None
        )
        avatar_info = build_avatar(
            member_id,
            avatar_src_path,
            out_avatars_dir / f"{member_id}.webp",
        )
        if avatar_info is not None:
            manifest["avatars"][member_id] = avatar_info

    removed = clean_stale_sprite_webps(out_sprites_dir, expected_sprite_names)
    if not removed:
        print("[CLEAN] 无过期 sprite .webp 需要删除")

    manifest_path = assets_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"[OK] manifest -> {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
