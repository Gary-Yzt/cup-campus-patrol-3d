/**
 * 综合代价 A* 全局路线规划（阶段十·功能一）
 *
 * 纯函数/纯数据模块：不碰 DOM / THREE，不改原始 CampusGraph（只读 graph.nodes / graph.edges，
 * 不改 blocked、不改 length、不写任何字段）。默认生产寻路仍是 router.ts 的最短路 Dijkstra；
 * 本模块只在控制台按需开启（或离线算例显式传 pathFinder）。
 *
 * 代价口径（单位：等效米；步行道上走 1 m 记 1）：
 *   综合代价 = Σ 边 length × roadFactor × nameFactor + Σ 路口 turnPenalty + Σ 风险边 riskPenalty
 *
 * 状态空间：
 *   转弯代价取决于「从哪条边进来」，所以搜索状态不是节点而是（节点, 入边）。
 *   起点是虚拟起始状态（无入边，首条边不计转弯）；状态 (u, eIn) 经边 eOut=u→w
 *   转到 (w, eOut)，转移代价 = eOut 的边代价 + turnPenalty(u, eIn, eOut)。
 *   任一「节点 = 终点」的状态出堆即结束。实现上每条有向边就是一个状态，起点另用哨兵状态。
 *
 * 启发函数（可采纳且一致）：
 *   h(n) = heuristicWeight × minPerMeter × min{ euclid(m, 终点) : m ∈ n 的零长簇 }
 *   minPerMeter = 全部可走且 length > 0 的边里 min(length × roadFactor × nameFactor ÷ 端点欧氏距离)。
 *   真实数据把 length 取整到 0.1 m，短边取整后可比端点直线距离短（北 N115–N113 0.1 m / 0.141 m、
 *   东 B006–N157 0.1 m / 0.150 m），所以 minPerMeter 不能直接取 1（北 ≈0.7071、东 ≈0.8315、南 ≈0.9804）。
 *   零长簇 = 由 length 为 0 的边连通的节点集合（传递闭包）；普通节点簇就是自己。
 *
 * 确定性：堆排序键 (f, −g, 入队序号) 全序；同输入（风险表键插入顺序不同也一样）输出完全相同；
 * 本文件不使用随机数与系统时钟。
 */

import type { CampusGraph, CampusKey, GraphEdge } from './types';
import { edgeKey } from './obstacles';

/** 寻路适配器：routes.ts 的 SolveInput.pathFinder 用（返回节点序列与几何里程 m） */
export type PathFinder = (
  graph: CampusGraph,
  from: string,
  to: string,
) => { nodes: string[]; length: number } | null;

/** 综合代价权重（纯 JSON 对象；字段与默认值见 ASTAR_DEFAULT_WEIGHTS） */
export interface CostWeights {
  /** 道路等级系数：边长的乘子（步行道 1 m 记 1 等效米） */
  roadFactor: {
    pedestrian: number;
    service: number;
    path: number;
    other: number;
  };
  /** 道路名称系数：台阶等特殊路况的乘子 */
  nameFactor: {
    steps: number;
    other: number;
  };
  /** 路口转弯代价（等效米），按行进方向改变角 θ（度）分档 */
  turnPenalty: {
    /** θ ≤ 该角度（度）视为直行，记 0 */
    straightMaxDeg: number;
    /** 30 < θ ≤ sharpMaxDeg：右转 */
    right: number;
    /** 30 < θ ≤ sharpMaxDeg：左转 */
    left: number;
    /** 普通转弯与急转的分界角（度） */
    sharpMaxDeg: number;
    /** sharpMaxDeg < θ < uTurnMinDeg：急右转 */
    sharpRight: number;
    /** sharpMaxDeg < θ < uTurnMinDeg：急左转 */
    sharpLeft: number;
    /** θ ≥ 该角度（度）视为原地掉头（沿原边折返） */
    uTurnMinDeg: number;
    /** 原地掉头代价 */
    uTurn: number;
  };
}

/**
 * 默认权重（数值不许改）：
 *   roadFactor：步行道 1.00；机动车道 1.50（有车辆通行）；狭窄小径 1.25；其它/缺失 1.25。
 *   nameFactor：steps（台阶）2.0；其它 1.0。
 *   turnPenalty：θ ≤ 30° 直行 0；30° < θ ≤ 120° 右转 6 / 左转 9；
 *                θ > 120° 且非掉头 右转 12 / 左转 15；原地掉头（θ ≥ 179.999°）30。
 *   左右判定与 team.ts 一致：cross = in.x * out.z − in.z * out.x，cross < 0 左转、否则右转。
 */
