/**
 * 可通行路面铺设计划（纯数据，不依赖 Three）。
 *
 * 数据口径：
 *   - 可通行 = graph.edges 中 blocked !== true（router 建邻接表时排除 blocked）。
 *   - roads.json 的 visualOnly / arterial 永不进入铺设集。
 *   - GraphEdge 没有 roadId；这里按 build_campuses.py 的建图规则做确定性还原：
 *     节点投影到道路折线 → 按弧长切子段 → 用无向端点对 + 弧长误差匹配。
 *   - 匹配不到且不在既有 service 沥青里的边，用运行时 line ?? 两端直线做缺口补丁。
 *
 * 输出的 recolorRoadIds 交给 createRoadMeshes 原地换沥青材质；patches 交给
 * createPavingPatchMeshes 补几何。两者都不改 graph / roads / 路线 / 时刻表。
 */
import type { Building3d, CampusGraph, CampusKey, GraphEdge, RoadSeg, Venue3d } from './types';
import { hasRoadCurb, roadStyle, roadWidth } from './roads';

export const PAVING_CAMPUS_KEYS: CampusKey[] = ['north', 'south', 'east'];

/** 建图切边时认为节点落在道路上的最大垂距（m） */
const MATCH_END_TOL = 0.12;
/** 子段弧长与 edge.length 的最大误差（m） */
const MATCH_LEN_TOL = 0.6;
/** 有 line 的边，line 各点到源路折线的最大垂距（m） */
const MATCH_LINE_TOL = 0.25;
/** 无匹配边：≥90% 采样落在同 class/name 路幅内才认为是这条路的覆盖 */
const FALLBACK_FRAC = 0.9;
const FALLBACK_MARGIN = 0.05;
/** 判断“已经在沥青里”时从路幅边缘内缩的距离（m） */
const COVER_MARGIN = 0.02;
/** 小于这个长度的边不产生面（图里 7 条 0~0.2 m 接驳） */
const DEGENERATE_LEN = 0.25;
/** 缺口补丁的最小长度与端部搭接（m） */
const PATCH_MIN_RUN = 0.3;
const PATCH_SEAM = 0.15;

export type PavingPoint = [number, number];
type Point = PavingPoint;

export type PavingKind = 'service' | 'recolor' | 'gap' | 'degenerate';

export interface PavingEdgeStatus {
  campus: CampusKey;
  from: string;
  to: string;
  kind: PavingKind;
  roadId: string | null;
  /** 无精确匹配时，覆盖率兜底认定的源路（审计用）。 */
  fallbackRoadId: string | null;
  /** 视觉铺装目标折线：匹配到源路时为源路完整子折线，否则为运行时折线。 */
  targetLine: Point[];
  /** 运行时实际走的折线（line ?? 两端直线），用于弦线偏差与截图定位。 */
  runtimeLine: Point[];
  /** 无 line 的匹配边：运行时弦线离开源路幅的最大距离（m），0 表示没出去。 */
  chordExcursionM: number;
}

export interface PavingPatch {
  campus: CampusKey;
  /** 产生该补丁的图边（campus|from|to）；同一缺口被建筑角切成多段时会出现多条。 */
  edgeKey: string;
  cls: string;
  width: number;
  y: number;
  line: Point[];
  curb: boolean;
  roadId: string | null;
}

export interface PavingStats {
  unblockedEdges: Record<CampusKey, number>;
  blockedEdges: Record<CampusKey, number>;
  exactMatches: number;
  unmatchedUnblocked: number;
  unmatchedServiceCovered: number;
  unmatchedRoadCovered: number;
  existingServiceEdges: number;
  /** 目标折线不完全落在既有 service 沥青内的非退化边数（当前 375）。 */
  notServiceCoveredEdges: number;
  notServiceCoveredMeters: number;
  recolorEdges: number;
  gapEdges: number;
  degenerateEdges: number;
  patches: number;
  patchRunM: number;
  patchAreaM2: number;
  recolorRoads: number;
  recolorRoadMeters: number;
  mixedRoads: number;
  blockedOnlyRoads: number;
  visualOnlyRoads: number;
  arterialRoads: number;
  noEdgeRoads: number;
  chordExcursions: number;
  maxChordExcursionM: number;
  unclassified: number;
}

