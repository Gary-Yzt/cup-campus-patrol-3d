/**
 * 最短路内核（阶段四前置优化）
 *
 * 原来的写法每次调用都做三件浪费的事：
 *   1. 重建邻接表（O(V+E) 次 Map 分配）
 *   2. 用「遍历整个 dist Map 找最小」选点（O(V²)），不是堆
 *   3. 目标点已经确定下来也不退出，一路把全图跑完
 *
 * 这里对应改三处：
 *   1. 邻接表 + 节点坐标按图对象缓存（WeakMap，图被回收时自动释放）
 *   2. 二叉堆（惰性删除）替代线性扫描，O((V+E) log V)
 *   3. 给定 target 时，target 一出堆就停
 *
 * 额外一层「源点最短路树」缓存：插入试算会反复从同一个出发点/当前点查询
 * 十几个目标，一次跑完的树能直接复用；只跑到一半的树按 settled 集合判断
 * 覆盖范围，不够就重跑再合并。缓存按图分桶、上限 MAX_TREES 条（FIFO 淘汰），
 * 避免 60 个点全当源点时无界增长。
 *
 * 缓存键：WeakMap 以图对象身份为键（换图自动换缓存）；同一张图上的封路配置
 * （edges 的 blocked 标记）则靠 GraphIndex.blockKey 签名失效 —— 配置一变就重建
 * 邻接表与源点树，不让旧缓存残留。封路标记来自 blocked_routes.json v2，
 * 运行时可读、可配置，代码里没有硬编码的边清单。
 */

import type { CampusGraph } from './types';

interface Edge {
  to: string;
  w: number;
}

/** 一条「以某个源点为根」的最短路结果 */
interface SourceTree {
  dist: Map<string, number>;
  prev: Map<string, string | null>;
  /** 已确定最短距离（出堆）的节点集合 */
  settled: Set<string>;
  /** true = 队列跑空，全图可达性已算完；false = 因命中目标提前退出 */
  complete: boolean;
}

interface GraphIndex {
  adj: Map<string, Edge[]>;
  /** 节点 id → [x, z]，供折线构造复用 */
  coord: Map<string, [number, number]>;
  trees: Map<string, SourceTree>;
  /** 建表时的封路配置签名；配置变化后据此重建邻接表并清空源点树，避免旧缓存残留 */
  blockKey: string;
}

/** 每个校区最多缓存多少棵源点树（一次求解最多用到「犬出发点 + 当前停靠点」几十个） */
const MAX_TREES = 64;

const indexCache = new WeakMap<CampusGraph, GraphIndex>();

const stats = { queries: 0, expansions: 0, cacheHits: 0 };

/** 二叉最小堆：惰性删除（同一节点可能被多次 push，出堆时靠 settled 去重） */
class MinHeap {
  private ids: string[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: string, key: number): void {
    this.ids.push(id);
    this.keys.push(key);
    let i = this.ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      this.swap(i, p);
      i = p;
    }
  }

  pop(): { id: string; key: number } | null {
    const n = this.ids.length;
    if (n === 0) return null;
    const id = this.ids[0];
    const key = this.keys[0];
    const lastId = this.ids.pop();
    const lastKey = this.keys.pop();
    if (n > 1 && lastId !== undefined && lastKey !== undefined) {
      this.ids[0] = lastId;
      this.keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < this.ids.length && this.keys[l] < this.keys[m]) m = l;
        if (r < this.ids.length && this.keys[r] < this.keys[m]) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return { id, key };
  }

  private swap(a: number, b: number): void {
    const ti = this.ids[a];
    this.ids[a] = this.ids[b];
    this.ids[b] = ti;
    const tk = this.keys[a];
    this.keys[a] = this.keys[b];
    this.keys[b] = tk;
  }
}

/**
 * 封路配置签名：所有 blocked 边的无向键排序拼接。
 * 配置（graph.edges 上的 blocked 标记）一变，签名就变 —— indexOf 据此重建，
 * 不会让旧邻接表/源点树残留。键数量很少（当前 25 段），每次构建开销可忽略。
 */
function blockedKey(graph: CampusGraph): string {
  const keys: string[] = [];
  for (const e of graph.edges) {
    if (!e.blocked) continue;
    keys.push(e.from <= e.to ? `${e.from}|${e.to}` : `${e.to}|${e.from}`);
  }
  keys.sort();
  return keys.join(';');
}

function indexOf(graph: CampusGraph): GraphIndex {
  const key = blockedKey(graph);
  let idx = indexCache.get(graph);
  // 签名一致才复用；封路配置变化 → 邻接表 + 源点树整体重建（缓存失效）
  if (idx && idx.blockKey === key) return idx;

  const adj = new Map<string, Edge[]>();
  const coord = new Map<string, [number, number]>();
  for (const n of graph.nodes) {
    adj.set(n.id, []);
    coord.set(n.id, [n.x, n.z]);
  }
  for (const e of graph.edges) {
    // 被封边在建邻接表时就被排除（不是在某个调用点临时过滤）：
    // 调度台 kernel 与控制台 routes 都经此同一份邻接表，天然遵守同一份封路配置。
    if (e.blocked) continue;
    const a = adj.get(e.from);
    const b = adj.get(e.to);
    // 端点缺失的边直接丢弃，避免后面把不存在节点推进堆
    if (!a || !b) continue;
    a.push({ to: e.to, w: e.length });
    b.push({ to: e.from, w: e.length });
  }

  idx = { adj, coord, trees: new Map(), blockKey: key };
  indexCache.set(graph, idx);
  return idx;
}

