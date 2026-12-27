/**
 * 路线层：最短路 + 路线生成 + 时间窗走查
 *
 * 最短路计算本身在 router.ts（邻接表缓存 + 二叉堆 + 命中目标即停 + 源点树缓存），
 * 本层只负责把「线段」拼成带时间窗的路线。
 *
 * 两条分支：
 *   1. 传 agents（控制台）→「一犬一点」分配：每个校区把选中的点分给本校区犬，
 *      每台犬最多一站；北校园第二台犬用第二出发点（N168）。
 *   2. 不传 agents（离线算例 / 报告 / 旧测试）→ 一校区一犬、校区内多点串行，
 *      保持 K=3 makespan 1182.5 s 等原有结果不变。
 *
 * 返程（animateReturn）只生成动画段，不推进时刻、不计里程，因此 makespan 不受影响。
 */

import type {
  CampusGraph,
  CampusKey,
  PatrolAgent,
  PatrolPointRuntime,
  RobotRoute,
  RouteLeg,
  RouteStop,
  SolveResult,
} from './types';
import { distancesFrom, nodeCoords, shortestPathBetween } from './router';
import type { PathFinder } from './astar';

/**
 * 出发点 → 全图节点的最短距离。
 * 点位目录一次算好 60 个点的「离出发点距离」，避免每次勾选都跑 60 次 Dijkstra。
 */
export function depotDistances(graph: CampusGraph): Map<string, number> {
  return distancesFrom(graph, graph.depot);
}

/** 最短路径节点序列（含首尾）；不可达返回 null。计算细节见 router.ts */
export function shortestPath(
  graph: CampusGraph,
  from: string,
  to: string,
): { nodes: string[]; length: number } | null {
  return shortestPathBetween(graph, from, to);
}

/** 边折线索引（按图缓存）：无向键 → { from, line }，line 方向为 from→to */
interface EdgeLineEntry {
  from: string;
  line: [number, number][];
}

const edgeLineCache = new WeakMap<CampusGraph, Map<string, EdgeLineEntry>>();

function edgeLines(graph: CampusGraph): Map<string, EdgeLineEntry> {
  let map = edgeLineCache.get(graph);
  if (map) return map;
  map = new Map();
  for (const e of graph.edges) {
    if (!e.line || e.line.length < 2) continue;
    const entry: EdgeLineEntry = { from: e.from, line: e.line };
    map.set(`${e.from}|${e.to}`, entry);
    map.set(`${e.to}|${e.from}`, entry);
  }
  edgeLineCache.set(graph, map);
  return map;
}

/**
 * 节点序列 → 米制折线（坐标表按图缓存，不再每次重建）。
 *
 * 相邻两节点若边上有 line（弯折边沿真实道路的折线）就用该折线，
 * 遍历方向与边 from→to 相反时反转；否则回退两端直线。
 * 拼接时去掉重复接头点。阶段五 step2 起 length ≡ line 弧长，
 * 计时里程与几何弧长同口径（scene/team/kernel 不再瞬移）。
 */
function nodesToLine(graph: CampusGraph, ids: string[]): [number, number][] {
  const byId = nodeCoords(graph);
  const lines = edgeLines(graph);
  const out: [number, number][] = [];
  const push = (p: [number, number]) => {
    const last = out[out.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) return;
    out.push(p);
  };
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const coord = byId.get(id) ?? [0, 0];
    if (i === 0) {
      push(coord);
      continue;
    }
    const prev = ids[i - 1];
    const entry = lines.get(`${prev}|${id}`);
    if (entry) {
      const pts = entry.from === prev ? entry.line : [...entry.line].reverse();
      // 首点与上一段末端（prev 节点坐标）重复，跳过；其余逐点拼接
      for (let j = 1; j < pts.length; j++) push(pts[j]);
    } else {
      push(coord);
    }
  }
  return out;
}

/**
 * 与折线逐点对齐的节点标注：有 line 的边内部插值点标 null，
 * 只有真实图节点处标节点 id（供调度内核抢占时找「前方最近节点」）。
 * 返回与 nodesToLine 输出等长的数组。
 */
