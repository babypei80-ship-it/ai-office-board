#!/usr/bin/env python3
"""生成 AI 办公室可行走网格 web/config/walk-grid.json（+ 原始障碍标签图 walk-labels.png）。

做法（离线，不调用任何模型）：
1. 以 v8d 底图 1536x1024 为坐标系，按“地面”多边形画出可走区域（大厅 + 4 间管理室内部 + 视频组内部）。
2. 房间外轮廓（含墙厚）整体涂成墙，再把房间内部地面挖回来；房间与大厅之间只在“门”矩形处挖通。
   会议室未开放（无人去），整体当作墙。
3. 叠加家具障碍（桌、椅、沙发、冰箱、吧台、吧台凳、茶几、绿植、机柜），坐标是对着底图 2 倍放大网格图量出来的估计值。
4. 底图像素：从图像四边做 flood fill，亮度 < 45 的外部黑底一律视为墙（防止地面多边形画出建筑外）。
5. 障碍外扩 PAD 像素（圆盘膨胀），再按 CELL 像素一格采样格心，得到可走网格；只保留最大连通块。
6. 为每个工位 / 休息区坐位算“离座出口”：从臀部锚点 xy 出发，找最近的可走格心，且这段直线只允许
   穿过自己的椅子/沙发/吧台凳（不允许穿桌子、墙）。站位和走道点吸附到最近可走格心。

用法：python3 web/tools/build_walk_grid.py   （改了底图、seating 或下面的障碍数据后重跑）
"""
from __future__ import annotations

import json
import math
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

WEB = Path(__file__).resolve().parent.parent
CFG = WEB / "config" / "characters.json"
OUT_JSON = WEB / "config" / "walk-grid.json"
OUT_LABELS = WEB / "config" / "walk-labels.png"

CELL = 8   # 网格边长（底图像素）
PAD = 8    # 障碍外扩余量（像素）；格心离原始障碍 >= PAD，格内任一点 >= PAD - 4*sqrt2 ≈ 2.3px
W, H = 1536, 1024

FREE, WALL = 0, 1

# ---------- 地面（可走）多边形 ----------
HALL = [(328, 190), (1030, 190), (1030, 866), (1300, 866), (1380, 852), (1440, 830),
        (1470, 800), (1470, 900), (328, 900)]
HALL_SOUTH_Y = 866  # 南墙内沿（主门处同样到此为止）

ROOMS = {
    # 管理室：西侧为弧形外墙，东侧为玻璃隔断（门在玻璃隔断上）
    "mgmt1": [(98, 196), (300, 196), (300, 298), (98, 298), (78, 262), (80, 228)],
    "mgmt2": [(92, 342), (300, 342), (300, 452), (92, 452), (74, 418), (76, 372)],
    "mgmt3": [(92, 500), (300, 500), (300, 612), (92, 612), (72, 578), (74, 530)],
    "mgmt4": [(92, 662), (300, 662), (300, 790), (110, 790), (74, 750), (74, 692)],
    # 视频组：西墙 x≈1020-1050，南侧是弧形玻璃（内侧留 ~8px 当墙厚）
    "video": [(1052, 410), (1440, 410), (1458, 440), (1458, 720), (1440, 768), (1405, 798),
              (1360, 813), (1300, 818), (1230, 810), (1180, 788), (1140, 760), (1108, 728),
              (1090, 700), (1052, 700)],
}
# 房间外轮廓（含墙厚），先整体涂墙
ROOM_SHELLS = {
    "mgmt_column": [(0, 120), (330, 120), (330, 836), (0, 836)],
    "meeting": [(1022, 100), (1460, 100), (1490, 140), (1490, 335), (1460, 375), (1022, 375)],
    "video": [(1018, 376), (1450, 376), (1495, 420), (1495, 700), (1472, 780), (1422, 816),
              (1362, 838), (1300, 842), (1228, 835), (1172, 810), (1128, 780), (1096, 742),
              (1076, 706), (1018, 706)],
}
# 门：墙上挖通的矩形（x1, y1, x2, y2），连接房间内部与大厅
DOORS = {
    "door_mgmt1": (296, 222, 336, 290),
    "door_mgmt2": (296, 370, 336, 446),
    "door_mgmt3": (296, 526, 336, 604),
    "door_mgmt4": (296, 690, 336, 774),
    "door_video": (1014, 586, 1058, 690),
}
# 门所属房间（用于自测“只能从门进出”）
DOOR_ROOM = {"door_mgmt1": "mgmt1", "door_mgmt2": "mgmt2", "door_mgmt3": "mgmt3",
             "door_mgmt4": "mgmt4", "door_video": "video"}

