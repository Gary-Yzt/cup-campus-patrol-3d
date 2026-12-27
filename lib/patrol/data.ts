/**
 * 数据层：加载 data/campuses/ 七件套并做运行时装配
 * （fetch 与 lib/campus/streaming.ts 同风格，带 AbortSignal）
 */
import type {
  Building3d,
  CampusGraph,
  CampusKey,
  CampusMeta,
  PatrolCandidate,
  PatrolConfig,
  PatrolPointRuntime,
  PatrolSelectablePoint,
  PavedArea,
  RoadSeg,
  TreePoint,
  Venue3d,
} from './types';
import { buildPatrolCatalog, defaultSelection, resolvePatrolPoints, type DepotInfo } from './catalog';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

export interface PatrolDataset {
  campuses: CampusMeta[];
  buildings: Building3d[];
  venues: Venue3d[];
  trees: TreePoint[];
  roads: RoadSeg[];
  /** 面状铺装（广场/路口面），缺文件时为空数组 */
  pavedAreas: PavedArea[];
  /** 建筑分类 + 巡检点候选 */
  candidates: PatrolCandidate[];
  /** 控制台可选点位（60 个，含求解字段） */
  catalog: PatrolSelectablePoint[];
  /** 每校区的出发点（北校园 2 个：D001 / D002） */
  depots: Record<CampusKey, DepotInfo[]>;
  graphs: Record<CampusKey, CampusGraph>;
  config: PatrolConfig;
  points: PatrolPointRuntime[];
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`加载失败 ${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** 由 bbox（经纬度）算米制中心与外扩盒 */
function campusMeta(
  key: CampusKey,
  name: string,
  bbox: { lat_min: number; lat_max: number; lon_min: number; lon_max: number },
): CampusMeta {
  const LAT0 = 40.214964;
  const LON0 = 116.244574;
  const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
  const x0 = (bbox.lon_min - LON0) * KX;
  const x1 = (bbox.lon_max - LON0) * KX;
  const z1 = -(bbox.lat_min - LAT0) * 110540;
  const z0 = -(bbox.lat_max - LAT0) * 110540;
  return { key, name, center: [(x0 + x1) / 2, (z0 + z1) / 2], extent: [x0, z0, x1, z1] };
}

/** 原始 patrol.config.json 为 snake_case（Python 生成器产出），此处归一化为 TS 类型 */
interface RawPatrolConfig {
  fleet: {
    k_robots: number;
    speed_mps: number;
    service_time_s: number;
    return_to_depot: boolean;
    max_route_time_s: number;
    k_scenarios: number[];
    infeasible_k: number[];
  };
  depots: Record<string, { node: string; campus: string }>;
  patrol_points: Array<{
    id: string;
    campus: string;
    name: string;
    graph_node: string;
    snap_distance_m: number;
    dist_from_depot_m: number;
    tw_early_s: number;
    tw_late_s: number;
  }>;
}

function normalizeConfig(raw: RawPatrolConfig): PatrolConfig {
  return {
    fleet: {
      kRobots: raw.fleet.k_robots,
      speedMps: raw.fleet.speed_mps,
      serviceTimeS: raw.fleet.service_time_s,
      returnToDepot: raw.fleet.return_to_depot,
      maxRouteTimeS: raw.fleet.max_route_time_s,
      kScenarios: raw.fleet.k_scenarios,
      infeasibleK: raw.fleet.infeasible_k,
    },
    depots: Object.fromEntries(
      Object.entries(raw.depots).map(([k, v]) => [k, { node: v.node, campus: v.campus }]),
    ) as PatrolConfig['depots'],
    patrolPoints: raw.patrol_points.map((p) => ({
      id: p.id,
      campus: p.campus as CampusKey,
      name: p.name,
      graphNode: p.graph_node,
      snapDistanceM: p.snap_distance_m,
      distFromDepotM: p.dist_from_depot_m,
      twEarlyS: p.tw_early_s,
      twLateS: p.tw_late_s,
    })),
  };
}

/** point_classes.json 的原始结构（只取用到的字段） */
interface RawPointClass {
  id: string;
  name: string;
  campus: string;
  class: string;
  classLabel: string;
  patrolPoint: {
    node: string;
    /** 原算例巡检点实际停靠节点（仅 active 有） */
    graphNode?: string | null;
    marker: [number, number];
    active: boolean;
    pointName?: string | null;
    insideBuilding?: string | null;
    depthM?: number;
    reachable?: boolean;
  } | null;
}

/** depots_extra.json（北校园第二出发点） */
interface RawDepot {
  id: string;
  campus: string;
  node: string;
  name: string;
  order?: number;
}

export async function loadPatrolDataset(signal?: AbortSignal): Promise<PatrolDataset> {
  const [b3, v3, roadsRaw, pavedRaw, graphRaw, cfgRaw, crossRaw, clsRaw, depotRaw] = await Promise.all([
    fetchJson<{ buildings: Building3d[] }>(`${BASE}/data/campuses/buildings3d.json`, signal),
    fetchJson<{ venues: Venue3d[]; trees: TreePoint[] }>(`${BASE}/data/campuses/venues3d.json`, signal),
    fetchJson<{ roads: RoadSeg[]; meta: { campuses: Record<string, { name: string; bbox: object }> } }>(
      `${BASE}/data/campuses/roads.json`,
      signal,
    ),
    fetchJson<{ areas: PavedArea[] }>(`${BASE}/data/campuses/paved_areas.json`, signal).catch(() => ({
      areas: [] as PavedArea[],
    })),
    fetchJson<{
      meta: {
        campuses: Record<
          CampusKey,
          {
            name: string;
            depot: string;
            nodes: CampusGraph['nodes'];
            edges: CampusGraph['edges'];
            poi_nodes: Record<string, [string, number]>;
          }
        >;
      };
    }>(`${BASE}/data/campuses/graph.json`, signal),
    fetchJson<RawPatrolConfig>(`${BASE}/data/campuses/patrol.config.json`, signal),
    fetchJson<{ patrol_display: Array<Record<string, unknown>> }>(
      `${BASE}/data/campuses/crosscheck.json`,
      signal,
    ),
    fetchJson<{ buildings: RawPointClass[] }>(
      `${BASE}/data/campuses/point_classes.json`,
      signal,
    ).catch(() => ({ buildings: [] as RawPointClass[] })),
    fetchJson<{ depots: RawDepot[] }>(`${BASE}/data/campuses/depots_extra.json`, signal).catch(() => ({
      depots: [] as RawDepot[],
    })),
  ]);
  const config = normalizeConfig(cfgRaw);

  const campuses: CampusMeta[] = (['north', 'south', 'east'] as CampusKey[]).map((key) =>
    campusMeta(key, roadsRaw.meta.campuses[key]?.name ?? key, roadsRaw.meta.campuses[key]?.bbox as never),
  );

  const graphs = {} as Record<CampusKey, CampusGraph>;
  for (const key of ['north', 'south', 'east'] as CampusKey[]) {
    const g = graphRaw.meta.campuses[key];
    graphs[key] = { depot: g.depot, nodes: g.nodes, edges: g.edges, poiNodes: g.poi_nodes ?? {} };
  }

  // 出发点：depots_extra.json 提供北校园第二出发点；缺失时回落到图里的 depot
  const campusNameByKey = new Map(campuses.map((c) => [c.key, c.name]));
  const depots = {} as Record<CampusKey, DepotInfo[]>;
  for (const key of ['north', 'south', 'east'] as CampusKey[]) {
    const name = campusNameByKey.get(key) ?? key;
    const list = (depotRaw.depots ?? [])
      .filter((d) => d.campus === key)
      .sort((a, b) => (a.order ?? 1) - (b.order ?? 1))
      .map((d, i) => ({
        id: d.id,
        node: d.node,
        label: i === 0 ? `${name}出发点` : `${name}二号出发点`,
      }));
    if (list.length === 0) {
      list.push({ id: 'D001', node: graphs[key].depot, label: `${name}出发点` });
    }
    depots[key] = list;
  }

  // 巡检点运行时装配：图节点坐标 + crosscheck 显示位
  const display = new Map<string, { display: [number, number]; building: string | null; offset: number }>();
  for (const r of crossRaw.patrol_display) {
    display.set(String(r.name), {
      display: r.display as [number, number],
      building: (r.geo_building as string) ?? null,
      offset: Number(r.offset_m ?? 0),
    });
  }
  // 建筑分类 → 巡检点候选（含醒目标记位置，已推到楼外）
  const candidates: PatrolCandidate[] = (clsRaw.buildings ?? []).flatMap((r) => {
    const pp = r.patrolPoint;
    if (!pp) return [];
    return [
      {
        id: r.id,
        name: r.name,
        campus: r.campus as CampusKey,
        classId: r.class,
        classLabel: r.classLabel,
        node: pp.node,
        graphNode: pp.graphNode ?? null,
        marker: pp.marker,
        active: pp.active,
        pointName: pp.pointName ?? null,
        insideBuilding: pp.insideBuilding ?? null,
        depthM: pp.depthM ?? 0,
        reachable: pp.reachable !== false,
      },
    ];
  });

  // 控制台点位目录：60 个候选补齐求解字段（graphNode / 时间窗 / 离出发点距离）
  const campusNames = Object.fromEntries(campuses.map((c) => [c.key, c.name])) as Record<
    CampusKey,
    string
  >;
  // 控制台口径：所有点开窗按 0 算（不等待）；离线算例仍用原始时间窗
  const catalog = buildPatrolCatalog({ config, candidates, graphs, campusNames, openAtZero: true });
  const resolved = resolvePatrolPoints(defaultSelection(catalog), catalog, graphs);
  if (resolved.problems.length > 0) {
    console.warn('[patrol] 点位装配问题:', resolved.problems);
  }
  // crosscheck 只保留「标牌挂在哪个建筑」的展示字段；停靠位置仍用路网节点
  const points: PatrolPointRuntime[] = resolved.points.map((p) => {
    const d = display.get(p.name);
    return {
      ...p,
      displayBuilding: d?.building ?? null,
      displayOffsetM: d?.offset ?? 0,
    };
  });

  return {
    campuses,
    buildings: b3.buildings,
    venues: v3.venues,
    trees: v3.trees,
    roads: roadsRaw.roads,
    pavedAreas: pavedRaw.areas ?? [],
    candidates,
    catalog,
    depots,
    graphs,
    config,
    points,
  };
}

/** 米制坐标 → Three.js 坐标（Y 向上） */
export function toThree(x: number, z: number, y = 0): [number, number, number] {
  return [x, y, z];
}