/** 节点坐标表（同一张图共用一份，折线构造直接取） */
export function nodeCoords(graph: CampusGraph): Map<string, [number, number]> {
  return indexOf(graph).coord;
}

/** 从 source 跑 Dijkstra；给了 target 就命中即停 */
function runDijkstra(graph: CampusGraph, source: string, target?: string): SourceTree {
  const { adj } = indexOf(graph);
  const dist = new Map<string, number>();
  const prev = new Map<string, string | null>();
  const settled = new Set<string>();
  const heap = new MinHeap();

  dist.set(source, 0);
  prev.set(source, null);
  heap.push(source, 0);

  // 命中目标就停，但「停」不等于「跑完」：target 的邻边还没松弛，
  // 它后面可能还有没发现的节点。所以必须显式记下是否提前退出，
  // 不能用 heap.size === 0 判断（直线图上会误判成全图已完成）。
  let earlyExit = false;

  while (heap.size > 0) {
    const top = heap.pop();
    if (!top) break;
    const u = top.id;
    // 惰性删除：同一节点被更短路径重复入堆，旧条目跳过
    if (settled.has(u)) continue;
    const du = dist.get(u);
    if (du === undefined || top.key > du) continue;
    settled.add(u);
    stats.expansions++;
    if (target !== undefined && u === target) {
      earlyExit = true;
      break;
    }

    const list = adj.get(u);
    if (!list) continue;
    for (const e of list) {
      if (settled.has(e.to)) continue;
      const nd = du + e.w;
      const old = dist.get(e.to);
      if (old === undefined || nd < old) {
        dist.set(e.to, nd);
        prev.set(e.to, u);
        heap.push(e.to, nd);
      }
    }
  }

  return { dist, prev, settled, complete: !earlyExit };
}

/** 把新算出的树并进旧树：已确定过的距离只会更早确定，取更小值即可 */
function mergeTree(into: SourceTree, from: SourceTree): void {
  for (const [id, d] of from.dist) {
    const old = into.dist.get(id);
    if (old === undefined || d < old) {
      into.dist.set(id, d);
      into.prev.set(id, from.prev.get(id) ?? null);
    }
  }
  for (const id of from.settled) into.settled.add(id);
  into.complete = into.complete || from.complete;
}

/** 取（或算出）以 source 为根的树；target 为空表示要全图距离 */
function treeOf(graph: CampusGraph, source: string, target?: string): SourceTree {
  stats.queries++;
  const idx = indexOf(graph);
  const cached = idx.trees.get(source);
  // 只有「跑完整张图」或「目标确实已确定最短距离」才能直接复用；
  // 半截树（提前退出过的）拿来做全图查询会漏节点。
  if (cached && (cached.complete || (target !== undefined && cached.settled.has(target)))) {
    stats.cacheHits++;
    return cached;
  }

  const fresh = runDijkstra(graph, source, target);
  if (!cached) {
    idx.trees.set(source, fresh);
    if (idx.trees.size > MAX_TREES) {
      const oldest = idx.trees.keys().next();
      if (!oldest.done) idx.trees.delete(oldest.value);
    }
    return fresh;
  }
  mergeTree(cached, fresh);
  return cached;
}

/**
 * 最短路径节点序列（含首尾）；同一节点返回单点；不可达返回 null。
 * 命中缓存时不再重跑 Dijkstra。
 */
export function shortestPathBetween(
  graph: CampusGraph,
  from: string,
  to: string,
): { nodes: string[]; length: number } | null {
  if (from === to) return { nodes: [from], length: 0 };
  const tree = treeOf(graph, from, to);
  const length = tree.dist.get(to);
  if (length === undefined || !tree.settled.has(to)) return null;

  const nodes: string[] = [to];
  let cur = to;
  // 防御：prev 链异常时不要死循环（正常情况最多 V 步）
  for (let guard = 0; guard <= graph.nodes.length; guard++) {
    if (cur === from) {
      nodes.reverse();
      return { nodes, length };
    }
    const p = tree.prev.get(cur);
    if (p === undefined || p === null) return null;
    nodes.push(p);
    cur = p;
  }
  return null;
}

/** 源点到全图各节点的最短距离（不可达节点不出现在表里） */
export function distancesFrom(graph: CampusGraph, source: string): Map<string, number> {
  return new Map(treeOf(graph, source).dist);
}

/** 两个节点间是否连通（不构造路径，命中即停） */
export function isReachable(graph: CampusGraph, from: string, to: string): boolean {
  return shortestPathBetween(graph, from, to) !== null;
}

/** 性能计数：查询次数 / 出堆扩展次数 / 缓存命中次数 */
export function pathStats(): { queries: number; expansions: number; cacheHits: number } {
  return { ...stats };
}

export function resetPathStats(): void {
  stats.queries = 0;
  stats.expansions = 0;
  stats.cacheHits = 0;
}