export const ASTAR_DEFAULT_WEIGHTS: CostWeights = {
  roadFactor: {
    pedestrian: 1.0,
    service: 1.5,
    path: 1.25,
    other: 1.25,
  },
  nameFactor: {
    steps: 2.0,
    other: 1.0,
  },
  turnPenalty: {
    straightMaxDeg: 30,
    right: 6,
    left: 9,
    sharpMaxDeg: 120,
    sharpRight: 12,
    sharpLeft: 15,
    uTurnMinDeg: 179.999,
    uTurn: 30,
  },
};

/** 风险区罚款（等效米/条边）：模拟施工区 600、人员聚集 30 */
export const RISK_PENALTY = {
  construction: 600,
  crowd: 30,
} as const;

/** 综合代价拆解（供面板/报告对比；各字段均为纯 JSON） */
export interface CostBreakdown {
  /** Σ 边 length × roadFactor × nameFactor */
  roadCost: number;
  /** Σ 路口转弯代价 */
  turnCost: number;
  /** Σ 风险边罚款 */
  riskCost: number;
  /** 左转 / 右转 / 掉头次数（含急转；直行不计） */
  turns: { left: number; right: number; uTurn: number };
  /** 按 road 等级统计的实际里程 m（缺失等级记 other） */
  metersByRoad: Record<string, number>;
  /** 路径命中的风险边键（升序） */
  riskEdgesPassed: string[];
}

/** costOf 的返回：{ cost } + CostBreakdown 各字段（平铺） */
export interface CostResult extends CostBreakdown {
  cost: number;
}

/** A* 规划结果 */
export interface AStarResult {
  /** 节点序列（含首尾）；from === to 时为单点 */
  nodes: string[];
  /** 几何里程 m = Σ 边 length */
  length: number;
  /** 综合代价 */
  cost: number;
  costBreakdown: CostBreakdown;
  /** 出堆并 settle 的状态数 */
  expanded: number;
  /** 入堆次数（含起点） */
  pushes: number;
}

export interface AStarOptions {
  /** 启发权重：默认 1（最优 A*）；0 等价同代价 Dijkstra；>1 为加权 A*（cost ≤ weight × 最优） */
  heuristicWeight?: number;
  /** 风险边表：键为无向边键 edgeKey(from,to)，值为等效米罚款 */
  riskEdges?: Map<string, number>;
}

type Vec2 = [number, number];

function numOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 把传入权重规整为完整对象（缺失字段回退默认值；不共享可变嵌套对象） */
function normalizeWeights(input: CostWeights | undefined): CostWeights {
  const d = ASTAR_DEFAULT_WEIGHTS;
  const w = input ?? d;
  const rf = w.roadFactor ?? d.roadFactor;
  const nf = w.nameFactor ?? d.nameFactor;
  const tp = w.turnPenalty ?? d.turnPenalty;
  return {
    roadFactor: {
      pedestrian: numOr(rf.pedestrian, d.roadFactor.pedestrian),
      service: numOr(rf.service, d.roadFactor.service),
      path: numOr(rf.path, d.roadFactor.path),
      other: numOr(rf.other, d.roadFactor.other),
    },
    nameFactor: {
      steps: numOr(nf.steps, d.nameFactor.steps),
      other: numOr(nf.other, d.nameFactor.other),
    },
    turnPenalty: {
      straightMaxDeg: numOr(tp.straightMaxDeg, d.turnPenalty.straightMaxDeg),
      right: numOr(tp.right, d.turnPenalty.right),
      left: numOr(tp.left, d.turnPenalty.left),
      sharpMaxDeg: numOr(tp.sharpMaxDeg, d.turnPenalty.sharpMaxDeg),
      sharpRight: numOr(tp.sharpRight, d.turnPenalty.sharpRight),
      sharpLeft: numOr(tp.sharpLeft, d.turnPenalty.sharpLeft),
      uTurnMinDeg: numOr(tp.uTurnMinDeg, d.turnPenalty.uTurnMinDeg),
      uTurn: numOr(tp.uTurn, d.turnPenalty.uTurn),
    },
  };
}

