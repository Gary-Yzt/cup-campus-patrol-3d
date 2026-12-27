/**
 * 点位目录：把 60 个建筑候选点整理成「控制台可选 + 求解可用」的一份数据。
 *
 * 关键规则（改这里之前先看测试 scripts/test-patrol-console.mjs）：
 *   - 停靠节点用 graphNode ?? node。10 个启用点里有 7 个两者不同，用错会漂移 10~40 m，
 *     并让 1182.5 / 1141.4 / 790.0 三组基准值全部失效。
 *   - 时间窗：命中 patrol.config.json 的用真值；其余候选点统一 0 ~ 1500 s。
 *   - 离出发点距离用「到 graphNode 的图距离」，每个校区只跑一次 Dijkstra。
 */

import type {
  CampusGraph,
  CampusKey,
  PatrolAgent,
  PatrolCandidate,
  PatrolConfig,
  PatrolPointRuntime,
  PatrolSelectablePoint,
} from './types';
import { depotDistances } from './routes';

/** 无时间窗候选点的兜底窗口（秒），本人 2026-10-29 指定 */
export const DEFAULT_TW_EARLY_S = 0;
export const DEFAULT_TW_LATE_S = 1500;

/** 控制台口径：所有点开窗均为 0（不等待），只有「最晚应开始」仍生效 */
export const CONSOLE_TW_EARLY_S = 0;

const CAMPUS_ORDER: CampusKey[] = ['north', 'south', 'east'];
const CLASS_ORDER = ['teaching', 'dorm', 'venue', 'admin', 'dining'] as const;

export interface CampusGroup {
  campus: CampusKey;
  campusName: string;
  total: number;
  classes: Array<{ classId: string; classLabel: string; points: PatrolSelectablePoint[] }>;
}

/** 出发点（data.ts 从 depots_extra.json 装配，label 已缩短为「北校园二号出发点」） */
export interface DepotInfo {
  id: string;
  node: string;
  label: string;
}

/**
 * 每校区犬数（控制台「一犬一点」）
 * K=3 → 各 1
 * K=4 → 北 2（第二台用图书馆北出发点 N168）、南 1、东 1
 *
 * K=2 的「鸽笼不可行」只保留在离线算例里，控制台不再提供该选项。
 */
export function dogCounts(k: number): Record<CampusKey, number> {
  if (k >= 4) return { north: 2, south: 1, east: 1 };
  return { north: 1, south: 1, east: 1 };
}

/** 每校区可选点数上限 = 本校区犬数 */
export function selectionQuota(k: number): Record<CampusKey, number> {
  return dogCounts(k);
}

/**
 * 派工表：robotId 0 北、1 南、2 东、3 北二号出发点。
 * 调度内核默认 buildAgents(4, depots) —— 开局 4 只全满（北 2、南 1、东 1），
 * 每只带 depotId 复合键（`${campus}:${id}`，id 跨校区重复不能裸用）。
 * k<4 仅供本地模式/离线算例沿用旧语义。
 */
export function buildAgents(k: number, depots: Record<CampusKey, DepotInfo[]>): PatrolAgent[] {
  const plan: Array<{ campus: CampusKey; depotIndex: number }> = [
    { campus: 'north', depotIndex: 0 },
    { campus: 'south', depotIndex: 0 },
    { campus: 'east', depotIndex: 0 },
    { campus: 'north', depotIndex: 1 },
  ];
  return plan.slice(0, Math.max(1, k)).map((item, robotId) => {
    const list = depots[item.campus] ?? [];
    const depot = list[item.depotIndex] ?? list[0];
    return {
      robotId,
      campus: item.campus,
      depotNode: depot?.node ?? '',
      depotLabel: depot?.label ?? `${CAMPUS_ZH[item.campus]}出发点`,
      depotId: `${item.campus}:${depot?.id ?? 'D001'}`,
    };
  });
}

const CAMPUS_ZH: Record<CampusKey, string> = { north: '北校园', south: '南校园', east: '东校园' };