export interface PavingPlan {
  /** 需要原地换沥青材质的非 service 道路 id。 */
  recolorRoadIds: Set<string>;
  /** 含 service 在内的全部可通行道路 id（审计用）。 */
  passableRoadIds: Set<string>;
  /** 至少有一条 blocked 边的道路 id（审计用）。 */
  blockedRoadIds: Set<string>;
  patches: PavingPatch[];
  edges: Map<string, PavingEdgeStatus>;
  stats: PavingStats;
}

export interface PavingContext {
  buildings?: Building3d[];
  /** 只保护 sport / water；wood / parking 允许路穿过。 */
  venues?: Venue3d[];
}

interface RoadEntry {
  id: string;
  cls: string;
  width: number;
  line: Point[];
  length: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface Match {
  roadId: string;
  sub: Point[];
  dev: number;
}

interface SamplePoint {
  p: Point;
  s: number;
}

interface Ring {
  id: string;
  ring: Point[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

const statusKey = (campus: CampusKey, from: string, to: string): string => `${campus}|${from}|${to}`;
const undirectedKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

function polylineLength(line: Point[]): number {
  let sum = 0;
  for (let i = 1; i < line.length; i++) {
    sum += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
  }
  return sum;
}

/** 点在线段上的最近投影：垂距 + 沿线弧长。 */
function projectPoint(px: number, pz: number, line: Point[]): { d: number; s: number } {
  let bestD = Infinity;
  let bestS = 0;
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, az] = line[i];
    const [bx, bz] = line[i + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    const len = Math.sqrt(len2);
    if (len < 1e-9) continue;
    let t = ((px - ax) * dx + (pz - az) * dz) / len2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
    if (d < bestD) {
      bestD = d;
      bestS = acc + t * len;
    }
    acc += len;
  }
  return { d: bestD, s: bestS };
}

function distanceToLine(px: number, pz: number, line: Point[]): number {
  return projectPoint(px, pz, line).d;
}

/** 取折线 [fromS, toS] 的子折线；方向按参数顺序。 */
function subLine(line: Point[], fromS: number, toS: number): Point[] {
  const total = polylineLength(line);
  const a = Math.max(0, Math.min(total, fromS));
  const b = Math.max(0, Math.min(total, toS));
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const out: Point[] = [];
  let acc = 0;
  let started = false;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, az] = line[i];
    const [bx, bz] = line[i + 1];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 1e-9) continue;
    if (!started && acc + len >= lo) {
      const t = (lo - acc) / len;
      out.push([ax + t * (bx - ax), az + t * (bz - az)]);
      started = true;
    }
    if (started && acc + len >= hi) {
      const t = (hi - acc) / len;
      const p: Point = [ax + t * (bx - ax), az + t * (bz - az)];
      const last = out[out.length - 1];
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-9) out.push(p);
      break;
    }
    if (started) out.push([bx, bz]);
    acc += len;
  }
  if (out.length < 2) {
    const last = line[line.length - 1];
    if (!out.length) out.push(last);
    if (out.length < 2) out.push(last);
  }
  if (a > b) out.reverse();
  return out;
}

/** 按弧长采样，含首尾点。 */
function sampleLine(line: Point[], step: number): SamplePoint[] {
  const out: SamplePoint[] = [];
  let acc = 0;
  let carry = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, az] = line[i];
    const [bx, bz] = line[i + 1];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 1e-9) continue;
    for (let s = carry; s < len; s += step) {
      const t = s / len;
      out.push({ p: [ax + t * (bx - ax), az + t * (bz - az)], s: acc + s });
    }
    carry = (carry + len) % step;
    acc += len;
    out.push({ p: [bx, bz], s: acc });
  }
  if (!out.length && line.length) out.push({ p: line[0], s: 0 });
  return out;
}

function bboxOfLine(line: Point[]): { minX: number; maxX: number; minZ: number; maxZ: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of line) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ };
}

function bboxOverlap(
  a: { minX: number; maxX: number; minZ: number; maxZ: number },
  b: { minX: number; maxX: number; minZ: number; maxZ: number },
  pad: number,
): boolean {
  return (
    a.minX <= b.maxX + pad &&
    a.maxX >= b.minX - pad &&
    a.minZ <= b.maxZ + pad &&
    a.maxZ >= b.minZ - pad
  );
}