function weightsSignature(w: CostWeights): string {
  const r = w.roadFactor;
  const n = w.nameFactor;
  const t = w.turnPenalty;
  return [
    r.pedestrian,
    r.service,
    r.path,
    r.other,
    n.steps,
    n.other,
    t.straightMaxDeg,
    t.right,
    t.left,
    t.sharpMaxDeg,
    t.sharpRight,
    t.sharpLeft,
    t.uTurnMinDeg,
    t.uTurn,
  ].join('|');
}

function roadFactorOf(w: CostWeights, road: string | undefined): number {
  if (road) {
    const table = w.roadFactor as Record<string, number>;
    const v = table[road];
    if (typeof v === 'number') return v;
  }
  return w.roadFactor.other;
}

function nameFactorOf(w: CostWeights, name: string | undefined): number {
  return name === 'steps' ? w.nameFactor.steps : w.nameFactor.other;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* ───────────────────────── 零长簇 + minPerMeter 缓存 ───────────────────────── */

interface ClusterTable {
  /** 节点下标 → 该节点所属零长簇的全部节点坐标 */
  membersOf: Vec2[][];
}

const clusterCache = new WeakMap<CampusGraph, Map<string, ClusterTable>>();
const minPerMeterCache = new WeakMap<CampusGraph, Map<string, number>>();

/**
 * 零长簇表：由 length 为 0 的边连通（并查集传递闭包）。
 * 簇只取决于图结构，但按（graph 对象, weights 签名）缓存（同图多权重复用同一张表）。
 */
function clusterTableOf(graph: CampusGraph, sig: string): ClusterTable {
  let bySig = clusterCache.get(graph);
  if (bySig) {
    const hit = bySig.get(sig);
    if (hit) return hit;
  }
  const n = graph.nodes.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (parent[cur] !== r) {
      const next = parent[cur];
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const index = new Map<string, number>();
  for (let i = 0; i < n; i++) index.set(graph.nodes[i].id, i);
  for (const e of graph.edges) {
    if (e.length !== 0) continue;
    const a = index.get(e.from);
    const b = index.get(e.to);
    if (a === undefined || b === undefined) continue;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  }
  const groups = new Map<number, Vec2[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let list = groups.get(root);
    if (!list) {
      list = [];
      groups.set(root, list);
    }
    const node = graph.nodes[i];
    list.push([node.x, node.z]);
  }
  const membersOf: Vec2[][] = [];
  for (let i = 0; i < n; i++) {
    const list = groups.get(find(i));
    membersOf.push(list ?? [[graph.nodes[i].x, graph.nodes[i].z]]);
  }
  const table: ClusterTable = { membersOf };
  if (!bySig) {
    bySig = new Map<string, ClusterTable>();
    clusterCache.set(graph, bySig);
  }
  bySig.set(sig, table);
  return table;
}

/**
 * 最小「等效米 / 几何米」比值（启发函数下界）。
 * 取所有可走且 length > 0 的边里 min(length × roadFactor × nameFactor ÷ 两端点欧氏距离)，
 * 端点距离 < 1e-6 的边跳过，结果下限 1e-9。
 * 注意：真实数据 length 取整到 0.1 m，短边取整后小于端点直线距离，所以该值小于 1（属正常）。
 */
export function minPerMeterOf(
  graph: CampusGraph,
  weights: CostWeights = ASTAR_DEFAULT_WEIGHTS,
): number {
  const w = normalizeWeights(weights);
  const sig = weightsSignature(w);
  let bySig = minPerMeterCache.get(graph);
  if (bySig) {
    const hit = bySig.get(sig);
    if (hit !== undefined) return hit;
  }
  const coord = new Map<string, Vec2>();
  for (const node of graph.nodes) coord.set(node.id, [node.x, node.z]);
  let best = Infinity;
  for (const e of graph.edges) {
    if (e.blocked) continue;
    if (!(e.length > 0)) continue;
    const a = coord.get(e.from);
    const b = coord.get(e.to);
    if (!a || !b) continue;
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d < 1e-6) continue;
    const rate = (e.length * roadFactorOf(w, e.road) * nameFactorOf(w, e.name)) / d;
    if (rate < best) best = rate;
  }
  const value = Number.isFinite(best) ? Math.max(best, 1e-9) : 1e-9;
  if (!bySig) {
    bySig = new Map<string, number>();
    minPerMeterCache.set(graph, bySig);
  }
  bySig.set(sig, value);
  return value;
}

/* ───────────────────────── 边的几何方向 ───────────────────────── */

function normalized(dx: number, dz: number): Vec2 | null {
  const len = Math.hypot(dx, dz);
  if (!(len > 1e-12)) return null;
  return [dx / len, dz / len];
}

/** 折线在行进方向上的第一段 / 最后一段单位向量（跳过退化零长段） */
function polylineDirection(line: Vec2[], reversed: boolean, atStart: boolean): Vec2 | null {
  const n = line.length;
  const pointAt = (j: number): Vec2 => (reversed ? line[n - 1 - j] : line[j]);
  if (atStart) {
    for (let j = 0; j < n - 1; j++) {
      const a = pointAt(j);
      const b = pointAt(j + 1);
      const v = normalized(b[0] - a[0], b[1] - a[1]);
      if (v) return v;
    }
  } else {
    for (let j = n - 2; j >= 0; j--) {
      const a = pointAt(j);
      const b = pointAt(j + 1);
      const v = normalized(b[0] - a[0], b[1] - a[1]);
      if (v) return v;
    }
  }
  return null;
}

/** 一条无向边在两个行进方向上的出发 / 到达方向（零长边为 null：不产生转弯代价） */
function edgeDirections(
  e: GraphEdge,
  fromCoord: Vec2,
  toCoord: Vec2,
  reversed: boolean,
): { depart: Vec2 | null; arrive: Vec2 | null } {
  const geomDist = Math.hypot(toCoord[0] - fromCoord[0], toCoord[1] - fromCoord[1]);
  // 零长边：length 为 0，或两端几何距离 < 1e-6（真实数据北校 B008–N353 长 0 m、相距 0.03 m）
  if (e.length === 0 || geomDist < 1e-6) return { depart: null, arrive: null };
  const fallback = normalized(toCoord[0] - fromCoord[0], toCoord[1] - fromCoord[1]);
  if (e.line && e.line.length >= 2) {
    const depart = polylineDirection(e.line, reversed, true) ?? fallback;
    const arrive = polylineDirection(e.line, reversed, false) ?? fallback;
    return { depart, arrive };
  }
  return { depart: fallback, arrive: fallback };
}

/* ───────────────────────── 转弯判定 ───────────────────────── */

type TurnKind = 'straight' | 'left' | 'right' | 'uTurn';

interface TurnResult {
  cost: number;
  kind: TurnKind;
}

const STRAIGHT_TURN: TurnResult = { cost: 0, kind: 'straight' };

/**
 * 角度分档比较容差（度）：acos 在 30°/120° 边界可能给出 120.00000000000001 这类浮点误差，
 * 直接 > sharpMaxDeg 会把恰为 120° 的转弯误判成急转（右 12 / 左 15 而非 6 / 9）。
 */
const TURN_ANGLE_EPS = 1e-9;

/**
 * 入方向 in、出方向 out；cross = in.x * out.z − in.z * out.x，cross < 0 左转、否则右转。
 * 任一方向取不到（零长边）记 0、不算转弯。
 */
function turnResult(
  inDir: Vec2 | null,
  outDir: Vec2 | null,
  tp: CostWeights['turnPenalty'],
): TurnResult {
  if (!inDir || !outDir) return STRAIGHT_TURN;
  const dot = Math.max(-1, Math.min(1, inDir[0] * outDir[0] + inDir[1] * outDir[1]));
  const theta = (Math.acos(dot) * 180) / Math.PI;
  if (theta <= tp.straightMaxDeg + TURN_ANGLE_EPS) return STRAIGHT_TURN;
  const cross = inDir[0] * outDir[1] - inDir[1] * outDir[0];
  const isLeft = cross < 0;
  if (theta >= tp.uTurnMinDeg - TURN_ANGLE_EPS) return { cost: tp.uTurn, kind: 'uTurn' };
  if (theta <= tp.sharpMaxDeg + TURN_ANGLE_EPS) {
    return isLeft ? { cost: tp.left, kind: 'left' } : { cost: tp.right, kind: 'right' };
  }
  return isLeft ? { cost: tp.sharpLeft, kind: 'left' } : { cost: tp.sharpRight, kind: 'right' };
}

/* ───────────────────────── 二叉堆（排序键全序） ───────────────────────── */

/** 最小堆：排序键 (f 小优先, −g 即 g 大优先, 入队序号小优先)，三键全序保证确定性 */
class SearchHeap {
  private states: number[] = [];
  private fs: number[] = [];
  private gs: number[] = [];
  private seqs: number[] = [];

  get size(): number {
    return this.states.length;
  }

  private less(i: number, j: number): boolean {
    if (this.fs[i] !== this.fs[j]) return this.fs[i] < this.fs[j];
    if (this.gs[i] !== this.gs[j]) return this.gs[i] > this.gs[j];
    return this.seqs[i] < this.seqs[j];
  }

  private swap(i: number, j: number): void {
    const ts = this.states[i];
    this.states[i] = this.states[j];
    this.states[j] = ts;
    const tf = this.fs[i];
    this.fs[i] = this.fs[j];
    this.fs[j] = tf;
    const tg = this.gs[i];
    this.gs[i] = this.gs[j];
    this.gs[j] = tg;
    const tq = this.seqs[i];
    this.seqs[i] = this.seqs[j];
    this.seqs[j] = tq;
  }

  push(state: number, f: number, g: number, seq: number): void {
    let i = this.states.length;
    this.states.push(state);
    this.fs.push(f);
    this.gs.push(g);
    this.seqs.push(seq);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(i, p)) break;
      this.swap(i, p);
      i = p;
    }
  }

  pop(): { state: number; g: number } | null {
    const n = this.states.length;
    if (n === 0) return null;
    const top = { state: this.states[0], g: this.gs[0] };
    const lastState = this.states.pop();
    const lastF = this.fs.pop();
    const lastG = this.gs.pop();
    const lastSeq = this.seqs.pop();
    if (n > 1 && lastState !== undefined && lastF !== undefined && lastG !== undefined && lastSeq !== undefined) {
      this.states[0] = lastState;
      this.fs[0] = lastF;
      this.gs[0] = lastG;
      this.seqs[0] = lastSeq;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < this.states.length && this.less(l, m)) m = l;
        if (r < this.states.length && this.less(r, m)) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }
}

