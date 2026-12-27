/**
 * 自实现二叉最大堆与原地堆排序（纯 TS，不碰 DOM / THREE，不借内置排序）
 *
 * 约定：compare(a, b) > 0 表示 a 更优先（应先出堆），< 0 表示 b 更优先，0 相等。
 * 调用方保证 compare 是全序（同分同序时结果才确定）。
 *
 * 实现要点：
 *   - MaxHeap.push：新元素放数组末尾，向上筛到父节点不比自己低为止；
 *   - MaxHeap.pop：取堆顶，把末元素补到堆顶向下筛；
 *   - heapSort：先把副本从最后一个非叶节点 (n>>1)-1 到根自底向上向下筛建堆，
 *     再循环 end 从 n-1 到 1 交换堆顶与 a[end]、对 [0, end) 的根向下筛；
 *     循环结束后数组低优先在前，整段反转后最高优先在前。
 *
 * 不读系统时钟、不用随机数、不持有全局可变状态，同输入同输出。
 */

export type HeapCompare<T> = (a: T, b: T) => number;

export class MaxHeap<T> {
  private readonly compare: HeapCompare<T>;
  private items: T[] = [];

  constructor(compare: HeapCompare<T>) {
    this.compare = compare;
  }

  get size(): number {
    return this.items.length;
  }

  push(value: T): void {
    this.items.push(value);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    const n = this.items.length;
    if (n === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop() as T;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.siftDown(this.items, 0, this.items.length);
    }
    return top;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  clear(): void {
    this.items = [];
  }

  /** 内部数组浅拷贝（堆序不保证有序） */
  toArray(): T[] {
    return this.items.slice();
  }

  private siftUp(index: number): void {
    let k = index;
    while (k > 0) {
      const parent = (k - 1) >> 1;
      if (this.compare(this.items[parent], this.items[k]) >= 0) break;
      const tmp = this.items[parent];
      this.items[parent] = this.items[k];
      this.items[k] = tmp;
      k = parent;
    }
  }

  private siftDown(arr: T[], start: number, size: number): void {
    siftDownArray(arr, start, size, this.compare);
  }
}

function siftDownArray<T>(arr: T[], start: number, size: number, compare: HeapCompare<T>): void {
  let k = start;
  for (;;) {
    const left = k * 2 + 1;
    const right = left + 1;
    let best = k;
    if (left < size && compare(arr[left], arr[best]) > 0) best = left;
    if (right < size && compare(arr[right], arr[best]) > 0) best = right;
    if (best === k) break;
    const tmp = arr[best];
    arr[best] = arr[k];
    arr[k] = tmp;
    k = best;
  }
}

export function heapSort<T>(items: readonly T[], compare: HeapCompare<T>): T[] {
  const a = items.slice();
  const n = a.length;
  for (let i = (n >> 1) - 1; i >= 0; i--) {
    siftDownArray(a, i, n, compare);
  }
  for (let end = n - 1; end > 0; end--) {
    const tmp = a[0];
    a[0] = a[end];
    a[end] = tmp;
    siftDownArray(a, 0, end, compare);
  }
  // 此时低优先在前，整段反转为最高优先在前
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const tmp = a[lo];
    a[lo] = a[hi];
    a[hi] = tmp;
    lo++;
    hi--;
  }
  return a;
}