# ---------- 家具障碍（地面投影估计，矩形 x1,y1,x2,y2 或多边形） ----------
OBSTACLES: list[tuple[str, object]] = [
    # 北侧窗台与绿植 / 休息区
    ("plant_lounge_left", (352, 190, 402, 234)),
    ("sofa", (362, 210, 470, 292)),
    ("fridge", (465, 158, 512, 252)),
    ("counter", (508, 190, 602, 254)),
    ("stools", (520, 222, 590, 274)),
    ("coffee_table", (447, 268, 507, 312)),
    ("plant_window_mid", (604, 192, 642, 232)),
    # 主管台（腰形桌）与主管椅
    ("lead_desk", [(668, 240), (690, 225), (750, 228), (765, 240), (830, 240), (850, 228),
                   (910, 224), (927, 240), (925, 290), (900, 305), (800, 312), (700, 305), (672, 290)]),
    ("lead_chair", (765, 185, 830, 240)),
    ("plant_window_east", (938, 190, 984, 234)),
    # 长桌 + 6 把椅子
    ("long_table", (713, 333, 832, 778)),
    ("chair_A1", (646, 372, 708, 468)), ("chair_A2", (646, 478, 708, 578)), ("chair_A3", (646, 592, 708, 698)),
    ("chair_B1", (840, 372, 904, 468)), ("chair_B2", (840, 478, 904, 578)), ("chair_B3", (840, 592, 904, 698)),
    # 视频组
    ("video_table", (1222, 482, 1297, 782)),
    ("chair_video1", (1150, 515, 1208, 612)), ("chair_video2", (1150, 627, 1208, 722)),
    ("chair_video3", (1312, 515, 1370, 612)), ("chair_video4", (1312, 627, 1370, 722)),
    ("plant_video", (1400, 500, 1445, 552)),
    # 管理室
    ("mgmt1_plant", (98, 212, 148, 272)), ("mgmt1_desk", (152, 226, 256, 270)), ("chair_mgmt1", (206, 262, 252, 304)),
    ("mgmt2_rack", (88, 332, 148, 448)), ("mgmt2_desk", (168, 358, 258, 422)), ("chair_mgmt2", (226, 398, 268, 462)),
    ("mgmt3_plant", (72, 528, 112, 602)), ("mgmt3_desk", (158, 522, 258, 582)), ("chair_mgmt3", (213, 568, 252, 627)),
    ("mgmt4_plant", (52, 678, 112, 752)), ("mgmt4_desk", (148, 688, 258, 742)), ("chair_mgmt4", (206, 733, 248, 792)),
    # 主门右侧绿植
    ("plant_main_door", (428, 846, 474, 900)),
]
# 坐位 → 允许离座时穿过的“自己的家具”
SEAT_OWN = {
    "grokbot": ["lead_chair"],
    "A1": ["chair_A1"], "A2": ["chair_A2"], "A3": ["chair_A3"],
    "B1": ["chair_B1"], "B2": ["chair_B2"], "B3": ["chair_B3"],
    "video1": ["chair_video1"], "video2": ["chair_video2"], "video3": ["chair_video3"], "video4": ["chair_video4"],
    "mgmt1": ["chair_mgmt1"], "mgmt2": ["chair_mgmt2"], "mgmt3": ["chair_mgmt3"], "mgmt4": ["chair_mgmt4"],
}
SPOT_OWN = {
    "sofa_left": ["sofa"], "sofa_right": ["sofa"],
    "stool_left": ["stools", "counter"], "stool_right": ["stools", "counter"],
}


def draw_shape(draw: ImageDraw.ImageDraw, shape, value: int) -> None:
    if isinstance(shape, tuple) and len(shape) == 4 and not isinstance(shape[0], tuple):
        draw.rectangle(shape, fill=value)
    else:
        draw.polygon([tuple(p) for p in shape], fill=value)


def exterior_dark_mask(bg_path: Path) -> np.ndarray:
    """底图外部黑底：亮度<45 且与图像边缘连通。"""
    im = np.asarray(Image.open(bg_path).convert("L"), dtype=np.uint8)
    dark = im < 45
    out = np.zeros_like(dark)
    q = deque()
    h, w = dark.shape
    for x in range(w):
        for y in (0, h - 1):
            if dark[y, x] and not out[y, x]:
                out[y, x] = True
                q.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if dark[y, x] and not out[y, x]:
                out[y, x] = True
                q.append((y, x))
    while q:
        y, x = q.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and dark[ny, nx] and not out[ny, nx]:
                out[ny, nx] = True
                q.append((ny, nx))
    return out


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