function pointInRing(px: number, pz: number, ring: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function makeRing(id: string, ring: Point[]): Ring | null {
  if (ring.length < 3) return null;
  const b = bboxOfLine(ring);
  return { id, ring, ...b };
}

function ringsNear(rings: Ring[], line: Point[], pad = 2): Ring[] {
  const b = bboxOfLine(line);
  return rings.filter((r) => bboxOverlap(b, r, pad));
}

function coveredAt(px: number, pz: number, entries: RoadEntry[], margin: number): boolean {
  for (const e of entries) {
    const half = Math.min(e.width, 14) / 2;
    if (half <= 0) continue;
    // 条带在道路端点处是垂直截断，没有圆头；因此只接受 t∈[0,1] 的线段投影。
    // 旧写法用整条折线的最近距离，会把“端点外 1 m”误判为已覆盖。
    for (let i = 0; i < e.line.length - 1; i++) {
      const [ax, az] = e.line[i];
      const [bx, bz] = e.line[i + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-12) continue;
      const t = ((px - ax) * dx + (pz - az) * dz) / len2;
      if (t < -1e-9 || t > 1 + 1e-9) continue;
      const d = Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
      if (d <= half - margin) return true;
    }
  }
  return false;
}

function fullyCovered(line: Point[], entries: RoadEntry[], margin = COVER_MARGIN): boolean {
  if (!entries.length) return false;
  const samples = sampleLine(line, 0.5);
  if (!samples.length) return false;
  for (const q of samples) if (!coveredAt(q.p[0], q.p[1], entries, margin)) return false;
  return true;
}

/** 折线中未被任何给定路幅覆盖的连续区间。 */
function uncoveredRuns(line: Point[], entries: RoadEntry[], step = 0.25): Point[] {
  const total = polylineLength(line);
  if (total < 1e-6) return [];
  const samples = sampleLine(line, step);
  const runs: Point[] = [];
  let start: number | null = null;
  let lastS = 0;
  for (const q of samples) {
    const covered = coveredAt(q.p[0], q.p[1], entries, COVER_MARGIN);
    if (!covered && start === null) start = q.s;
    if (covered && start !== null) {
      runs.push([start, lastS]);
      start = null;
    }
    lastS = q.s;
  }
  if (start !== null) runs.push([start, total]);
  return runs;
}

function simplifyLine(line: Point[]): Point[] {
  if (line.length <= 2) return line;
  const out: Point[] = [line[0]];
  for (let i = 1; i < line.length - 1; i++) {
    const a = out[out.length - 1];
    const b = line[i];
    const c = line[i + 1];
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]);
    if (Math.abs(cross) > 1e-7 || dot < 0) out.push(b);
  }
  out.push(line[line.length - 1]);
  return out;
}

/** 把折线按“不在任何保护环内”切成若干段；采样 0.1 m，足够处理建筑角。 */
function clipOutsideRings(line: Point[], rings: Ring[]): Point[][] {
  if (!rings.length) return [line];
  const total = polylineLength(line);
  if (total < 1e-6) return [];
  const samples = sampleLine(line, 0.1);
  const runs: Point[] = [];
  let start: number | null = null;
  let lastS = 0;
  for (const q of samples) {
    const inside = rings.some((r) => pointInRing(q.p[0], q.p[1], r.ring));
    if (!inside && start === null) start = q.s;
    if (inside && start !== null) {
      runs.push([start, lastS]);
      start = null;
    }
    lastS = q.s;
  }
  if (start !== null) runs.push([start, total]);
  const out: Point[][] = [];
  for (const [a, b] of runs) {
    if (b - a < PATCH_MIN_RUN) continue;
    const piece = simplifyLine(subLine(line, a, b));
    if (piece.length >= 2 && polylineLength(piece) >= PATCH_MIN_RUN) out.push(piece);
  }
  return out;
}

function lineFitsRoad(line: Point[], road: Point[]): boolean {
  for (const [x, z] of line) if (distanceToLine(x, z, road) > MATCH_LINE_TOL) return false;
  return true;
}

function findEdge(graph: CampusGraph, from: string, to: string): GraphEdge | undefined {
  return graph.edges.find((e) => e.from === from && e.to === to);
}