/* ───────────────────────── 规划器 ───────────────────────── */

interface DirectedEdgeInfo {
  /** 目的节点下标 */
  to: number;
  length: number;
  /** metersByRoad 的键（road 等级，缺失记 other） */
  roadKey: string;
  /** length × roadFactor × nameFactor */
  roadCost: number;
  /** 风险罚款（等效米） */
  riskPenalty: number;
  /** roadCost + riskPenalty */
  baseCost: number;
  /** 无向边键 edgeKey(from,to) */
  key: string;
  /** 离开起点方向 / 到达终点方向（零长边为 null） */
  depart: Vec2 | null;
  arrive: Vec2 | null;
}

export class AStarPlanner {
  readonly pathFinder: PathFinder;
  readonly minPerMeter: number;
  /** 该规划器绑定的图（只读；供调用方确认归属） */
  readonly graph: CampusGraph;

  private readonly weights: CostWeights;
  private readonly heuristicWeight: number;
  private readonly riskEdges: Map<string, number>;
  private readonly nodeIds: string[];
  private readonly nodeIndex: Map<string, number>;
  private readonly coords: Vec2[];
  private readonly adj: number[][];
  private readonly dirEdges: DirectedEdgeInfo[];
  private readonly pairMap: Map<string, number>;
  private readonly clusterMembers: Vec2[][];
  private statQueries = 0;
  private statExpanded = 0;
  private statPushes = 0;

