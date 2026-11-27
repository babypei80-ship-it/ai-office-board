#!/usr/bin/env python3
"""走路路径自测（v3.3 网格版，取代旧的 path_graph 手工连线检查）。

1. 调 node tools/dump_walk_routes.js：用页面同一份 walkgrid.js 枚举所有工位 ↔ 休息区坐位/站位/走道点/门口点，
   以及目的地之间互走的 A* 拉直路线。
2. 每段按 0.5px 采样，对照原始障碍标签图 config/walk-labels.png（未外扩）：
   - 普通段：采样点必须落在自由地面（0），否则记一次“穿越障碍”；
   - 离座/入座短段（首/尾段，从臀部锚点到出口）：只允许落在自己的椅子/沙发/吧台凳上，碰到墙或其他家具也算穿越。
3. 门规则：采样点所在区域（房间多边形 / 门矩形 / 大厅）序列中，房间与大厅之间切换时中间必须经过该房间的门。
4. 额外统计：普通段采样点离原始障碍 < 2px 的数量（贴边）。
5. 走路精灵：检查每张 *-walk.webp 的 alpha(>20) 包围框底边 = 图片底边（脚底即渲染框底边 = 路径点）。

退出码 0 = 全部通过。
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

WEB = Path(__file__).resolve().parent.parent
FREE, WALL = 0, 1


def point_in_poly(x: float, y: float, poly) -> bool:
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def dilate(mask: np.ndarray, r: int) -> np.ndarray:
    out = mask.copy()
    h, w = mask.shape
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx * dx + dy * dy > r * r or (dx == 0 and dy == 0):
                continue
            src = mask[max(0, -dy):h - max(0, dy), max(0, -dx):w - max(0, dx)]
            out[max(0, dy):h - max(0, -dy), max(0, dx):w - max(0, -dx)] |= src
    return out


def main() -> int:
    grid = json.loads((WEB / "config" / "walk-grid.json").read_text(encoding="utf-8"))
    labels = np.asarray(Image.open(WEB / grid["labels_png"]), dtype=np.uint8)
    H, W = labels.shape
    near2 = dilate(labels != FREE, 2)
    ids = grid["obstacle_ids"]
    rooms = grid["rooms"]
    doors = grid["doors"]
    door_room = grid["door_room"]

    out = subprocess.run(["node", str(WEB / "tools" / "dump_walk_routes.js")], check=True, capture_output=True, text=True)
    data = json.loads(out.stdout)
    routes = data["routes"]

    def region(x: float, y: float) -> str:
        for d, (x1, y1, x2, y2) in doors.items():
            if x1 <= x <= x2 and y1 <= y <= y2:
                return "door:" + door_room[d]
        for rid, poly in rooms.items():
            if point_in_poly(x, y, poly):
                return "room:" + rid
        return "hall"

    problems: list[str] = []
    n_routes = n_segments = n_samples = crossings = door_violations = hug = 0
    stub_segments = 0
    max_len = 0.0
    for rt in routes:
        pts = rt["points"]
        tag = f'{rt["from"]} -> {rt["to"]}'
        if not pts:
            problems.append(f"{tag}: 无路线（不可达）")
            continue
        n_routes += 1
        own_start = {ids[o] for o in rt["own_start"]}
        own_end = {ids[o] for o in rt["own_end"]}
        regions: list[str] = []
        route_cross = 0
        length = 0.0
        for k in range(len(pts) - 1):
            p, q = pts[k], pts[k + 1]
            seg_len = math.hypot(q["x"] - p["x"], q["y"] - p["y"])
            length += seg_len
            n_segments += 1
            is_start_stub = k == 0 and bool(rt["own_start"])
            is_end_stub = k == len(pts) - 2 and bool(rt["own_end"])
            allowed = (own_start if is_start_stub else set()) | (own_end if is_end_stub else set())
            if is_start_stub or is_end_stub:
                stub_segments += 1
            steps = max(1, int(math.ceil(seg_len * 2)))
            for i in range(steps + 1):
                t = i / steps
                x = p["x"] + (q["x"] - p["x"]) * t
                y = p["y"] + (q["y"] - p["y"]) * t
                xi = min(W - 1, max(0, int(round(x))))
                yi = min(H - 1, max(0, int(round(y))))
                v = int(labels[yi, xi])
                n_samples += 1
                if v != FREE and v not in allowed:
                    route_cross += 1
                if not (is_start_stub or is_end_stub) and near2[yi, xi]:
                    hug += 1
                rg = region(x, y)
                if not regions or regions[-1] != rg:
                    regions.append(rg)
        max_len = max(max_len, length)
        if route_cross:
            crossings += route_cross
            problems.append(f"{tag}: {route_cross} 个采样点落在障碍/墙上")
        # 门规则：room:X 与 hall 之间必须夹 door:X
        for a, b in zip(regions, regions[1:]):
            ka, kb = a.split(":")[0], b.split(":")[0]
            if {ka, kb} == {"room", "hall"} or (ka == "room" and kb == "room"):
                door_violations += 1
                problems.append(f"{tag}: 未经门直接 {a} -> {b}")
            if {ka, kb} == {"room", "door"} and a.split(":")[1] != b.split(":")[1]:
                door_violations += 1
                problems.append(f"{tag}: 经别的房间的门 {a} -> {b}")

    # 走路精灵脚底
    sprite_bad = []
    manifest = json.loads((WEB / "assets" / "manifest.json").read_text(encoding="utf-8"))
    for mid, poses in manifest.get("sprites", {}).items():
        info = poses.get("walk")
        if not info:
            continue
        im = Image.open(WEB / info["path"])
        alpha = np.asarray(im.convert("RGBA"))[:, :, 3]
        rows = np.where((alpha > 20).any(axis=1))[0]
        if len(rows) == 0 or rows[-1] != alpha.shape[0] - 1:
            sprite_bad.append(mid)
    if sprite_bad:
        problems.append(f"walk 精灵 alpha 底边未贴图片底边：{sprite_bad}")

    print(f"routes={n_routes}/{len(routes)} unreachable={data['failed']} segments={n_segments} "
          f"stub_segments={stub_segments} samples={n_samples}")
    print(f"crossings={crossings} door_violations={door_violations} hug_lt2px={hug} "
          f"longest_route_px={max_len:.0f} walk_sprites_bottom_ok={len(manifest.get('sprites', {})) - len(sprite_bad)}")
    if problems:
        for line in problems[:60]:
            print("  -", line)
        print(f"check_paths: {len(problems)} 个问题")
        return 1
    print("check_paths: 0 个问题")
    return 0


if __name__ == "__main__":
    sys.exit(main())
