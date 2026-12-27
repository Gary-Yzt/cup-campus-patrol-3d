/**
 * 子区域分配（阶段九·段3）：按 (x, z, id) 排序，把每个校区的巡检点按秩
 * 均分成互不重叠的连续片区，分给该校区的每一台犬。
 *
 * 纯函数 + 类型：不碰 DOM / THREE，不修改任何 graph 原对象。
 *
 * 为什么用顺序统计 AVL 树（而不是每次切分先 inOrder 全量展开再 slice）：
 *   投放 / 回收犬时整校区要「一刀重分」，若每次都全排序 / 全量展开是 O(n log n)；
 *   AVL 节点本来就维护了子树规模 size，追加 kth / rankOf / sliceByRank 后，
 *   按秩切 k 份只需 O(k log n + n)：每份按子树 size 剪枝直接取区间，不需要先展开整棵树。
 *   一棵树建一次（点位静态），之后无论投狗、收狗、重置还是切回开关都能复用。
 *
 * 切分语义：
 *   - 排序键 (x, z, id) 全序唯一；先 x 升序，再 z 升序，再 id 字典序（用 < >，跨平台确定）。
 *   - robotIds 去重后按数值升序；n 个点均分给 k 台犬：前 n % k 台各得 floor(n/k)+1 个，
 *     其余各得 floor(n/k) 个；每台犬的片区是排序后的一段连续秩区间 [fromRank, toRank)。
 *   - 所有片区互不重叠、并集恰好覆盖全部点；k > n 时后几只犬拿到空片区。
 */

import type { CampusKey } from './types';
import { AvlTree } from './avl';

export interface SubAreaPoint {
  id: string;
  name: string;
  x: number;
  z: number;
}

export interface SubAreaOrderKey {
  x: number;
  z: number;
  id: string;
}

export interface SubArea {
  campus: CampusKey;
  robotId: number;
  /** 该犬片区在排序序列中的起止秩（半开区间 [fromRank, toRank)） */
  fromRank: number;
  toRank: number;
  pointCount: number;
  pointIds: string[];
  pointNames: string[];
}

/** 全序比较：x 升序 → z 升序 → id 字典序（不用 localeCompare，保证跨平台确定） */
export function comparePointOrder(a: SubAreaOrderKey, b: SubAreaOrderKey): number {
  if (a.x !== b.x) return a.x < b.x ? -1 : 1;
  if (a.z !== b.z) return a.z < b.z ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * 按 (x, z, id) 唯一键建一棵顺序统计 AVL 树，value 为点位本体。
 * 键唯一，因此输入顺序不影响按秩取出的序列。
 */
export function buildSubAreaTree(
  points: SubAreaPoint[],
): AvlTree<SubAreaOrderKey, SubAreaPoint> {
  const tree = new AvlTree<SubAreaOrderKey, SubAreaPoint>(comparePointOrder);
  for (const pt of points) {
    tree.insert({ x: pt.x, z: pt.z, id: pt.id }, pt);
  }
  return tree;
}

/**
 * 按秩均分：robotIds 去重升序；n = tree.size，k = robotIds.length；
 * base = floor(n/k)，rem = n % k；前 rem 台犬各得 base+1 个，其余 base 个。
 * 每只犬都产出一条 SubArea（允许空片区）；片区连续、互不重叠、并集覆盖全部点。
 */
export function splitSubAreas(
  tree: AvlTree<SubAreaOrderKey, SubAreaPoint>,
  campus: CampusKey,
  robotIds: number[],
): SubArea[] {
  const ids = Array.from(new Set(robotIds)).sort((a, b) => a - b);
  if (ids.length === 0) return [];
  const n = tree.size;
  const k = ids.length;
  const base = Math.floor(n / k);
  const rem = n % k;
  const areas: SubArea[] = [];
  let cursor = 0;
  for (let i = 0; i < k; i++) {
    const count = base + (i < rem ? 1 : 0);
    const fromRank = cursor;
    const toRank = cursor + count;
    cursor = toRank;
    // 顺序统计按秩直接切片（子树 size 剪枝），不做全树中序展开
    const entries = tree.sliceByRank(fromRank, toRank);
    areas.push({
      campus,
      robotId: ids[i],
      fromRank,
      toRank,
      pointCount: toRank - fromRank,
      pointIds: entries.map((e) => e.value.id),
      pointNames: entries.map((e) => e.value.name),
    });
  }
  return areas;
}

/** 点位 id → 所属片区犬 id */
export function ownerMapOf(areas: SubArea[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const area of areas) {
    for (const id of area.pointIds) out.set(id, area.robotId);
  }
  return out;
}