  constructor(
    graph: CampusGraph,
    weights: CostWeights = ASTAR_DEFAULT_WEIGHTS,
    opts: AStarOptions = {},
  ) {
    this.graph = graph;
    this.weights = normalizeWeights(weights);
    const hw = opts.heuristicWeight;
    this.heuristicWeight = typeof hw === 'number' && Number.isFinite(hw) ? hw : 1;
    this.riskEdges = opts.riskEdges ? new Map(opts.riskEdges) : new Map<string, number>();

    const nodeIds: string[] = [];
    const nodeIndex = new Map<string, number>();
    const coords: Vec2[] = [];
    for (const node of graph.nodes) {
      nodeIndex.set(node.id, nodeIds.length);
      nodeIds.push(node.id);
      coords.push([node.x, node.z]);
    }
    this.nodeIds = nodeIds;
    this.nodeIndex = nodeIndex;
    this.coords = coords;

    const adj: number[][] = [];
    for (let i = 0; i < nodeIds.length; i++) adj.push([]);
    const dirEdges: DirectedEdgeInfo[] = [];
    const pairMap = new Map<string, number>();

    const addDirected = (
      fromId: string,
      toIdx: number,
      length: number,
      roadKey: string,
      roadCost: number,
      riskPenalty: number,
      key: string,
      depart: Vec2 | null,
      arrive: Vec2 | null,
    ) => {
      const fromIdx = nodeIndex.get(fromId);
      if (fromIdx === undefined) return;
      const id = dirEdges.length;
      dirEdges.push({
        to: toIdx,
        length,
        roadKey,
        roadCost,
        riskPenalty,
        baseCost: roadCost + riskPenalty,
        key,
        depart,
        arrive,
      });
      adj[fromIdx].push(id);
      const pairKey = `${fromId}|${graph.nodes[toIdx].id}`;
      if (!pairMap.has(pairKey)) pairMap.set(pairKey, id);
    };

    for (const e of graph.edges) {
      // 封路与端点缺失的边不进搜索（与 router 口径一致）
      if (e.blocked) continue;
      const ai = nodeIndex.get(e.from);
      const bi = nodeIndex.get(e.to);
      if (ai === undefined || bi === undefined) continue;
      const roadKey = typeof e.road === 'string' && e.road.length > 0 ? e.road : 'other';
      const roadCost = e.length * roadFactorOf(this.weights, e.road) * nameFactorOf(this.weights, e.name);
      const key = edgeKey(e.from, e.to);
      const rawRisk = this.riskEdges.get(key);
      const riskPenalty = typeof rawRisk === 'number' && rawRisk > 0 ? rawRisk : 0;
      const aCoord = coords[ai];
      const bCoord = coords[bi];
      const fwd = edgeDirections(e, aCoord, bCoord, false);
      const rev = edgeDirections(e, bCoord, aCoord, true);
      // 无向双向，代价相同（风险两向都计）
      addDirected(e.from, bi, e.length, roadKey, roadCost, riskPenalty, key, fwd.depart, fwd.arrive);
      addDirected(e.to, ai, e.length, roadKey, roadCost, riskPenalty, key, rev.depart, rev.arrive);
    }

    this.adj = adj;
    this.dirEdges = dirEdges;
    this.pairMap = pairMap;

    const sig = weightsSignature(this.weights);
    this.minPerMeter = minPerMeterOf(graph, this.weights);
    this.clusterMembers = clusterTableOf(graph, sig).membersOf;

    this.pathFinder = (_graph, from, to) => {
      const result = this.find(from, to);
      if (!result) return null;
      return { nodes: result.nodes.slice(), length: result.length };
    };
  }

