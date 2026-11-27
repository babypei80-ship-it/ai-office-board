#!/usr/bin/env node
/* 用与页面相同的 walkgrid.js（A* + 拉直 + planRoute）枚举所有路线，输出 JSON 给 check_paths.py 逐段采样。
 * 用法：node web/tools/dump_walk_routes.js > /tmp/routes.json
 */
'use strict';
const fs = require('fs');
const path = require('path');

const WEB = path.resolve(__dirname, '..');
const { createWalkGrid, planRoute } = require(path.join(WEB, 'walkgrid.js'));
const gridData = JSON.parse(fs.readFileSync(path.join(WEB, 'config', 'walk-grid.json'), 'utf8'));
const cfg = JSON.parse(fs.readFileSync(path.join(WEB, 'config', 'characters.json'), 'utf8'));
const wg = createWalkGrid(gridData);

// 与 app.js getSitAnchor / getStandPoint / buildPoiNodes 一致
function sitAnchor(key, xy) {
  const pre = gridData.anchors[key];
  if (!pre) throw new Error(`缺少锚点 ${key}`);
  return { xy: [Number(xy[0]), Number(xy[1])], exit: pre.exit, own: pre.own || [] };
}
function standPoint(key, xy) {
  const pre = gridData.points[key];
  return pre ? { x: pre[0], y: pre[1] } : wg.nearestWalkable(xy[0], xy[1]);
}

const places = [];
for (const seat of cfg.seats) {
  places.push({ id: `seat:${seat.id}`, kind: 'seat', occupant: seat.occupant || null, ref: { anchor: sitAnchor(`seat:${seat.id}`, seat.xy) } });
}
for (const spot of cfg.lounge_spots || []) {
  if (spot.kind === 'sit') {
    places.push({ id: `spot:${spot.id}`, kind: 'lounge_sit', ref: { anchor: sitAnchor(`spot:${spot.id}`, spot.xy) } });
  } else {
    places.push({ id: `spot:${spot.id}`, kind: 'lounge_stand', ref: { point: standPoint(`spot:${spot.id}`, spot.xy) } });
  }
}
const nodes = (cfg.path_graph && cfg.path_graph.nodes) || {};
for (const [id, node] of Object.entries(nodes)) {
  const p = gridData.points[id] ? { x: gridData.points[id][0], y: gridData.points[id][1] } : wg.nearestWalkable(node.xy[0], node.xy[1]);
  places.push({ id: `node:${id}`, kind: node.type === 'door' ? 'door_node' : 'aisle_node', ref: { point: p } });
}

const seatsPl = places.filter((p) => p.kind === 'seat');
const destPl = places.filter((p) => p.kind !== 'seat');
const routes = [];
let failed = 0;
function add(a, b) {
  const pts = planRoute(wg, a.ref, b.ref);
  if (!pts) failed += 1;
  routes.push({
    from: a.id,
    to: b.id,
    occupied: Boolean(a.occupant || b.occupant),
    own_start: a.ref.anchor ? a.ref.anchor.own : [],
    own_end: b.ref.anchor ? b.ref.anchor.own : [],
    points: pts,
  });
}
// 每个工位 ↔ 每个目的地（休息区坐位/站位、走道点、门口点），以及目的地之间互走（休息区换位、中途改道）
for (const s of seatsPl) {
  for (const d of destPl) {
    add(s, d);
    add(d, s);
  }
}
for (const a of destPl) {
  for (const b of destPl) {
    if (a !== b) add(a, b);
  }
}
process.stdout.write(JSON.stringify({ routes, failed, places: places.length }));
