/**
 * 自实现链地址法哈希表（阶段十·功能二）
 *
 * 纯 TS、泛型、不碰 DOM/THREE；不使用任何内置字典容器，桶就是自己写的数组 + 单向链表。
 *
 * 设计要点：
 *   - 哈希：FNV-1a 32 位（按 UTF-16 码元逐个异或，再乘 0x01000193 取无符号 32 位）。
 *   - 桶数组容量恒为 2 的幂（初始 16），桶下标 = hash & (capacity - 1)。
 *   - 冲突处理：拉链（每个桶一条单向链表，节点存 hash、key、value、next；新节点接链尾保持插入顺序）。
 *   - 负载因子 = size / capacity；set 新键前若 (size + 1) / capacity > maxLoadFactor 则容量翻倍，
 *     按「旧桶下标从小到大、链内从头到尾」顺序把节点重新尾接到新桶。
 *   - delete 不收缩容量；clear 回到初始容量并清零扩容计数。
 *   - 确定性：不使用随机数与系统时钟，同一插入序列两次建表结果完全相同。
 */

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const MAX_CAPACITY = 1 << 26;

export interface HashStats {
  size: number;
  capacity: number;
  maxLoadFactor: number;
  loadFactor: number;
  /** 非空桶数 */
  usedBuckets: number;
  /** 同桶里除第一个以外的键数 = size − usedBuckets */
  collisions: number;
  maxChainLength: number;
  /** 成功查找平均比较次数 = Σ 链长×(链长+1)/2 ÷ size；size 为 0 时记 0 */
  avgProbe: number;
  /** 扩容次数 */
  resizes: number;
}

export interface ChainHashMapOptions {
  /** 初始容量（必须是 2 的幂，1 ~ 2^26），默认 16 */
  initialCapacity?: number;
  /** 负载因子上限（> 0 且 ≤ 1），默认 0.75 */
  maxLoadFactor?: number;
}

interface HashNode<K extends string, V> {
  hash: number;
  key: K;
  value: V;
  next: HashNode<K, V> | null;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && (n & (n - 1)) === 0;
}

function makeBuckets<K extends string, V>(capacity: number): Array<HashNode<K, V> | null> {
  const buckets: Array<HashNode<K, V> | null> = [];
  buckets.length = capacity;
  buckets.fill(null);
  return buckets;
}