  /** 累计统计：查询次数 / 出堆扩展状态数 / 入堆次数 */
  stats(): { queries: number; expanded: number; pushes: number } {
    return { queries: this.statQueries, expanded: this.statExpanded, pushes: this.statPushes };
  }

  private heuristic(nodeIdx: number, targetCoord: Vec2, weight: number): number {
    if (!(weight > 0)) return 0;
    const members = this.clusterMembers[nodeIdx];
    let best = Infinity;
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const d = Math.hypot(m[0] - targetCoord[0], m[1] - targetCoord[1]);
      if (d < best) best = d;
    }
    return weight * this.minPerMeter * best;
  }

  /**
   * 从 from 到 to 的综合代价最优路径；不可达返回 null；from === to 返回单点、里程 0、代价 0。
   */
  find(from: string, to: string): AStarResult | null {
    this.statQueries++;
    if (from === to) {
      return {
        nodes: [from],
        length: 0,
        cost: 0,
        costBreakdown: {
          roadCost: 0,
          turnCost: 0,
          riskCost: 0,
          turns: { left: 0, right: 0, uTurn: 0 },
          metersByRoad: {},
          riskEdgesPassed: [],
        },
        expanded: 0,
        pushes: 0,
      };
    }
    const fromIdx = this.nodeIndex.get(from);
    const toIdx = this.nodeIndex.get(to);
    if (fromIdx === undefined || toIdx === undefined) return null;

    const dirCount = this.dirEdges.length;
    const startState = dirCount;
    const stateCount = dirCount + 1;
    const bestG = new Float64Array(stateCount);
    bestG.fill(Infinity);
    const parent = new Int32Array(stateCount);
    parent.fill(-1);
    const settled = new Uint8Array(stateCount);
    const hCache = new Float64Array(this.nodeIds.length);
    hCache.fill(NaN);
    const targetCoord = this.coords[toIdx];
    const hWeight = this.heuristicWeight;
    const turnParams = this.weights.turnPenalty;
    const heap = new SearchHeap();

    const hOf = (nodeIdx: number): number => {
      if (!(hWeight > 0)) return 0;
      const cached = hCache[nodeIdx];
      if (!Number.isNaN(cached)) return cached;
      const value = this.heuristic(nodeIdx, targetCoord, hWeight);
      hCache[nodeIdx] = value;
      return value;
    };

    let seq = 0;
    let pushes = 0;
    let expanded = 0;
    bestG[startState] = 0;
    heap.push(startState, hOf(fromIdx), 0, seq++);
    pushes++;

    let goalState = -1;
    while (heap.size > 0) {
      const top = heap.pop();
      if (!top) break;
      const s = top.state;
      // 惰性删除：已 settle 或 g 不是当前最优的旧条目跳过
      if (settled[s]) continue;
      const gs = bestG[s];
      if (top.g !== gs) continue;
      settled[s] = 1;
      expanded++;
      const u = s === startState ? fromIdx : this.dirEdges[s].to;
      if (u === toIdx) {
        goalState = s;
        break;
      }
      const inDir = s === startState ? null : this.dirEdges[s].arrive;
      const list = this.adj[u];
      for (let k = 0; k < list.length; k++) {
        const d = list[k];
        if (settled[d]) continue;
        const info = this.dirEdges[d];
        const turn = inDir === null ? STRAIGHT_TURN : turnResult(inDir, info.depart, turnParams);
        const ng = gs + info.baseCost + turn.cost;
        if (ng < bestG[d]) {
          bestG[d] = ng;
          parent[d] = s;
          heap.push(d, ng + hOf(info.to), ng, seq++);
          pushes++;
        }
      }
    }

    this.statExpanded += expanded;
    this.statPushes += pushes;
    if (goalState < 0) return null;

    // 回溯父指针（状态即「进入该节点所走的有向边」）
    const chain: number[] = [];
    let cur = goalState;
    let guard = 0;
    while (cur !== startState) {
      chain.push(cur);
      cur = parent[cur];
      if (cur < 0 || ++guard > stateCount) return null;
    }
    chain.reverse();

    const nodes: string[] = [from];
    let length = 0;
    let roadCost = 0;
    let turnCost = 0;
    let riskCost = 0;
    const turns = { left: 0, right: 0, uTurn: 0 };
    const metersByRoad: Record<string, number> = {};
    const riskHit = new Set<string>();
    let prevState = startState;
    for (const d of chain) {
      const info = this.dirEdges[d];
      nodes.push(this.nodeIds[info.to]);
      length += info.length;
      roadCost += info.roadCost;
      if (info.riskPenalty > 0) {
        riskCost += info.riskPenalty;
        riskHit.add(info.key);
      }
      const inDir = prevState === startState ? null : this.dirEdges[prevState].arrive;
      const turn = turnResult(inDir, info.depart, turnParams);
      turnCost += turn.cost;
      if (turn.kind === 'left') turns.left++;
      else if (turn.kind === 'right') turns.right++;
      else if (turn.kind === 'uTurn') turns.uTurn++;
      metersByRoad[info.roadKey] = (metersByRoad[info.roadKey] ?? 0) + info.length;
      prevState = d;
    }
    const riskEdgesPassed = [...riskHit].sort(compareStrings);
    const cost = roadCost + turnCost + riskCost;
    return {
      nodes,
      length,
      cost,
      costBreakdown: {
        roadCost,
        turnCost,
        riskCost,
        turns,
        metersByRoad,
        riskEdgesPassed,
      },
      expanded,
      pushes,
    };
  }

  /**
   * 按同一代价函数给任意节点序列计价。
   * 返回 { cost } 加 CostBreakdown 各字段（平铺）；不存在的相邻边跳过。
   */
  costOf(nodes: string[]): CostResult {
    let roadCost = 0;
    let turnCost = 0;
    let riskCost = 0;
    const turns = { left: 0, right: 0, uTurn: 0 };
    const metersByRoad: Record<string, number> = {};
    const riskHit = new Set<string>();
    const turnParams = this.weights.turnPenalty;
    let prevEdge = -1;
    for (let i = 0; i + 1 < nodes.length; i++) {
      const id = this.pairMap.get(`${nodes[i]}|${nodes[i + 1]}`);
      if (id === undefined) {
        prevEdge = -1;
        continue;
      }
      const info = this.dirEdges[id];
      if (prevEdge >= 0) {
        const turn = turnResult(this.dirEdges[prevEdge].arrive, info.depart, turnParams);
        turnCost += turn.cost;
        if (turn.kind === 'left') turns.left++;
        else if (turn.kind === 'right') turns.right++;
        else if (turn.kind === 'uTurn') turns.uTurn++;
      }
      roadCost += info.roadCost;
      if (info.riskPenalty > 0) {
        riskCost += info.riskPenalty;
        riskHit.add(info.key);
      }
      metersByRoad[info.roadKey] = (metersByRoad[info.roadKey] ?? 0) + info.length;
      prevEdge = id;
    }
    const riskEdgesPassed = [...riskHit].sort(compareStrings);
    return {
      cost: roadCost + turnCost + riskCost,
      roadCost,
      turnCost,
      riskCost,
      turns,
      metersByRoad,
      riskEdgesPassed,
    };
  }
}

