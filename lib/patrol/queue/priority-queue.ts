/**
 * 四级优先队列的底座：二叉最小堆 + 任务索引
 *
 * 排序键（字典序，越小越先出队）：
 *   1. level       —— 0 应急 / 1 高 / 2 常规 / 3 低
 *   2. deadlineS   —— 同级别里快到期的先做（EDF：Earliest Deadline First）
 *   3. seq         —— 同级别同截止时间按到达顺序（FCFS），保证确定性
 *
 * 为什么不用「遍历数组找最小」：
 *   插单是高频操作，取出 O(n) 会让 60 个积压任务时每次派单都线性扫；
 *   堆把 push/pop 都压到 O(log n)，且天然支持「同级别按截止时间」的复合键。
 *
 * 删除与改级（aging 升级）用**惰性删除**：只在索引里删掉/改掉，
 * 堆里留一条墓碑，出堆时按「索引里还有没有这个 id、级别对不对」跳过。
 * 堆长度超过索引两倍时做一次重建，避免墓碑无限堆积。
 */

export interface QueueKey {
  level: number;
  deadlineS: number;
  seq: number;
}

export interface QueueEntry<T> extends QueueKey {
  id: string;
  value: T;
}

function cmp(a: QueueKey, b: QueueKey): number {
  if (a.level !== b.level) return a.level - b.level;
  if (a.deadlineS !== b.deadlineS) return a.deadlineS - b.deadlineS;
  return a.seq - b.seq;
}

export class TaskQueue<T extends { id: string }> {
  private heap: Array<QueueEntry<T>> = [];
  private index = new Map<string, QueueEntry<T>>();

  get size(): number {
    return this.index.size;
  }

  has(id: string): boolean {
    return this.index.has(id);
  }

  /** 入队；同 id 重复入队会覆盖（先移除旧键） */
  push(entry: QueueEntry<T>): void {
    if (this.index.has(entry.id)) this.remove(entry.id);
    this.index.set(entry.id, entry);
    this.heap.push(entry);
    this.siftUp(this.heap.length - 1);
  }

  /** 移除（惰性：堆里留墓碑） */
  remove(id: string): T | null {
    const hit = this.index.get(id);
    if (!hit) return null;
    this.index.delete(id);
    return hit.value;
  }

  /** 改级别（aging 用）：返回是否真的改动了 */
  rekey(id: string, key: QueueKey): boolean {
    const cur = this.index.get(id);
    if (!cur) return false;
    const next: QueueEntry<T> = { ...cur, ...key };
    this.index.set(id, next);
    this.heap.push(next);
    this.siftUp(this.heap.length - 1);
    this.maybeCompact();
    return true;
  }

  peek(): T | null {
    const top = this.popValid(false);
    if (top) {
      // 只是窥视：放回堆顶不动索引
      return top.value;
    }
    return null;
  }

  pop(): T | null {
    const top = this.popValid(true);
    return top ? top.value : null;
  }

  /** 取出满足谓词的最高优先级项（校区分派用） */
  popWhere(pred: (value: T) => boolean): T | null {
    if (this.index.size === 0) return null;
    // 队列规模 ≤ 几十，线性挑同级别首个满足条件者；挑中后按 id 移除
    const candidates = [...this.index.values()].filter((e) => pred(e.value));
    if (candidates.length === 0) return null;
    candidates.sort(cmp);
    const best = candidates[0];
    this.index.delete(best.id);
    return best.value;
  }

  toArray(): Array<QueueEntry<T>> {
    return [...this.index.values()].sort(cmp);
  }

  clear(): void {
    this.heap = [];
    this.index.clear();
  }

  /** 弹出真正有效（非墓碑）的堆顶 */
  private popValid(eject: boolean): QueueEntry<T> | null {
    while (this.heap.length > 0) {
      const top = this.heap[0];
      const live = this.index.get(top.id);
      const stale = !live || live.level !== top.level || live.deadlineS !== top.deadlineS || live.seq !== top.seq;
      if (stale) {
        this.popRoot();
        continue;
      }
      if (!eject) return top;
      this.popRoot();
      this.index.delete(top.id);
      return top;
    }
    return null;
  }

  private popRoot(): void {
    const last = this.heap.pop();
    if (!last || this.heap.length === 0) return;
    this.heap[0] = last;
    this.siftDown(0);
  }

  private siftUp(i: number): void {
    let k = i;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (cmp(this.heap[p], this.heap[k]) <= 0) break;
      [this.heap[p], this.heap[k]] = [this.heap[k], this.heap[p]];
      k = p;
    }
  }

  private siftDown(i: number): void {
    let k = i;
    const n = this.heap.length;
    for (;;) {
      const l = k * 2 + 1;
      const r = l + 1;
      let m = k;
      if (l < n && cmp(this.heap[l], this.heap[m]) < 0) m = l;
      if (r < n && cmp(this.heap[r], this.heap[m]) < 0) m = r;
      if (m === k) break;
      [this.heap[m], this.heap[k]] = [this.heap[k], this.heap[m]];
      k = m;
    }
  }

  /** 墓碑超过一半就重建 */
  private maybeCompact(): void {
    if (this.heap.length <= this.index.size * 2 + 32) return;
    this.heap = [...this.index.values()];
    for (let i = (this.heap.length >> 1) - 1; i >= 0; i--) this.siftDown(i);
  }
}
