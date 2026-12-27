/**
 * 调度面板的数据装载：只取「路网 + 巡检点 + 出发点 + 车队参数」
 *
 * 刻意不复用 loadPatrolDataset —— 那个会连建筑、绿化、路面一起拉（几 MB 的 JSON），
 * 而调度内核一条几何数据都用不上。后端面板要能秒开、能单独开在另一个窗口，
 * 所以这里只拉 4 个几百 KB 的文件。
 */

import { buildPatrolCatalog, type DepotInfo } from './catalog';
import type { CampusGraph, CampusKey, PatrolCandidate, PatrolConfig, PatrolSelectablePoint } from './types';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

const CAMPUS_KEYS: CampusKey[] = ['north', 'south', 'east'];
export const CAMPUS_NAMES: Record<CampusKey, string> = {
  north: '北校园',
  south: '南校园',
  east: '东校园',
};

interface RawConfig {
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

interface RawPointClass {
  id: string;
  name: string;
  campus: string;
  class: string;
  classLabel: string;
  patrolPoint?: {
    node: string;
    graphNode?: string | null;
    marker: [number, number];
    active: boolean;
    pointName?: string | null;
    insideBuilding?: string | null;
    depthM?: number;
    reachable?: boolean;
  };
}

interface RawDepot {
  id: string;
  campus: string;
  node: string;
  order?: number;
}

export interface OpsDataset {
  graphs: Record<CampusKey, CampusGraph>;
  /** 60 个可达候选点（调度内核的事件源） */
  points: PatrolSelectablePoint[];
  depots: Record<CampusKey, DepotInfo[]>;
  speedMps: number;
  serviceS: number;
  config: PatrolConfig;
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`加载失败 ${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const normalizeConfig = (raw: RawConfig): PatrolConfig => ({
  fleet: {
    kRobots: raw.fleet.k_robots,
    speedMps: raw.fleet.speed_mps,
    serviceTimeS: raw.fleet.service_time_s,
    returnToDepot: raw.fleet.return_to_depot,
    maxRouteTimeS: raw.fleet.max_route_time_s,
    kScenarios: raw.fleet.k_scenarios,
    infeasibleK: raw.fleet.infeasible_k,
  },
  depots: raw.depots,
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
});

export async function loadOpsDataset(signal?: AbortSignal): Promise<OpsDataset> {
  const [graphRaw, cfgRaw, clsRaw, depotRaw] = await Promise.all([
    fetchJson<{
      meta: {
        campuses: Record<
          CampusKey,
          { name: string; depot: string; nodes: CampusGraph['nodes']; edges: CampusGraph['edges']; poi_nodes: Record<string, [string, number]> }
        >;
      };
    }>(`${BASE}/data/campuses/graph.json`, signal),
    fetchJson<RawConfig>(`${BASE}/data/campuses/patrol.config.json`, signal),
    fetchJson<{ buildings: RawPointClass[] }>(`${BASE}/data/campuses/point_classes.json`, signal).catch(() => ({
      buildings: [] as RawPointClass[],
    })),
    fetchJson<{ depots: RawDepot[] }>(`${BASE}/data/campuses/depots_extra.json`, signal).catch(() => ({
      depots: [] as RawDepot[],
    })),
  ]);

  const config = normalizeConfig(cfgRaw);
  const graphs = {} as Record<CampusKey, CampusGraph>;
  for (const key of CAMPUS_KEYS) {
    const g = graphRaw.meta.campuses[key];
    graphs[key] = { depot: g.depot, nodes: g.nodes, edges: g.edges, poiNodes: g.poi_nodes ?? {} };
  }

  const depots = {} as Record<CampusKey, DepotInfo[]>;
  for (const key of CAMPUS_KEYS) {
    const name = CAMPUS_NAMES[key];
    const list = (depotRaw.depots ?? [])
      .filter((d) => d.campus === key)
      .sort((a, b) => (a.order ?? 1) - (b.order ?? 1))
      .map((d, i) => ({ id: d.id, node: d.node, label: i === 0 ? `${name}出发点` : `${name}二号出发点` }));
    if (list.length === 0) list.push({ id: 'D001', node: graphs[key].depot, label: `${name}出发点` });
    depots[key] = list;
  }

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

  const catalog = buildPatrolCatalog({ config, candidates, graphs, campusNames: CAMPUS_NAMES, openAtZero: true });

  return {
    graphs,
    points: catalog.filter((c) => c.reachable),
    depots,
    speedMps: config.fleet.speedMps,
    serviceS: config.fleet.serviceTimeS,
    config,
  };
}