export function nodesToAnnotatedLine(
  graph: CampusGraph,
  ids: string[],
): { path: [number, number][]; nodes: Array<string | null> } {
  const byId = nodeCoords(graph);
  const lines = edgeLines(graph);
  const path: [number, number][] = [];
  const nodes: Array<string | null> = [];
  const push = (p: [number, number], node: string | null) => {
    const last = path[path.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) return;
    path.push(p);
    nodes.push(node);
  };
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const coord = byId.get(id) ?? [0, 0];
    if (i === 0) {
      push(coord, id);
      continue;
    }
    const prev = ids[i - 1];
    const entry = lines.get(`${prev}|${id}`);
    if (entry) {
      const pts = entry.from === prev ? entry.line : [...entry.line].reverse();
      for (let j = 1; j < pts.length - 1; j++) push(pts[j], null);
      push(coord, id);
    } else {
      push(coord, id);
    }
  }
  return { path, nodes };
}

export interface SolveInput {
  graphs: Record<CampusKey, CampusGraph>;
  points: PatrolPointRuntime[];
  speedMps: number;
  serviceTimeS: number;
  maxRouteTimeS: number;
  /** 是否生成返程动画段（不影响 makespan / 里程） */
  animateReturn: boolean;
  /** 控制台派工表；不传则走「一校区一犬、多点串行」的离线算例分支 */
  agents?: PatrolAgent[];
  /** 可选寻路器（阶段十：综合代价 A*）；不传走现有最短路 shortestPath */
  pathFinder?: PathFinder;
}

/** 有 pathFinder 就用它，否则用现有最短路（不传时行为逐位不变） */
function findRoute(
  pathFinder: PathFinder | undefined,
  graph: CampusGraph,
  from: string,
  to: string,
): { nodes: string[]; length: number } | null {
  return pathFinder ? pathFinder(graph, from, to) : shortestPath(graph, from, to);
}

const CAMPUS_ORDER: CampusKey[] = ['north', 'south', 'east'];
const CAMPUS_ZH: Record<CampusKey, string> = { north: '北校园', south: '南校园', east: '东校园' };

/** 从 items 里取 choose 个的全排列（choose ≤ items.length） */
function permutations<T>(items: T[], choose: number): T[][] {
  if (choose === 0) return [[]];
  const out: T[][] = [];
  const used = Array.from({ length: items.length }, () => false);
  const cur: T[] = [];
  const walk = () => {
    if (cur.length === choose) {
      out.push([...cur]);
      return;
    }
    for (let i = 0; i < items.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(items[i]);
      walk();
      cur.pop();
      used[i] = false;
    }
  };
  walk();
  return out;
}

interface BuiltRoute {
  route: RobotRoute;
  /** 到达超时间窗的文案 */
  late?: string;
  /** 点不可达的文案 */
  unreachable?: string;
}

/** 一犬一站（point 为空 = 待命） */
function buildSingleStopRoute(
  graph: CampusGraph,
  agent: PatrolAgent,
  point: PatrolPointRuntime | null,
  speedMps: number,
  serviceTimeS: number,
  animateReturn: boolean,
  pathFinder?: PathFinder,
): BuiltRoute {
  const stops: RouteStop[] = [];
  const legs: RouteLeg[] = [];
  const lineIds: string[] = [agent.depotNode];
  let t = 0;
  let distanceM = 0;
  let late: string | undefined;
  let unreachable: string | undefined;

  if (point) {
    const leg = findRoute(pathFinder, graph, agent.depotNode, point.graphNode);
    if (!leg) {
      unreachable = `${CAMPUS_ZH[agent.campus]} ${point.name} 不可达（图断裂或节点缺失）`;
    } else {
      const travelS = leg.length / speedMps;
      t += travelS;
      const arriveS = t;
      // 开窗 = 任务下达时刻（releaseS）；本阶段为 0
      const readyS = Math.max(point.twEarlyS, point.releaseS ?? 0);
      const waitS = Math.max(0, readyS - arriveS);
      t = Math.max(arriveS, readyS);
      if (t > point.twLateS) {
        late = `${CAMPUS_ZH[agent.campus]} ${point.name} 到达 ${t.toFixed(1)}s 超过时间窗上限 ${point.twLateS}s`;
      }
      const startS = t;
      t += serviceTimeS;
      stops.push({ point, arriveS, startS, leaveS: t, waitS });
      legs.push({ line: nodesToLine(graph, leg.nodes), length: leg.length, travelS });
      distanceM += leg.length;
      lineIds.push(...leg.nodes.slice(1));
    }
  }

  let returnLeg: RouteLeg | null = null;
  let returnTravelS = 0;
  if (animateReturn && point && stops.length > 0) {
    const back = findRoute(pathFinder, graph, point.graphNode, agent.depotNode);
    if (back && back.length > 0) {
      const travelS = back.length / speedMps;
      returnLeg = { line: nodesToLine(graph, back.nodes), length: back.length, travelS };
      returnTravelS = travelS;
    }
  }

  return {
    route: {
      campus: agent.campus,
      robotId: agent.robotId,
      depotNode: agent.depotNode,
      depotLabel: agent.depotLabel,
      stops,
      legs,
      returnLeg,
      returnTravelS,
      path: nodesToLine(graph, lineIds),
      distanceM,
      durationS: t,
    },
    late,
    unreachable,
  };
}