export function buildPatrolCatalog(opts: {
  config: PatrolConfig;
  candidates: PatrolCandidate[];
  graphs: Record<CampusKey, CampusGraph>;
  campusNames: Record<CampusKey, string>;
  /** 控制台口径：true 时所有点开窗按 0 算（离线算例/报告仍用原始时间窗） */
  openAtZero?: boolean;
}): PatrolSelectablePoint[] {
  const { config, candidates, graphs, campusNames, openAtZero = false } = opts;

  const cfgByKey = new Map<string, PatrolConfig['patrolPoints'][number]>();
  for (const p of config.patrolPoints) cfgByKey.set(`${p.campus}|${p.name}`, p);

  const distByCampus = {} as Record<CampusKey, Map<string, number>>;
  for (const k of CAMPUS_ORDER) distByCampus[k] = depotDistances(graphs[k]);

  return candidates.map((c) => {
    const cfg = c.active && c.pointName ? cfgByKey.get(`${c.campus}|${c.pointName}`) : undefined;
    const graphNode = cfg?.graphNode ?? c.graphNode ?? c.node;
    const dist = distByCampus[c.campus].get(graphNode);
    return {
      id: c.id,
      name: c.pointName ?? c.name,
      buildingName: c.name,
      campus: c.campus,
      campusName: campusNames[c.campus] ?? c.campus,
      classId: c.classId,
      classLabel: c.classLabel,
      active: c.active,
      graphNode,
      marker: c.marker,
      insideBuilding: c.insideBuilding,
      depthM: c.depthM,
      reachable: c.reachable && Number.isFinite(dist),
      // 本阶段：一狗一点、启动即接单 → 任务下达/开窗时刻统一为 0
      releaseS: 0,
      twEarlyS: openAtZero ? CONSOLE_TW_EARLY_S : (cfg?.twEarlyS ?? DEFAULT_TW_EARLY_S),
      twLateS: cfg?.twLateS ?? DEFAULT_TW_LATE_S,
      hasWindow: Boolean(cfg),
      distFromDepotM: Number.isFinite(dist) ? (dist as number) : Infinity,
    };
  });
}

/** 选中的点位 id → 求解输入；节点缺失的进 problems（作为硬违约展示） */
export function resolvePatrolPoints(
  ids: string[],
  catalog: PatrolSelectablePoint[],
  graphs: Record<CampusKey, CampusGraph>,
): { points: PatrolPointRuntime[]; problems: string[] } {
  const wanted = new Set(ids);
  const problems: string[] = [];
  const points: PatrolPointRuntime[] = [];
  for (const c of catalog) {
    if (!wanted.has(c.id)) continue;
    const g = graphs[c.campus];
    const node = g.nodes.find((n) => n.id === c.graphNode);
    if (!node) {
      problems.push(`${c.campusName} ${c.name} 的停靠节点 ${c.graphNode} 不在路网中`);
      continue;
    }
    points.push({
      id: c.id,
      campus: c.campus,
      name: c.name,
      graphNode: c.graphNode,
      snapDistanceM: c.depthM,
      distFromDepotM: c.distFromDepotM,
      twEarlyS: c.twEarlyS,
      twLateS: c.twLateS,
      releaseS: c.releaseS,
      graphPos: [node.x, node.z],
      displayPos: [node.x, node.z],
      displayBuilding: c.buildingName,
      displayOffsetM: 0,
    });
  }
  return { points, problems };
}

/** 默认勾选：原算例的 10 个启用点 */
export function defaultSelection(catalog: PatrolSelectablePoint[]): string[] {
  return catalog.filter((c) => c.active).map((c) => c.id);
}

/**
 * 控制台初始勾选：每个校区按配额取「离出发点最近」的启用点。
 * K=3 时正好 3 个（北 学生活动中心 / 南 第三教学楼 / 东 东教学楼）。
 */
export function initialSelection(
  catalog: PatrolSelectablePoint[],
  quota: Record<CampusKey, number>,
): string[] {
  const out: string[] = [];
  for (const campus of CAMPUS_ORDER) {
    const pts = catalog
      .filter((c) => c.campus === campus && c.active)
      .sort((a, b) => a.distFromDepotM - b.distFromDepotM);
    for (const p of pts.slice(0, Math.max(1, quota[campus] ?? 1))) out.push(p.id);
  }
  return out;
}

/** 按校区配额裁剪，保留每校区「最近选中」的点（换 K 时用） */
export function trimSelection(
  ids: string[],
  catalog: PatrolSelectablePoint[],
  quota: Record<CampusKey, number>,
): string[] {
  const byId = new Map(catalog.map((c) => [c.id, c]));
  const byCampus = new Map<CampusKey, string[]>();
  for (const id of ids) {
    const c = byId.get(id);
    if (!c) continue;
    const list = byCampus.get(c.campus) ?? [];
    list.push(id);
    byCampus.set(c.campus, list);
  }
  const out: string[] = [];
  for (const campus of CAMPUS_ORDER) {
    const list = byCampus.get(campus) ?? [];
    out.push(...list.slice(-Math.max(1, quota[campus] ?? 1)));
  }
  return out;
}

/** 左侧列表：校区 → 建筑类别 → 点位 */
export function groupCatalog(catalog: PatrolSelectablePoint[]): CampusGroup[] {
  const groups: CampusGroup[] = [];
  for (const campus of CAMPUS_ORDER) {
    const arr = catalog.filter((c) => c.campus === campus);
    if (arr.length === 0) continue;
    const classes: CampusGroup['classes'] = [];
    for (const classId of CLASS_ORDER) {
      const pts = arr
        .filter((c) => c.classId === classId)
        .sort((a, b) => a.distFromDepotM - b.distFromDepotM || a.name.localeCompare(b.name));
      if (pts.length === 0) continue;
      classes.push({ classId, classLabel: pts[0].classLabel, points: pts });
    }
    groups.push({
      campus,
      campusName: arr[0].campusName,
      total: arr.length,
      classes,
    });
  }
  return groups;
}