/* ───────────────────────── 模拟施工区选边 ───────────────────────── */

export interface DemoRiskLeg {
  campus: CampusKey;
  from: string;
  to: string;
  /** 该腿的节点序列（含首尾） */
  nodes: string[];
}

function pathUsesEdgeKey(nodes: string[], key: string): boolean {
  for (let i = 0; i + 1 < nodes.length; i++) {
    if (edgeKey(nodes[i], nodes[i + 1]) === key) return true;
  }
  return false;
}

/**
 * 演示用「模拟施工区」确定性选边：
 * 对每条腿，候选 = 该腿节点序列上的各条边，按边下标离腿中点最近排序（并列取下标小的）；
 * 逐个试：默认权重 + 仅这一条边按 RISK_PENALTY.construction 计罚款跑 A*，
 * 若结果存在且不再经过这条边，就选定它；全部试完都绕不开（或腿不足 2 条边）则这条腿不布设。
 * 每条腿至多一处。返回 Map（edgeKey → 600）。
 */
/** 单条腿按中点最近顺序试选一条风险边；选不出返回 null */
function selectDemoRiskEdgeForLeg(
  leg: DemoRiskLeg,
  graphs: Record<CampusKey, CampusGraph>,
): string | null {
  const graph = graphs[leg.campus];
  if (!graph || !Array.isArray(leg.nodes)) return null;
  const edgeCount = leg.nodes.length - 1;
  if (edgeCount < 2) return null;
  const edgeKeys: string[] = [];
  for (let i = 0; i < edgeCount; i++) {
    edgeKeys.push(edgeKey(leg.nodes[i], leg.nodes[i + 1]));
  }
  const mid = (edgeCount - 1) / 2;
  const order: number[] = [];
  for (let i = 0; i < edgeCount; i++) order.push(i);
  order.sort((a, b) => {
    const da = Math.abs(a - mid);
    const db = Math.abs(b - mid);
    if (da !== db) return da - db;
    return a - b;
  });
  const penalty = RISK_PENALTY.construction;
  for (const idx of order) {
    const key = edgeKeys[idx];
    const riskEdges = new Map<string, number>();
    riskEdges.set(key, penalty);
    const planner = new AStarPlanner(graph, ASTAR_DEFAULT_WEIGHTS, { riskEdges });
    const result = planner.find(leg.from, leg.to);
    if (!result) continue;
    if (!pathUsesEdgeKey(result.nodes, key)) return key;
  }
  return null;
}

