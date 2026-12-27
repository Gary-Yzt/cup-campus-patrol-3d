/**
 * 事件去重：同一巡检点、同一类事件、同一时间窗内只保留一条任务
 *
 * 做法是最省的一种「哈希 + 时间桶」：
 *   key = fnv1a(`${pointId}|${kind}|${floor(t / windowS)}`)
 * 桶边界会把跨桶的一次事件拆成两条，这是已知的近似代价；
 * 300 s 窗口下最多多出 1 条重复，对演示无影响，但换来 O(1) 判定与零内存增长。
 *
 * 命中后不新建任务，只在已有任务上累加 dupCount（面板显示「×3」），
 * 并在调度日志里记一条 dedup，方便课堂演示「去重生效」。
 */

/** FNV-1a 32 位：短字符串上够散，实现只有三行 */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface DedupHit {
  taskId: string;
  hashKey: string;
}

export class DedupWindow {
  /** hashKey → { taskId, atS } */
  private map = new Map<string, { taskId: string; atS: number }>();
  private readonly windowS: number;

  // 注意：不用 TS 参数属性（`constructor(private x)`），
  // node --experimental-strip-types 的 strip-only 模式不支持，node 测试会直接报错。
  constructor(windowS = 300) {
    this.windowS = windowS;
  }

  /** 生成窗口内的去重键 */
  keyOf(pointId: string, kind: string, atS: number): string {
    const bucket = Math.floor(atS / Math.max(1, this.windowS));
    return `${pointId}|${kind}|${bucket}|${fnv1a(pointId + kind) % 997}`;
  }

  /** 命中则返回已有任务；未命中返回 null */
  hit(key: string): DedupHit | null {
    const row = this.map.get(key);
    return row ? { taskId: row.taskId, hashKey: key } : null;
  }

  remember(key: string, taskId: string, atS: number): void {
    this.map.set(key, { taskId, atS });
  }

  /** 清掉早已过期（超出两个窗口）的记录，防止长时间运行内存增长 */
  prune(atS: number): number {
    let removed = 0;
    const horizon = atS - this.windowS * 2;
    for (const [k, v] of this.map) {
      if (v.atS < horizon) {
        this.map.delete(k);
        removed++;
      }
    }
    return removed;
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}