/** 控制台分支：一犬一点，按校区把点分给本校区犬（枚举全排列取最短 makespan） */
function solveAssignment(input: SolveInput, agents: PatrolAgent[]): SolveResult {
  const { graphs, points, speedMps, serviceTimeS, maxRouteTimeS, animateReturn } = input;
  const hardViolations: string[] = [];
  const softViolations: string[] = [];

  // campus → 本校区犬（按 robotId 升序）
  const agentsByCampus = new Map<CampusKey, PatrolAgent[]>();
  for (const a of agents) {
    const list = agentsByCampus.get(a.campus) ?? [];
    list.push(a);
    agentsByCampus.set(a.campus, list);
  }
  for (const list of agentsByCampus.values()) list.sort((x, y) => x.robotId - y.robotId);

  // robotId → 分配到的点
  const assigned = new Map<number, PatrolPointRuntime>();

  for (const campus of CAMPUS_ORDER) {
    const pts = points.filter((p) => p.campus === campus);
    if (pts.length === 0) continue;
    const list = agentsByCampus.get(campus) ?? [];
    if (list.length === 0) {
      hardViolations.push(`${CAMPUS_ZH[campus]}无犬覆盖（鸽笼原理）`);
      continue;
    }
    if (pts.length > list.length) {
      hardViolations.push(`${CAMPUS_ZH[campus]}可派犬不足：${pts.length} 个点 / ${list.length} 台犬`);
    }
    const usable = Math.min(pts.length, list.length);
    const graph = graphs[campus];

    // 枚举「点 → 犬」的注入映射，取 makespan 最小、再取总里程最小
    let best: { perm: PatrolAgent[]; mk: number; dist: number } | null = null;
    for (const perm of permutations(list, usable)) {
      let mk = 0;
      let dist = 0;
      for (let i = 0; i < usable; i++) {
        const built = buildSingleStopRoute(graph, perm[i], pts[i], speedMps, serviceTimeS, false, input.pathFinder);
        mk = Math.max(mk, built.route.durationS);
        dist += built.route.distanceM;
      }
      if (!best || mk < best.mk - 1e-9 || (Math.abs(mk - best.mk) < 1e-9 && dist < best.dist)) {
        best = { perm, mk, dist };
      }
    }
    if (best) for (let i = 0; i < usable; i++) assigned.set(best.perm[i].robotId, pts[i]);
  }

  const routes: RobotRoute[] = [];
  for (const agent of agents) {
    const graph = graphs[agent.campus];
    const built = buildSingleStopRoute(
      graph,
      agent,
      assigned.get(agent.robotId) ?? null,
      speedMps,
      serviceTimeS,
      animateReturn,
      input.pathFinder,
    );
    if (built.unreachable) hardViolations.push(built.unreachable);
    if (built.late) softViolations.push(built.late);
    routes.push(built.route);
  }

  const makespanS = Math.max(...routes.map((r) => r.durationS), 0);
  if (makespanS > maxRouteTimeS) {
    softViolations.push(`makespan ${makespanS.toFixed(1)}s 超过单犬时长上限 ${maxRouteTimeS}s`);
  }
  return {
    k: agents.length,
    feasible: hardViolations.length === 0 && softViolations.length === 0,
    routes,
    makespanS,
    hardViolations,
    softViolations,
    violations: [...hardViolations, ...softViolations],
  };
}

/**
 * 生成路线。
 * 约束：三校区图互不相连 → 有效犬数上限 = 活跃校区数；
 * K 不足必有校区无犬覆盖（鸽笼），K 富余时多余犬待机。
 *
 * 不传 agents 时机器狗按 activeCampuses 顺序绑定校区，而不是 CAMPUS_ORDER——
 * 否则只选东校园点时会得到「0 站、makespan 0」的静默错误。
 */