export function pickDemoRiskEdges(
  legs: DemoRiskLeg[],
  graphs: Record<CampusKey, CampusGraph>,
): Map<string, number> {
  const out = new Map<string, number>();
  const penalty = RISK_PENALTY.construction;
  for (const leg of legs) {
    const key = selectDemoRiskEdgeForLeg(leg, graphs);
    if (key !== null) out.set(key, penalty);
  }
  return out;
}

/**
 * 按校区分组的同一选边规则（场景层用）：三校区节点 id 大量重名，裸 edgeKey 可能跨校区撞键；
 * 按腿所属校区分桶后，各校区只把本图选中的风险边交给本校区 planner / 画环，互不串校。
 */
export function pickDemoRiskEdgesByCampus(
  legs: DemoRiskLeg[],
  graphs: Record<CampusKey, CampusGraph>,
): Map<CampusKey, Map<string, number>> {
  const out = new Map<CampusKey, Map<string, number>>();
  const penalty = RISK_PENALTY.construction;
  for (const leg of legs) {
    const key = selectDemoRiskEdgeForLeg(leg, graphs);
    if (key === null) continue;
    let campusMap = out.get(leg.campus);
    if (!campusMap) {
      campusMap = new Map<string, number>();
      out.set(leg.campus, campusMap);
    }
    campusMap.set(key, penalty);
  }
  return out;
}
