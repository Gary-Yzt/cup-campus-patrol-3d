/**
 * 动态障碍（阶段九·段2）：纯函数 + 类型，不碰 DOM / THREE
 *
 * 动态障碍只是运行时的「临时封边覆盖层」：
 *   - 原始 CampusGraph 与 25 段永久封路档案一律不改；
 *   - 这里只负责把「圆心 + 半径」换算成受影响的无向边键集合，
 *     供调度内核拼 routingGraph 浅拷贝视图与判断是否重排某只犬。
 *
 * 受影响边查询走 AVL 坐标索引（lib/patrol/node-index.ts）：
 *   1. 先用 nodesWithin(index, cx, cz, r + maxEdgeLen) 取候选节点；
 *   2. 再只看「至少一个端点在候选集里」的边，按真实几何算点到折线最短距离。
 *
 * 候选完备性（为什么用 r + maxEdgeLen 不会漏边）：
 *   设某条非 blocked 边的几何（line 折线或两端直线段）与圆相交于一点 P，
 *   则 dist(P, 圆心) ≤ r。取该边离 P 较近的那个端点 E：P 到 E 的几何路径长度
 *   不超过该边几何总长；而边数据约定 length 即弧长（直线边即端点距离），
 *   所以 dist(E, 圆心) ≤ dist(E, P) + dist(P, 圆心) ≤ edge.length + r ≤
 *   maxEdgeLen + r。因此 E 必落入 nodesWithin(index, cx, cz, r + maxEdgeLen)，
 *   该边必被候选端点的关联边收集覆盖 —— 两端点都在圆外、但折线穿过圆的边
 *   也不会漏（它不是「只过滤端点」）。
 */

import type { CampusGraph, CampusKey, GraphEdge } from './types';
import { nodesWithin, type NodeIndex } from './node-index';

export type ObstacleKind = 'construction' | 'crowd';

export const OBSTACLE_KIND_LABEL: Record<ObstacleKind, string> = {
  construction: '临时施工',
  crowd: '人员聚集',
};

export interface DynamicObstacle {
  id: string;
  seq: number;
  campus: CampusKey;
  kind: ObstacleKind;
  kindLabel: string;
  x: number;
  z: number;
  radiusM: number;
  startS: number;
  endS: number;
  blockedEdgeKeys: string[];
  blockedEdges: number;
}

/** 放进 OpsSnapshot 的纯 JSON 可序列化形状（每次快照拷贝） */
export interface ObstacleView {
  id: string;
  campus: CampusKey;
  kind: ObstacleKind;
  kindLabel: string;
  x: number;
  z: number;
  radiusM: number;
  startS: number;
  endS: number;
  blockedEdges: number;
  blockedEdgeKeys: string[];
}

/** 手动注入规格（radiusM / durationS 缺省取内核当前参数） */
export interface ObstacleSpec {
  campus: CampusKey;
  x: number;
  z: number;
  radiusM?: number;
  durationS?: number;
  kind?: ObstacleKind;
}

/** 动态障碍 → 快照视图（深拷贝可变数组，外部改动不污染内核） */
export function toObstacleView(o: DynamicObstacle): ObstacleView {
  return {
    id: o.id,
    campus: o.campus,
    kind: o.kind,
    kindLabel: o.kindLabel,
    x: o.x,
    z: o.z,
    radiusM: o.radiusM,
    startS: o.startS,
    endS: o.endS,
    blockedEdges: o.blockedEdges,
    blockedEdgeKeys: o.blockedEdgeKeys.slice(),
  };
}

/**
 * 无向边键：字典序小的节点 id 在前，形如 `a|b`。
 * 不同校区的节点 id 可能重名（南/东都有 D001），所以内核里按校区分别维护
 * 临时封边集合（或拼接 campus 前缀），不能拿裸键做跨校区并集。
 */
export function edgeKey(from: string, to: string): string {
  return from <= to ? `${from}|${to}` : `${to}|${from}`;
}

/** 点到线段的最短距离（退化线段：两点重合时退化为点到点距离） */
function pointSegmentDistance(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 <= 1e-18) return Math.hypot(px - ax, pz - az);
  let t = ((px - ax) * dx + (pz - az) * dz) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + dx * t;
  const qz = az + dz * t;
  return Math.hypot(px - qx, pz - qz);
}

/** 圆心到一条边几何（line 折线，否则两端点直线）的最短距离 */
function distanceToEdge(index: NodeIndex, e: GraphEdge, cx: number, cz: number): number {
  if (e.line && e.line.length >= 2) {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 1; i < e.line.length; i++) {
      const a = e.line[i - 1];
      const b = e.line[i];
      const d = pointSegmentDistance(cx, cz, a[0], a[1], b[0], b[1]);
      if (d < best) best = d;
    }
    return best;
  }
  const a = index.byId.get(e.from);
  const b = index.byId.get(e.to);
  if (!a || !b) return Number.POSITIVE_INFINITY;
  return pointSegmentDistance(cx, cz, a.x, a.z, b.x, b.z);
}

/** maxEdgeLen 按图对象缓存（原始 graph 不可变，动态障碍只叠加在拷贝视图上） */
const maxEdgeLenCache = new WeakMap<CampusGraph, number>();

function maxEdgeLen(graph: CampusGraph): number {
  const cached = maxEdgeLenCache.get(graph);
  if (cached !== undefined) return cached;
  let mx = 0;
  for (const e of graph.edges) {
    if (e.length > mx) mx = e.length;
  }
  maxEdgeLenCache.set(graph, mx);
  return mx;
}

/**
 * 圆 (cx, cz, r) 影响的边键（排序、去重）。
 *
 * 候选节点 = AVL 圈查 nodesWithin(index, cx, cz, r + maxEdgeLen)；
 * 候选集 → 收集 graph.edges 中 from/to 落在候选集里的非 blocked 边；
 * 精确几何判定：圆心到该边几何的最短距离 ≤ r + 1e-9。
 * 永久封路（e.blocked === true）本来就不可走，不算动态受影响。
 */
export function affectedEdges(
  graph: CampusGraph,
  index: NodeIndex,
  cx: number,
  cz: number,
  r: number,
): string[] {
  if (!Number.isFinite(cx) || !Number.isFinite(cz) || !(r >= 0)) return [];
  const reach = r + maxEdgeLen(graph);
  const candidates = nodesWithin(index, cx, cz, reach);
  if (candidates.length === 0) return [];

  const candidateIds = new Set<string>();
  for (const n of candidates) candidateIds.add(n.id);

  const keys = new Set<string>();
  const limit = r + 1e-9;
  for (const e of graph.edges) {
    if (e.blocked) continue;
    if (!candidateIds.has(e.from) && !candidateIds.has(e.to)) continue;
    if (distanceToEdge(index, e, cx, cz) <= limit) keys.add(edgeKey(e.from, e.to));
  }
  return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
