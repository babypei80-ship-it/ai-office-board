/* AI 办公室可行走网格：A* 寻路 + line-of-sight 拉直。
 * 浏览器里挂到 window.OfficeWalkGrid；Node 里 module.exports（tools/check_walk_paths.js 自测复用同一份代码）。
 * 网格由 tools/build_walk_grid.py 离线生成（config/walk-grid.json）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.OfficeWalkGrid = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SQRT2 = Math.SQRT2;

  function createWalkGrid(data) {
    if (!data || !Array.isArray(data.grid) || !(data.cell > 0)) {
      throw new Error('walk-grid.json 格式不对');
    }
    const cell = Number(data.cell);
    const rows = data.grid.length;
    const cols = data.grid[0].length;
    const walk = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r += 1) {
      const line = data.grid[r];
      for (let c = 0; c < cols; c += 1) {
        walk[r * cols + c] = line.charCodeAt(c) === 49 ? 1 : 0; // '1'
      }
    }

    function cellOf(x, y) {
      return [Math.floor(x / cell), Math.floor(y / cell)];
    }

    function isCellWalkable(c, r) {
      return c >= 0 && r >= 0 && c < cols && r < rows && walk[r * cols + c] === 1;
    }

    function isWalkableXY(x, y) {
      const [c, r] = cellOf(x, y);
      return isCellWalkable(c, r);
    }

    function cellCenter(c, r) {
      return { x: c * cell + cell / 2, y: r * cell + cell / 2 };
    }

    /** 线段 p→q 逐 1px 采样，所有采样点所在格都可走才算通视。 */
    function lineOfSight(p, q) {
      const dist = Math.hypot(q.x - p.x, q.y - p.y);
      const steps = Math.max(1, Math.ceil(dist));
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        if (!isWalkableXY(p.x + (q.x - p.x) * t, p.y + (q.y - p.y) * t)) return false;
      }
      return true;
    }

    /** 离 (x,y) 最近的可走格心（按欧氏距离，环形扩展搜索）。 */
    function nearestWalkable(x, y, maxRadiusCells) {
      const [c0, r0] = cellOf(x, y);
      if (isCellWalkable(c0, r0)) return cellCenter(c0, r0);
      const maxR = maxRadiusCells || 40;
      let best = null;
      let bestD = Infinity;
      for (let rad = 1; rad <= maxR; rad += 1) {
        for (let dr = -rad; dr <= rad; dr += 1) {
          for (let dc = -rad; dc <= rad; dc += 1) {
            if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
            const c = c0 + dc;
            const r = r0 + dr;
            if (!isCellWalkable(c, r)) continue;
            const cc = cellCenter(c, r);
            const d = Math.hypot(cc.x - x, cc.y - y);
            if (d < bestD) {
              bestD = d;
              best = cc;
            }
          }
        }
        if (best && bestD <= rad * cell) break;
      }
      return best;
    }

    /** 8 邻接 A*，禁止切角；返回格心序列（含起终格）。 */
    function astarCells(sc, sr, gc, gr) {
      if (!isCellWalkable(sc, sr) || !isCellWalkable(gc, gr)) return null;
      const n = cols * rows;
      const g = new Float64Array(n).fill(Infinity);
      const came = new Int32Array(n).fill(-1);
      const closed = new Uint8Array(n);
      const heap = []; // [f, idx]
      const push = (f, idx) => {
        heap.push([f, idx]);
        let i = heap.length - 1;
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (heap[p][0] <= heap[i][0]) break;
          [heap[p], heap[i]] = [heap[i], heap[p]];
          i = p;
        }
      };
      const pop = () => {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length > 0) {
          heap[0] = last;
          let i = 0;
          for (;;) {
            const l = 2 * i + 1;
            const r = l + 1;
            let m = i;
            if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
            if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
            if (m === i) break;
            [heap[m], heap[i]] = [heap[i], heap[m]];
            i = m;
          }
        }
        return top;
      };
      const h = (c, r) => {
        const dx = Math.abs(c - gc);
        const dy = Math.abs(r - gr);
        return (dx + dy) + (SQRT2 - 2) * Math.min(dx, dy);
      };
      const start = sr * cols + sc;
      const goal = gr * cols + gc;
      g[start] = 0;
      push(h(sc, sr), start);
      while (heap.length > 0) {
        const [, cur] = pop();
        if (closed[cur]) continue;
        if (cur === goal) break;
        closed[cur] = 1;
        const cr = Math.floor(cur / cols);
        const cc = cur - cr * cols;
        for (let dr = -1; dr <= 1; dr += 1) {
          for (let dc = -1; dc <= 1; dc += 1) {
            if (!dr && !dc) continue;
            const nc = cc + dc;
            const nr = cr + dr;
            if (!isCellWalkable(nc, nr)) continue;
            if (dr && dc && !(isCellWalkable(cc + dc, cr) && isCellWalkable(cc, cr + dr))) continue;
            const ni = nr * cols + nc;
            if (closed[ni]) continue;
            const ng = g[cur] + (dr && dc ? SQRT2 : 1);
            if (ng < g[ni]) {
              g[ni] = ng;
              came[ni] = cur;
              push(ng + h(nc, nr), ni);
            }
          }
        }
      }
      if (start !== goal && came[goal] < 0) return null;
      const out = [];
      for (let cur = goal; cur >= 0; cur = cur === start ? -1 : came[cur]) {
        const r = Math.floor(cur / cols);
        out.push(cellCenter(cur - r * cols, r));
      }
      out.reverse();
      return out;
    }

    /** 贪心拉直：从锚点出发尽量连到最远的通视点。 */
    function smooth(points) {
      if (points.length <= 2) return points.slice();
      const out = [points[0]];
      let anchor = 0;
      while (anchor < points.length - 1) {
        let next = anchor + 1;
        for (let j = points.length - 1; j > next; j -= 1) {
          if (lineOfSight(points[anchor], points[j])) {
            next = j;
            break;
          }
        }
        out.push(points[next]);
        anchor = next;
      }
      return out;
    }

    /**
     * from/to 为底图像素坐标，二者都应在可走格内（起点不可走时吸附到最近可走格心）。
     * 返回拉直后的折线（首点=起点，末点=终点）；不可达返回 null。
     */
    function findPath(from, to) {
      let start = { x: from.x, y: from.y };
      let goal = { x: to.x, y: to.y };
      const prefix = [];
      if (!isWalkableXY(start.x, start.y)) {
        const s = nearestWalkable(start.x, start.y);
        if (!s) return null;
        prefix.push(start);
        start = s;
      }
      if (!isWalkableXY(goal.x, goal.y)) {
        const s = nearestWalkable(goal.x, goal.y);
        if (!s) return null;
        goal = s;
      }
      const [sc, sr] = cellOf(start.x, start.y);
      const [gc, gr] = cellOf(goal.x, goal.y);
      const cells = astarCells(sc, sr, gc, gr);
      if (!cells) return null;
      // 用精确起终点替换首尾格心；首尾格与相邻格心之间同格/相邻且都可走
      const raw = [start].concat(cells.slice(1, -1), [goal]);
      if (cells.length === 1) {
        return prefix.concat(lineOfSight(start, goal) ? [start, goal] : [start, cells[0], goal]);
      }
      // 起点到第二个格心、倒数第二个格心到终点必须通视，否则保留首尾格心
      if (!lineOfSight(start, raw[1])) raw.splice(1, 0, cells[0]);
      if (!lineOfSight(raw[raw.length - 2], goal)) raw.splice(raw.length - 1, 0, cells[cells.length - 1]);
      return prefix.concat(smooth(raw));
    }

    return {
      cell,
      cols,
      rows,
      data,
      walk,
      isWalkableXY,
      isCellWalkable,
      lineOfSight,
      nearestWalkable,
      findPath,
    };
  }

  function samePt(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y) < 0.5;
  }

  /**
   * 完整路线：起点可以是“坐位锚点”（臀部 xy → 离座出口，只穿自己的椅子）或普通点；
   * 终点同理（走到出口后最后一小段回到臀部 xy）。返回点序列，首点=起步位置。
   * origin/target: { anchor: { xy:[x,y], exit:[x,y] } } 或 { point: { x, y } }
   */
  function planRoute(wg, origin, target) {
    const pts = [];
    let start;
    if (origin.anchor) {
      pts.push({ x: origin.anchor.xy[0], y: origin.anchor.xy[1], stub: true });
      start = { x: origin.anchor.exit[0], y: origin.anchor.exit[1] };
      pts.push(start);
    } else {
      start = { x: origin.point.x, y: origin.point.y };
      pts.push(start);
    }
    const goal = target.anchor
      ? { x: target.anchor.exit[0], y: target.anchor.exit[1] }
      : { x: target.point.x, y: target.point.y };
    if (!samePt(start, goal)) {
      const path = wg.findPath(start, goal);
      if (!path) return null;
      for (const p of path.slice(1)) pts.push({ x: p.x, y: p.y });
    }
    if (target.anchor) {
      pts.push({ x: target.anchor.xy[0], y: target.anchor.xy[1], stub: true });
    }
    return pts;
  }

  return { createWalkGrid, planRoute };
});