def main() -> None:
    cfg = json.loads(CFG.read_text(encoding="utf-8"))
    bg_path = WEB / cfg["scene"]["background_src"]

    # 1) 原始标签图：0 自由地面，1 墙/建筑外，k>=2 家具
    lab = Image.new("L", (W, H), WALL)
    d = ImageDraw.Draw(lab)
    draw_shape(d, HALL, FREE)
    for shell in ROOM_SHELLS.values():
        draw_shape(d, shell, WALL)
    for poly in ROOMS.values():
        draw_shape(d, poly, FREE)
    for rect in DOORS.values():
        draw_shape(d, rect, FREE)
    d.rectangle((0, HALL_SOUTH_Y, W, H), fill=WALL)
    obstacle_ids = {}
    for idx, (name, shape) in enumerate(OBSTACLES, start=2):
        draw_shape(d, shape, idx)
        obstacle_ids[name] = idx
    labels = np.asarray(lab, dtype=np.uint8).copy()
    ext = exterior_dark_mask(bg_path)
    ext_hits = int(((labels == FREE) & ext).sum())
    labels[ext] = WALL
    Image.fromarray(labels, "L").save(OUT_LABELS, optimize=True)

    # 2) 外扩 + 采样
    blocked = dilate(labels != FREE, PAD)
    cols, rows = W // CELL, H // CELL
    grid = np.zeros((rows, cols), dtype=np.uint8)
    for r in range(rows):
        cy = r * CELL + CELL // 2
        for c in range(cols):
            cx = c * CELL + CELL // 2
            grid[r, c] = 0 if blocked[cy, cx] else 1

    # 3) 只保留最大连通块（8 邻接、禁止切角，与运行时 A* 一致）
    def neighbors(r, c):
        for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            nr, nc = r + dr, c + dc
            if not (0 <= nr < rows and 0 <= nc < cols) or not grid[nr, nc]:
                continue
            if dr and dc and not (grid[r, nc] and grid[nr, c]):
                continue
            yield nr, nc

    comp = -np.ones((rows, cols), dtype=np.int32)
    sizes = []
    for r in range(rows):
        for c in range(cols):
            if grid[r, c] and comp[r, c] < 0:
                cid = len(sizes)
                comp[r, c] = cid
                q = deque([(r, c)])
                n = 0
                while q:
                    a, b = q.popleft()
                    n += 1
                    for na, nb in neighbors(a, b):
                        if comp[na, nb] < 0:
                            comp[na, nb] = cid
                            q.append((na, nb))
                sizes.append(n)
    main_cid = int(np.argmax(sizes))
    dropped = int(sum(sizes) - sizes[main_cid])
    grid = (comp == main_cid).astype(np.uint8)

    def cell_center(r, c):
        return (c * CELL + CELL // 2, r * CELL + CELL // 2)

    def segment_ok(p, q, allowed):
        n = max(1, int(math.ceil(math.hypot(q[0] - p[0], q[1] - p[1]))))
        for i in range(n + 1):
            t = i / n
            x = int(round(p[0] + (q[0] - p[0]) * t))
            y = int(round(p[1] + (q[1] - p[1]) * t))
            v = labels[min(H - 1, max(0, y)), min(W - 1, max(0, x))]
            if v != FREE and v not in allowed:
                return False
        return True

    # 到大厅中心（aisle_hub 附近）的网格测地距离，用于在“离座出口”候选里优先朝门/大厅方向
    hub = (560, 700)
    hr, hc = hub[1] // CELL, hub[0] // CELL
    geo = np.full((rows, cols), np.inf)
    geo[hr, hc] = 0.0
    import heapq
    pq = [(0.0, hr, hc)]
    while pq:
        dcur, a, b = heapq.heappop(pq)
        if dcur > geo[a, b]:
            continue
        for na, nb in neighbors(a, b):
            step = CELL * (math.sqrt(2) if (na != a and nb != b) else 1.0)
            if dcur + step < geo[na, nb]:
                geo[na, nb] = dcur + step
                heapq.heappush(pq, (dcur + step, na, nb))

    def nearest_exit(xy, own, prefer_hall=True):
        """候选 = 直线只穿自己家具即可到达的可走格心（离锚点 <= 最近候选 + 16px）；
        其中取 “1.5×短段长度 + 到大厅中心的网格距离” 最小者，让人朝门/大厅一侧起身。"""
        allowed = {obstacle_ids[o] for o in own}
        cands = []
        for r in range(rows):
            for c in range(cols):
                if not grid[r, c]:
                    continue
                cc = cell_center(r, c)
                dist = math.hypot(cc[0] - xy[0], cc[1] - xy[1])
                if dist > 160:
                    continue
                cands.append((dist, r, c, cc))
        cands.sort()
        valid = []
        for dist, r, c, cc in cands:
            if valid and dist > valid[0][0] + 16:
                break
            if segment_ok(xy, cc, allowed):
                valid.append((dist, r, c, cc))
        if not valid:
            return None
        if not prefer_hall:
            return (valid[0][0], valid[0][3])
        best = min(valid, key=lambda v: 1.5 * v[0] + geo[v[1], v[2]])
        return (best[0], best[3])

    anchors = {}
    for seat in cfg["seats"]:
        own = SEAT_OWN.get(seat["id"], [])
        best = nearest_exit(seat["xy"], own)
        if not best:
            print(f"!! seat {seat['id']} 找不到出口")
            continue
        anchors[f"seat:{seat['id']}"] = {"xy": seat["xy"], "exit": list(best[1]), "own": own}
    points = {}
    for spot in cfg.get("lounge_spots", []):
        if spot.get("kind") == "sit":
            own = SPOT_OWN.get(spot["id"], [])
            best = nearest_exit(spot["xy"], own)
            if not best:
                raise SystemExit(f"spot {spot['id']} 找不到出口")
            anchors[f"spot:{spot['id']}"] = {"xy": spot["xy"], "exit": list(best[1]), "own": own}
        else:
            best = nearest_exit(spot["xy"], [], prefer_hall=False)
            points[f"spot:{spot['id']}"] = list(best[1])

    for node_id, node in cfg.get("path_graph", {}).get("nodes", {}).items():
        best = nearest_exit(node["xy"], [], prefer_hall=False)
        if best:
            points[node_id] = list(best[1])

    out = {
        "version": 1,
        "generator": "web/tools/build_walk_grid.py",
        "background": cfg["scene"]["background_src"],
        "cell": CELL,
        "pad": PAD,
        "cols": cols,
        "rows": rows,
        "note": "grid 每行一个字符串，'1'=可走（格心离原始障碍>=pad），'0'=障碍；anchors 为坐位臀部锚点与离座出口；points 为站位/走道点吸附后的坐标",
        "grid": ["".join("1" if v else "0" for v in row) for row in grid],
        "anchors": anchors,
        "points": points,
        "doors": {k: list(v) for k, v in DOORS.items()},
        "door_room": DOOR_ROOM,
        "rooms": {k: [list(p) for p in v] for k, v in ROOMS.items()},
        "obstacle_ids": obstacle_ids,
        "labels_png": "config/walk-labels.png",
    }
    import os
    if os.environ.get("WALK_DEBUG_PNG"):
        bg = Image.open(bg_path).convert("RGB")
        ov = np.asarray(bg).copy()
        lab_rgb = np.zeros_like(ov)
        lab_rgb[labels == WALL] = (255, 0, 0)
        lab_rgb[labels >= 2] = (255, 160, 0)
        m = labels != FREE
        ov[m] = (ov[m] * 0.5 + lab_rgb[m] * 0.5).astype(np.uint8)
        im2 = Image.fromarray(ov)
        dd = ImageDraw.Draw(im2)
        for r in range(rows):
            for c in range(cols):
                if grid[r, c]:
                    x, y = cell_center(r, c)
                    dd.point((x, y), fill=(0, 255, 0))
        for k, v in anchors.items():
            dd.line([tuple(v["xy"]), tuple(v["exit"])], fill=(0, 255, 255), width=2)
        for k, v in points.items():
            dd.ellipse((v[0]-3, v[1]-3, v[0]+3, v[1]+3), outline=(255, 0, 255))
        im2.save(os.environ["WALK_DEBUG_PNG"])
    OUT_JSON.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"grid {cols}x{rows} cell={CELL} pad={PAD} walkable={int(grid.sum())} "
          f"dropped_islands={dropped} exterior_dark_px_on_floor={ext_hits} anchors={len(anchors)} points={len(points)}")
    for k, v in anchors.items():
        print(f"  {k}: xy={v['xy']} exit={v['exit']}")


if __name__ == "__main__":
    main()