export function solvePatrol(input: SolveInput, k: number): SolveResult {
  const { graphs, points, speedMps, serviceTimeS, maxRouteTimeS, animateReturn, agents, pathFinder } = input;

  // 空选集必须早退，否则会输出「0 个校区只有 K 台犬」这种垃圾文案
  if (points.length === 0) {
    return {
      k,
      feasible: false,
      routes: [],
      makespanS: 0,
      hardViolations: ['未选择巡检点'],
      softViolations: [],
      violations: ['未选择巡检点'],
    };
  }

  if (agents && agents.length > 0) return solveAssignment(input, agents);

  const hardViolations: string[] = [];
  const softViolations: string[] = [];
  const activeCampuses = CAMPUS_ORDER.filter((c) => points.some((p) => p.campus === c));

  if (k < activeCampuses.length) {
    const missing = activeCampuses.slice(k).map((c) => CAMPUS_ZH[c]);
    const msg = `K=${k} 不可行：${activeCampuses.length} 个互不相连校区只有 ${k} 台犬，${missing.join('、')}无犬覆盖（鸽笼原理）`;
    return {
      k,
      feasible: false,
      routes: [],
      makespanS: Infinity,
      hardViolations: [msg],
      softViolations: [],
      violations: [msg],
    };
  }

  const routes: RobotRoute[] = [];
  for (let i = 0; i < k; i++) {
    const campus = activeCampuses[i];
    if (!campus || i >= activeCampuses.length) {
      // 多余犬：待机于首个活跃校区 depot，不出路线
      const home = activeCampuses[0] ?? CAMPUS_ORDER[0];
      routes.push({
        campus: home,
        robotId: i,
        depotNode: graphs[home].depot,
        depotLabel: `${CAMPUS_ZH[home]}出发点`,
        stops: [],
        legs: [],
        returnLeg: null,
        returnTravelS: 0,
        path: nodesToLine(graphs[home], [graphs[home].depot]),
        distanceM: 0,
        durationS: 0,
      });
      continue;
    }
    const graph = graphs[campus];
    const pts = points
      .filter((p) => p.campus === campus)
      .sort((a, b) => a.twEarlyS - b.twEarlyS || a.distFromDepotM - b.distFromDepotM);

    let t = 0;
    let cur = graph.depot;
    const stops: RouteStop[] = [];
    const legs: RouteLeg[] = [];
    const lineIds: string[] = [graph.depot];
    let distanceM = 0;

    for (const p of pts) {
      const leg = findRoute(pathFinder, graph, cur, p.graphNode);
      if (!leg) {
        hardViolations.push(`${CAMPUS_ZH[campus]} ${p.name} 不可达（图断裂或节点缺失）`);
        continue;
      }
      const travelS = leg.length / speedMps;
      t += travelS;
      const arriveS = t;
      const readyS = Math.max(p.twEarlyS, p.releaseS ?? 0);
      const waitS = Math.max(0, readyS - arriveS);
      t = Math.max(arriveS, readyS);
      if (t > p.twLateS) {
        softViolations.push(
          `${CAMPUS_ZH[campus]} ${p.name} 到达 ${t.toFixed(1)}s 超过时间窗上限 ${p.twLateS}s`,
        );
      }
      const startS = t;
      t += serviceTimeS;
      stops.push({ point: p, arriveS, startS, leaveS: t, waitS });
      legs.push({ line: nodesToLine(graph, leg.nodes), length: leg.length, travelS });
      distanceM += leg.length;
      lineIds.push(...leg.nodes.slice(1));
      cur = p.graphNode;
    }

    // 返程：只生成动画段，不推进 t、不加里程、不进 legs
    let returnLeg: RouteLeg | null = null;
    let returnTravelS = 0;
    if (animateReturn && stops.length > 0) {
      const back = findRoute(pathFinder, graph, cur, graph.depot);
      if (back && back.length > 0) {
        const travelS = back.length / speedMps;
        returnLeg = { line: nodesToLine(graph, back.nodes), length: back.length, travelS };
        returnTravelS = travelS;
      }
    }

    routes.push({
      campus,
      robotId: i,
      depotNode: graph.depot,
      depotLabel: `${CAMPUS_ZH[campus]}出发点`,
      stops,
      legs,
      returnLeg,
      returnTravelS,
      path: nodesToLine(graph, lineIds),
      distanceM,
      durationS: t,
    });
  }

  const makespanS = Math.max(...routes.map((r) => r.durationS), 0);
  if (makespanS > maxRouteTimeS) {
    softViolations.push(`makespan ${makespanS.toFixed(1)}s 超过单犬时长上限 ${maxRouteTimeS}s`);
  }
  return {
    k,
    feasible: hardViolations.length === 0 && softViolations.length === 0,
    routes,
    makespanS,
    hardViolations,
    softViolations,
    violations: [...hardViolations, ...softViolations],
  };
}
