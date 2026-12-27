/**
 * 坐标索引树（阶段九·段1）
 *
 * 用自实现 AVL（lib/patrol/avl.ts）按节点 x 坐标建一维索引：
 *   - 索引里存节点坐标 + 排除封路后的邻接边（通行关系与通行代价只读视图）；
 *   - 范围查询先用 AVL 区间查询取 x ∈ [cx-r, cx+r] 的候选，再按真实欧氏距离过滤；
 *   - 最近邻按 x 邻域倍增扩展，正确性优先，结果口径与暴力全扫一致。
 *
 * 与 router.ts 的分工：
 *   router.ts 仍是最短路唯一内核（邻接表缓存 + 二叉堆 Dijkstra），本文件一行不改它；
 *   这里只做空间查询与只读邻接视图，不参与寻路计算。邻接表构建口径严格对齐
 *   router.ts 的 indexOf：跳过 blocked 边、端点缺失的边直接丢弃、无向双向推入。
 *
 * 失效约定：封路集合（graph.edges[].blocked）变化后，索引里的 edges 会过期，
 * 需要重新调用 buildNodeIndex 重建；段2 再做轻量失效，本轮不做运行时自动失效。
 */

import { AvlTree } from './avl';
import type { CampusGraph } from './types';

export interface IndexedEdge {
  to: string;
  /** 边长（通行代价，米；与 graph.edges[].length 一致） */
  w: number;
}

export interface IndexedNode {
  id: string;
  x: number;
  z: number;
  /** 排除 blocked 边后的邻接表（与 router.ts 同口径） */
  edges: IndexedEdge[];
}

export interface NodeIndex {
  /** key = 节点 x 坐标；同一 x 的多个节点聚合在同一树节点内 */
  tree: AvlTree<number, IndexedNode>;
  byId: Map<string, IndexedNode>;
}

/** 以节点 x 坐标为 key 建 AVL 坐标索引（payload 含坐标与通行邻接边） */
export function buildNodeIndex(graph: CampusGraph): NodeIndex {
  const adj = new Map<string, IndexedEdge[]>();
  for (const n of graph.nodes) adj.set(n.id, []);
  for (const e of graph.edges) {
    // 与 router.ts 的邻接表同一口径：被封边在建表时排除；
    // 端点缺失的边直接丢弃，避免索引里出现不存在的目标节点。
    if (e.blocked) continue;
    const a = adj.get(e.from);
    const b = adj.get(e.to);
    if (!a || !b) continue;
    a.push({ to: e.to, w: e.length });
    b.push({ to: e.from, w: e.length });
  }

  const tree = new AvlTree<number, IndexedNode>((a, b) => a - b);
  const byId = new Map<string, IndexedNode>();
  for (const n of graph.nodes) {
    const payload: IndexedNode = {
      id: n.id,
      x: n.x,
      z: n.z,
      edges: adj.get(n.id) ?? [],
    };
    byId.set(n.id, payload);
    tree.insert(n.x, payload);
  }
  return { tree, byId };
}

/**
 * 圆内节点查询：先 AVL 区间取 x∈[cx-r, cx+r] 候选，再按欧氏距离 ≤ r 过滤。
 * 结果与暴力全扫完全一致（同一距离公式与闭区间判断）；按 x 升序返回。
 */
export function nodesWithin(
  index: NodeIndex,
  cx: number,
  cz: number,
  r: number,
): IndexedNode[] {
  const out: IndexedNode[] = [];
  if (!(r >= 0)) return out;
  index.tree.forEachInRange(cx - r, cx + r, (value) => {
    if (Math.hypot(value.x - cx, value.z - cz) <= r) out.push(value);
  });
  return out;
}

/**
 * 最近节点（正确性优先，距离相同时取 id 字典序更小者，保证与暴力口径一致）。
 *
 * 做法：从半径 r=1 m 起在 x 方向做 [x-r, x+r] 邻域查询；若当前最近点距离
 * bestDist ≤ r，则 x 带外任何点的欧氏距离都 > r ≥ bestDist，不可能更近，
 * 可直接返回；否则半径翻倍重查，直到条件满足。
 *
 * 复杂度：最坏 O(n)（极端稀疏分布下半径会扩到覆盖全树，且每轮重查区间）；
 * 常规分布下只需 O(log D) 轮扩展（D 为坐标跨度，实际通常 1~3 轮），
 * 每轮区间查询 O(log n + k)，故期望接近 O(log n + k)。
 */
export function nearestNode(
  index: NodeIndex,
  x: number,
  z: number,
): IndexedNode | null {
  if (index.tree.size === 0 || Number.isNaN(x) || Number.isNaN(z)) return null;
  let radius = 1;
  for (;;) {
    let best: IndexedNode | null = null;
    let bestDist = Infinity;
    index.tree.forEachInRange(x - radius, x + radius, (value) => {
      const d = Math.hypot(value.x - x, value.z - z);
      if (best === null || d < bestDist || (d === bestDist && value.id < best.id)) {
        best = value;
        bestDist = d;
      }
    });
    if (best !== null && bestDist <= radius) return best;
    if (radius === Infinity) return best;
    radius *= 2;
    if (!Number.isFinite(radius)) radius = Infinity;
  }
}

/** 按节点 id 取邻接边（未参与 blocked 边的只读视图）；未知 id 返回 undefined */
export function edgesOf(index: NodeIndex, id: string): IndexedEdge[] | undefined {
  return index.byId.get(id)?.edges;
}

/** 索引规模统计：节点数（value 总数）与 AVL 树高 */
export function indexStats(index: NodeIndex): { size: number; height: number } {
  return { size: index.tree.size, height: index.tree.height };
}