export class ChainHashMap<K extends string, V> {
  /** FNV-1a 32 位：对 key 的每个 UTF-16 码元逐个异或再乘素数 */
  static hash(key: string): number {
    let h = FNV_OFFSET_BASIS;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, FNV_PRIME) >>> 0;
    }
    return h >>> 0;
  }

  private readonly initialCapacity: number;
  private readonly maxLoad: number;
  private buckets: Array<HashNode<K, V> | null>;
  private count = 0;
  private resizeCount = 0;

  constructor(opts: ChainHashMapOptions = {}) {
    const initialCapacity = opts.initialCapacity ?? 16;
    const maxLoadFactor = opts.maxLoadFactor ?? 0.75;
    if (!isPowerOfTwo(initialCapacity) || initialCapacity < 1 || initialCapacity > MAX_CAPACITY) {
      throw new RangeError(
        `initialCapacity 必须是 1 ~ ${MAX_CAPACITY} 之间的 2 的幂，收到 ${String(initialCapacity)}`,
      );
    }
    if (!(typeof maxLoadFactor === 'number') || !Number.isFinite(maxLoadFactor) || maxLoadFactor <= 0 || maxLoadFactor > 1) {
      throw new RangeError(`maxLoadFactor 必须 > 0 且 ≤ 1，收到 ${String(maxLoadFactor)}`);
    }
    // 容量上限是 MAX_CAPACITY（2^26），负载因子上限低于 1 / MAX_CAPACITY 时
    // 即使容量翻到最大也满足不了该上限，必须提前拒绝
    const minMaxLoadFactor = 1 / MAX_CAPACITY;
    if (maxLoadFactor < minMaxLoadFactor) {
      throw new RangeError(
        `maxLoadFactor 必须 ≥ 1 / ${MAX_CAPACITY}（约 ${minMaxLoadFactor.toExponential(2)}），否则容量到上限仍无法满足负载因子上限，收到 ${String(maxLoadFactor)}`,
      );
    }
    this.initialCapacity = initialCapacity;
    this.maxLoad = maxLoadFactor;
    this.buckets = makeBuckets<K, V>(initialCapacity);
  }

  get size(): number {
    return this.count;
  }

  get capacity(): number {
    return this.buckets.length;
  }

  get maxLoadFactor(): number {
    return this.maxLoad;
  }

  get loadFactor(): number {
    return this.count / this.buckets.length;
  }

  has(key: K): boolean {
    return this.findNode(key) !== null;
  }

  get(key: K): V | undefined {
    const node = this.findNode(key);
    return node ? node.value : undefined;
  }

  /** 键已存在只替换值（位置、size 都不变）；不存在则尾接进桶链 */
  set(key: K, value: V): this {
    const hash = ChainHashMap.hash(key);
    const index = hash & (this.buckets.length - 1);
    let cur = this.buckets[index];
    while (cur) {
      if (cur.hash === hash && cur.key === key) {
        cur.value = value;
        return this;
      }
      cur = cur.next;
    }
    while ((this.count + 1) / this.buckets.length > this.maxLoad) {
      if (this.buckets.length >= MAX_CAPACITY) {
        throw new RangeError(
          `容量已达上限 ${MAX_CAPACITY}，仍无法满足 maxLoadFactor=${this.maxLoad}（size=${this.count}）`,
        );
      }
      this.resize(this.buckets.length * 2);
    }
    const newIndex = hash & (this.buckets.length - 1);
    const node: HashNode<K, V> = { hash, key, value, next: null };
    const head = this.buckets[newIndex];
    if (!head) {
      this.buckets[newIndex] = node;
    } else {
      let tail = head;
      while (tail.next) tail = tail.next;
      tail.next = node;
    }
    this.count++;
    return this;
  }

  delete(key: K): boolean {
    const hash = ChainHashMap.hash(key);
    const index = hash & (this.buckets.length - 1);
    let prev: HashNode<K, V> | null = null;
    let cur = this.buckets[index];
    while (cur) {
      if (cur.hash === hash && cur.key === key) {
        if (prev) prev.next = cur.next;
        else this.buckets[index] = cur.next;
        cur.next = null;
        this.count--;
        return true;
      }
      prev = cur;
      cur = cur.next;
    }
    return false;
  }

  clear(): void {
    this.buckets = makeBuckets<K, V>(this.initialCapacity);
    this.count = 0;
    this.resizeCount = 0;
  }

  /** 顺序 = 桶下标从小到大、链内插入顺序 */
  forEach(cb: (value: V, key: K) => void): void {
    for (let i = 0; i < this.buckets.length; i++) {
      let cur = this.buckets[i];
      while (cur) {
        cb(cur.value, cur.key);
        cur = cur.next;
      }
    }
  }

  entries(): Array<[K, V]> {
    const out: Array<[K, V]> = [];
    this.forEach((value, key) => {
      out.push([key, value]);
    });
    return out;
  }

  stats(): HashStats {
    let usedBuckets = 0;
    let maxChainLength = 0;
    let probeSum = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      let len = 0;
      let cur = this.buckets[i];
      while (cur) {
        len++;
        cur = cur.next;
      }
      if (len > 0) {
        usedBuckets++;
        if (len > maxChainLength) maxChainLength = len;
        probeSum += (len * (len + 1)) / 2;
      }
    }
    const size = this.count;
    return {
      size,
      capacity: this.buckets.length,
      maxLoadFactor: this.maxLoad,
      loadFactor: size / this.buckets.length,
      usedBuckets,
      collisions: size - usedBuckets,
      maxChainLength,
      avgProbe: size > 0 ? probeSum / size : 0,
      resizes: this.resizeCount,
    };
  }

  /** 违反任一条不变量就抛 Error 并说明是哪一条 */
  checkInvariants(): void {
    const capacity = this.buckets.length;
    if (!isPowerOfTwo(capacity)) {
      throw new Error(`不变量④违反：capacity=${capacity} 不是 2 的幂`);
    }
    let total = 0;
    for (let b = 0; b < capacity; b++) {
      const chainKeys: K[] = [];
      let cur = this.buckets[b];
      while (cur) {
        total++;
        const expected = cur.hash & (capacity - 1);
        if (expected !== b) {
          throw new Error(
            `不变量②违反：键 ${cur.key} 的 hash=${cur.hash} 应在桶 ${expected}，实际挂在桶 ${b}`,
          );
        }
        for (let i = 0; i < chainKeys.length; i++) {
          if (chainKeys[i] === cur.key) {
            throw new Error(`不变量③违反：桶 ${b} 内出现重复键 ${cur.key}`);
          }
        }
        chainKeys.push(cur.key);
        cur = cur.next;
      }
    }
    if (total !== this.count) {
      throw new Error(`不变量①违反：size=${this.count}，实际链上节点数=${total}`);
    }
    if (this.count > 0 && this.count / capacity > this.maxLoad) {
      throw new Error(
        `不变量⑤违反：size=${this.count} / capacity=${capacity} = ${this.count / capacity} > maxLoadFactor=${this.maxLoad}`,
      );
    }
  }

  private findNode(key: K): HashNode<K, V> | null {
    const hash = ChainHashMap.hash(key);
    const index = hash & (this.buckets.length - 1);
    let cur = this.buckets[index];
    while (cur) {
      if (cur.hash === hash && cur.key === key) return cur;
      cur = cur.next;
    }
    return null;
  }

  /** 容量翻倍，按「旧桶下标从小到大、链内从头到尾」顺序把节点尾接到新桶 */
  private resize(nextCapacity: number): void {
    const oldBuckets = this.buckets;
    const next = makeBuckets<K, V>(nextCapacity);
    for (let i = 0; i < oldBuckets.length; i++) {
      let cur = oldBuckets[i];
      while (cur) {
        const nextNode = cur.next;
        cur.next = null;
        const idx = cur.hash & (nextCapacity - 1);
        const head = next[idx];
        if (!head) {
          next[idx] = cur;
        } else {
          let tail = head;
          while (tail.next) tail = tail.next;
          tail.next = cur;
        }
        cur = nextNode;
      }
    }
    this.buckets = next;
    this.resizeCount++;
  }
}