/** 生成三校区的铺设计划；同一份数据得到确定性结果。 */
export function collectPavingPlan(
  roads: RoadSeg[],
  graphs: Record<CampusKey, CampusGraph>,
  context: PavingContext = {},
): PavingPlan {
  const roadById = new Map(roads.map((r) => [r.id, r]));
  const entryById = new Map<string, RoadEntry>();
  const entriesByCampus = new Map<CampusKey, RoadEntry[]>();
  for (const c of PAVING_CAMPUS_KEYS) entriesByCampus.set(c, []);
  for (const r of roads) {
    if (r.line.length < 2) continue;
    const entries = entriesByCampus.get(r.campus);
    if (!entries) continue;
    const b = bboxOfLine(r.line);
    const entry: RoadEntry = {
      id: r.id,
      cls: r.class,
      width: roadWidth(r),
      line: r.line,
      length: polylineLength(r.line),
      ...b,
    };
    entryById.set(r.id, entry);
    entries.push(entry);
  }

  const buildings = (context.buildings ?? [])
    .map((b) => makeRing(b.id, b.footprint))
    .filter((r): r is Ring => r !== null);
  const protectedVenues = (context.venues ?? [])
    .filter((v) => v.type === 'sport' || v.type === 'water')
    .map((v) => makeRing(v.id, v.footprint))
    .filter((r): r is Ring => r !== null);
  const protectedRings = [...buildings, ...protectedVenues];

  const passRoads = new Set<string>();
  const blockRoads = new Set<string>();
  const matchByEdge = new Map<string, Match>();
  const fallbackByEdge = new Map<string, string>();

  const campusData = new Map<
    CampusKey,
    { graph: CampusGraph; nodes: Map<string, { x: number; z: number }>; entries: RoadEntry[] }
  >();

  // A) 精确还原 + 覆盖率兜底；只负责建立 edge → road 关系。
  for (const campus of PAVING_CAMPUS_KEYS) {
    const graph = graphs[campus];
    const nodes = new Map(graph.nodes.map((n) => [n.id, { x: n.x, z: n.z }]));
    const entries = entriesByCampus.get(campus) ?? [];
    const campusDataItem = { graph, nodes, entries };
    campusData.set(campus, campusDataItem);
    const campusRoads = roads.filter((r) => r.campus === campus && !r.visualOnly && !r.arterial);
    const edgeByPair = new Map<string, GraphEdge[]>();
    for (const e of graph.edges) {
      const k = undirectedKey(e.from, e.to);
      const arr = edgeByPair.get(k);
      if (arr) arr.push(e);
      else edgeByPair.set(k, [e]);
    }

    for (const road of campusRoads) {
      if (road.line.length < 2) continue;
      const on: Array<{ s: number; id: string; d: number }> = [];
      for (const n of graph.nodes) {
        const p = projectPoint(n.x, n.z, road.line);
        if (p.d <= MATCH_END_TOL) on.push({ s: p.s, id: n.id, d: p.d });
      }
      on.sort((a, b) => a.s - b.s || a.d - b.d);
      const uniq: typeof on = [];
      for (const q of on) {
        const prev = uniq[uniq.length - 1];
        if (prev && Math.abs(q.s - prev.s) < 0.06) {
          if (q.d < prev.d) uniq[uniq.length - 1] = q;
        } else {
          uniq.push(q);
        }
      }
      for (let i = 0; i < uniq.length - 1; i++) {
        const a = uniq[i];
        const b = uniq[i + 1];
        if (a.id === b.id) continue;
        const candidates = edgeByPair.get(undirectedKey(a.id, b.id));
        if (!candidates) continue;
        const asc = subLine(road.line, a.s, b.s);
        const len = polylineLength(asc);
        for (const e of candidates) {
          // a.s < b.s，asc 方向是 a→b；把视觉折线摆成 edge.from→edge.to。
          const sub = a.id === e.from ? asc : [...asc].reverse();
          const dev = Math.abs(e.length - len);
          if (dev > MATCH_LEN_TOL) continue;
          if (e.line && !lineFitsRoad(e.line, road.line)) continue;
          const score =
            dev +
            (e.road && e.road !== road.class ? 100 : 0) +
            (e.name && road.name !== e.name ? 50 : 0);
          const key = statusKey(campus, e.from, e.to);
          const old = matchByEdge.get(key);
          if (!old || score < old.dev + 1e-9) {
            matchByEdge.set(key, { roadId: road.id, sub, dev });
          }
        }
      }
    }

    for (const e of graph.edges) {
      if (e.length < DEGENERATE_LEN) continue;
      const key = statusKey(campus, e.from, e.to);
      if (matchByEdge.has(key)) continue;
      const a = nodes.get(e.from);
      const b = nodes.get(e.to);
      if (!a || !b) continue;
      const runtime: Point[] = e.line && e.line.length >= 2 ? e.line : [[a.x, a.z], [b.x, b.z]];
      const near = entries.filter((entry) => bboxOverlap(bboxOfLine(runtime), entry, 4));
      let best: { id: string; frac: number } | null = null;
      for (const entry of near) {
        const road = roadById.get(entry.id);
        if (!road || road.visualOnly || road.arterial) continue;
        if (e.road && entry.cls !== e.road) continue;
        if (e.name && road.name !== e.name) continue;
        let hit = 0;
        const samples = sampleLine(runtime, 0.5);
        for (const q of samples) {
          if (coveredAt(q.p[0], q.p[1], [entry], -FALLBACK_MARGIN)) hit++;
        }
        const frac = samples.length ? hit / samples.length : 0;
        if (!best || frac > best.frac) best = { id: entry.id, frac };
      }
      if (best && best.frac >= FALLBACK_FRAC) fallbackByEdge.set(key, best.id);
    }

    for (const e of graph.edges) {
      if (e.length < DEGENERATE_LEN) continue;
      const key = statusKey(campus, e.from, e.to);
      const roadId = matchByEdge.get(key)?.roadId ?? fallbackByEdge.get(key);
      if (!roadId) continue;
      if (e.blocked) blockRoads.add(roadId);
      else passRoads.add(roadId);
    }
  }

  // B) 道路集合：只有未封且无封路边的路才可铺；service 已铺，非 service 才改材质。
  const passable = [...passRoads].filter((id) => !blockRoads.has(id));
  const recolorRoadIds = new Set<string>();
  for (const id of passable) {
    if (entryById.get(id)?.cls !== 'service') recolorRoadIds.add(id);
  }
  const asphaltIds = new Set<string>();
  for (const entry of entryById.values()) {
    if (entry.cls === 'service' || recolorRoadIds.has(entry.id)) asphaltIds.add(entry.id);
  }

  // C) 逐边分类。
  const edges = new Map<string, PavingEdgeStatus>();
  const gapStatuses: PavingEdgeStatus[] = [];
  const stats: PavingStats = {
    unblockedEdges: { north: 0, south: 0, east: 0 },
    blockedEdges: { north: 0, south: 0, east: 0 },
    exactMatches: 0,
    unmatchedUnblocked: 0,
    unmatchedServiceCovered: 0,
    unmatchedRoadCovered: 0,
    existingServiceEdges: 0,
    notServiceCoveredEdges: 0,
    notServiceCoveredMeters: 0,
    recolorEdges: 0,
    gapEdges: 0,
    degenerateEdges: 0,
    patches: 0,
    patchRunM: 0,
    patchAreaM2: 0,
    recolorRoads: 0,
    recolorRoadMeters: 0,
    mixedRoads: 0,
    blockedOnlyRoads: 0,
    visualOnlyRoads: roads.filter((r) => r.visualOnly).length,
    arterialRoads: roads.filter((r) => r.arterial).length,
    noEdgeRoads: 0,
    chordExcursions: 0,
    maxChordExcursionM: 0,
    unclassified: 0,
  };

  for (const campus of PAVING_CAMPUS_KEYS) {
    const data = campusData.get(campus);
    if (!data) continue;
    const { graph, nodes, entries } = data;
    for (const e of graph.edges) {
      if (e.blocked) {
        stats.blockedEdges[campus]++;
        continue;
      }
      stats.unblockedEdges[campus]++;
      const a = nodes.get(e.from);
      const bNode = nodes.get(e.to);
      if (!a || !bNode) {
        stats.unclassified++;
        continue;
      }
      const key = statusKey(campus, e.from, e.to);
      const runtime: Point[] = e.line && e.line.length >= 2 ? e.line : [[a.x, a.z], [bNode.x, bNode.z]];
      if (polylineLength(runtime) < DEGENERATE_LEN) {
        edges.set(key, {
          campus,
          from: e.from,
          to: e.to,
          kind: 'degenerate',
          roadId: null,
          fallbackRoadId: null,
          targetLine: runtime,
          runtimeLine: runtime,
          chordExcursionM: 0,
        });
        stats.degenerateEdges++;
        continue;
      }

      const match = matchByEdge.get(key);
      const near = entries.filter((entry) => bboxOverlap(bboxOfLine(runtime), entry, 6));
      const nearAsphalt = near.filter((entry) => asphaltIds.has(entry.id));
      let kind: PavingKind;
      let roadId: string | null = null;
      let target = runtime;
      const serviceNear = near.filter((entry) => entry.cls === 'service');
      if (match) {
        stats.exactMatches++;
        roadId = match.roadId;
        target = match.sub;
        const road = entryById.get(match.roadId);
        if (!road) {
          stats.unclassified++;
          continue;
        }
        if (road.cls === 'service') kind = 'service';
        else if (recolorRoadIds.has(road.id)) kind = 'recolor';
        else kind = 'gap';
      } else {
        stats.unmatchedUnblocked++;
        if (fullyCovered(runtime, serviceNear)) {
          kind = 'service';
          stats.unmatchedServiceCovered++;
        } else if (fullyCovered(runtime, nearAsphalt)) {
          kind = 'recolor';
          stats.unmatchedRoadCovered++;
        } else {
          kind = 'gap';
        }
      }

      if (!fullyCovered(target, serviceNear)) {
        stats.notServiceCoveredEdges++;
        stats.notServiceCoveredMeters += polylineLength(target);
      }

      let chordExcursionM = 0;
      if (match && !e.line) {
        const road = entryById.get(match.roadId);
        if (road) {
          let maxD = 0;
          for (const q of sampleLine(runtime, 0.5)) {
            maxD = Math.max(maxD, distanceToLine(q.p[0], q.p[1], road.line));
          }
          chordExcursionM = Math.max(0, maxD - road.width / 2);
          if (chordExcursionM > 0.01) {
            stats.chordExcursions++;
            stats.maxChordExcursionM = Math.max(stats.maxChordExcursionM, chordExcursionM);
          }
        }
      }

      const status: PavingEdgeStatus = {
        campus,
        from: e.from,
        to: e.to,
        kind,
        roadId,
        fallbackRoadId: match ? null : (fallbackByEdge.get(key) ?? null),
        targetLine: target,
        runtimeLine: runtime,
        chordExcursionM,
      };
      edges.set(key, status);
      if (kind === 'service') stats.existingServiceEdges++;
      else if (kind === 'recolor') stats.recolorEdges++;
      else {
        stats.gapEdges++;
        gapStatuses.push(status);
      }
    }
  }

  // D) 缺口补丁：只补 kind=gap 的边，且只补所有沥青路幅之外的部分。
  const patches: PavingPatch[] = [];
  for (const status of gapStatuses) {
    const target = status.targetLine;
    const campusEntries = entriesByCampus.get(status.campus) ?? [];
    const nearAsphalt = campusEntries.filter(
      (entry) => asphaltIds.has(entry.id) && bboxOverlap(bboxOfLine(target), entry, 6),
    );
    const runs = uncoveredRuns(target, nearAsphalt);
    const edge = findEdge(campusData.get(status.campus)?.graph ?? graphs[status.campus], status.from, status.to);
    const road = status.roadId ? entryById.get(status.roadId) : undefined;
    const cls = road?.cls ?? edge?.road ?? 'pedestrian';
    const width = road?.width ?? roadStyle(cls).width;
    const y = roadStyle(cls).y;
    const curb = hasRoadCurb(cls);
    const rings = ringsNear(protectedRings, target);
    const key = statusKey(status.campus, status.from, status.to);
    for (const [a, b] of runs) {
      if (b - a < PATCH_MIN_RUN) continue;
      const raw = subLine(target, Math.max(0, a - PATCH_SEAM), b + PATCH_SEAM);
      for (const piece of clipOutsideRings(raw, rings)) {
        if (piece.length < 2) continue;
        const run = polylineLength(piece);
        if (run < PATCH_MIN_RUN) continue;
        stats.patches++;
        stats.patchRunM += run;
        stats.patchAreaM2 += run * width;
        patches.push({
          campus: status.campus,
          edgeKey: key,
          cls,
          width,
          y,
          line: piece,
          curb,
          roadId: status.roadId,
        });
      }
    }
  }

  // E) 道路统计（与边集分开，便于审计“封路/无图边不铺”）。
  for (const entry of entryById.values()) {
    const road = roadById.get(entry.id);
    if (!road || road.visualOnly || road.arterial) continue;
    const hasUnblocked = passRoads.has(entry.id);
    const hasBlocked = blockRoads.has(entry.id);
    if (hasUnblocked && hasBlocked) {
      stats.mixedRoads++;
    } else if (hasUnblocked) {
      if (entry.cls !== 'service') stats.recolorRoadMeters += road.length;
    } else if (hasBlocked) {
      stats.blockedOnlyRoads++;
    } else {
      stats.noEdgeRoads++;
    }
  }
  stats.recolorRoads = recolorRoadIds.size;

  return {
    recolorRoadIds,
    passableRoadIds: new Set(passable),
    blockedRoadIds: new Set(blockRoads),
    patches,
    edges,
    stats,
  };
}
