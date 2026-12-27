/**
 * 调度日志：定长环形缓冲
 *
 * 为什么是环：调度内核每 tick 都可能写日志，长跑（几小时仿真）若不封顶，
 * 内存会一直涨；环缓冲把上限固定成 4096 条，写满覆盖最老的，
 * 而导出 JSONL 时按写入顺序（从最老到最新）输出，保证复算可读。
 */

export interface TraceRecord {
  seq: number;
  atS: number;
  kind: string;
  detail: string;
  [key: string]: unknown;
}

export class RingLog<T extends { seq: number }> {
  private buf: Array<T | undefined>;
  private head = 0;
  private count = 0;
  private nextSeq = 1;
  private readonly capacity: number;
  private readonly sink: ((rec: T) => void) | null;

  // 不用 TS 参数属性：strip-only 模式（node 跑 TS 测试）不支持
  constructor(capacity = 4096, sink?: (rec: T) => void) {
    this.capacity = capacity;
    this.sink = sink ?? null;
    this.buf = Array.from({ length: capacity }, () => undefined) as Array<T | undefined>;
  }

  get size(): number {
    return this.count;
  }

  /** 写入并返回分配到的序号 */
  push(rec: Omit<T, 'seq'> & { seq?: number }): number {
    const seq = this.nextSeq++;
    const item = { ...rec, seq } as T;
    this.buf[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
    this.count = Math.min(this.count + 1, this.capacity);
    if (this.sink) this.sink(item);
    return seq;
  }

  /** 从最老到最新 */
  toArray(): T[] {
    const out: T[] = [];
    const start = this.count === this.capacity ? this.head : 0;
    for (let i = 0; i < this.count; i++) {
      const item = this.buf[(start + i) % this.capacity];
      if (item) out.push(item);
    }
    return out;
  }

  /** 最近 n 条，最新在前（面板滚动区直接渲染） */
  latest(n: number): T[] {
    const all = this.toArray();
    return all.slice(Math.max(0, all.length - n)).reverse();
  }

  toJSONL(): string {
    return this.toArray()
      .map((r) => JSON.stringify(r))
      .join('\n');
  }

  clear(): void {
    this.buf = Array.from({ length: this.capacity }, () => undefined) as Array<T | undefined>;
    this.head = 0;
    this.count = 0;
    this.nextSeq = 1;
  }
}
