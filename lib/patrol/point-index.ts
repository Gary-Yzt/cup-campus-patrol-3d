/**
 * 点位直查表（阶段十·功能二）：巡检点编号 → 点位元数据
 *
 * 键是点位编号（裸 id，全局唯一）；点位名不唯一（如「体育馆」跨校区重名、
 * 「校医院」同校两处重名），所以不能按名字当键。
 *
 * 传感器类型与巡检频次：项目里原本没有这两项官方数据，按「类别事件库」机械派生，
 * 口径是「按类别事件库派生的项目配置」，不是官方台账。
 */

import type { CampusGraph, CampusKey, PatrolSelectablePoint } from './types';
import { ChainHashMap } from './hash-table';
import { classRate, templatesOf } from './queue/events';

/** 事件种类（kind）→ 检测手段；表里缺的 kind 映射到「综合巡检」 */
export const EVENT_KIND_SENSOR: Record<string, string> = {
  facility: '设备状态采集器',
  lighting: '光照传感器',
  access: '门禁读卡器',
  firelane: '视觉摄像头',
  fire: '烟感探测器',
  power: '智能电表',
  water: '漏水检测仪',
  lock: '门禁读卡器',
  noise: '声级计',
  gas: '可燃气体传感器',
  cold: '温度传感器',
  exhaust: '油烟传感器',
  hygiene: '视觉摄像头',
  crowd: '视觉摄像头',
  slip: '视觉摄像头',
  equipment: '视觉摄像头',
  rail: '视觉摄像头',
  medical: '紧急呼叫按钮',
  security: '视觉摄像头',
  visit: '门禁读卡器',
  archive: '门禁读卡器',
  meeting: '设备状态采集器',
  order: '视觉摄像头',
  generic: '综合巡检',
};

/** 未知事件种类的兜底检测手段 */
const FALLBACK_SENSOR = '综合巡检';

export interface PointMeta {
  id: string;
  name: string;
  buildingName: string;
  campus: CampusKey;
  campusName: string;
  classId: string;
  classLabel: string;
  active: boolean;
  reachable: boolean;
  graphNode: string;
  /** 停靠节点坐标（x 向东为正，z 向南为正，米） */
  x: number;
  z: number;
  marker: [number, number];
  distFromDepotM: number;
  twEarlyS: number;
  twLateS: number;
  releaseS: number;
  hasWindow: boolean;
  /** 传感器类型（按类别事件库派生，保持首次出现顺序并去重） */
  sensors: string[];
  /** 每点每小时事件率（按类别） */
  eventRatePerHour: number;
  /** 巡检频次（次/日，按事件率折算并保留两位小数） */
  inspectPerDay: number;
}

/** 该类别的事件模板 → 去重后的传感器类型列表（保持首次出现顺序） */
export function sensorsOfClass(classId: string): string[] {
  const out: string[] = [];
  for (const tpl of templatesOf(classId)) {
    const sensor = EVENT_KIND_SENSOR[tpl.kind] ?? FALLBACK_SENSOR;
    if (!out.includes(sensor)) out.push(sensor);
  }
  return out;
}

export function buildPointIndex(
  catalog: PatrolSelectablePoint[],
  graphs: Record<CampusKey, CampusGraph>,
): ChainHashMap<string, PointMeta> {
  const index = new ChainHashMap<string, PointMeta>();
  for (const c of catalog) {
    if (index.has(c.id)) {
      throw new Error(`点位编号重复：${c.id}（${c.campusName} ${c.name}）`);
    }
    const graph = graphs[c.campus];
    let node: CampusGraph['nodes'][number] | undefined;
    if (graph) {
      for (const n of graph.nodes) {
        if (n.id === c.graphNode) {
          node = n;
          break;
        }
      }
    }
    if (!node) {
      throw new Error(`点位 ${c.id}（${c.campusName} ${c.name}）的停靠节点 ${c.graphNode} 不在路网中`);
    }
    const eventRatePerHour = classRate(c.classId);
    index.set(c.id, {
      id: c.id,
      name: c.name,
      buildingName: c.buildingName,
      campus: c.campus,
      campusName: c.campusName,
      classId: c.classId,
      classLabel: c.classLabel,
      active: c.active,
      reachable: c.reachable,
      graphNode: c.graphNode,
      x: node.x,
      z: node.z,
      marker: [c.marker[0], c.marker[1]],
      distFromDepotM: c.distFromDepotM,
      twEarlyS: c.twEarlyS,
      twLateS: c.twLateS,
      releaseS: c.releaseS,
      hasWindow: c.hasWindow,
      sensors: sensorsOfClass(c.classId),
      eventRatePerHour,
      inspectPerDay: Math.round(eventRatePerHour * 24 * 100) / 100,
    });
  }
  return index;
}
