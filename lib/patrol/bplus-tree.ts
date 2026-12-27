/**
 * 自实现 B+ 树（阶段十·功能三）
 *
 * 纯 TS、泛型、不碰 DOM/THREE；节点就是本文件自己定义的对象与数组，
 * 不借内置 Map / Set 等字典结构当节点。
 *
 * 约定（教材标准 B+ 树，阶 m = 内部节点最多孩子数，m ≥ 4，默认 8）：
 *   - 叶子最多 m−1 个键；非根叶子至少 ceil((m−1)/2) 个键；根叶子 0..m−1。
 *   - 非根内部节点孩子数 ceil(m/2)..m，键数 = 孩子数 − 1；根内部节点孩子数 2..m。
 *   - 分隔键语义：左子树键 < 分隔键 ≤ 右子树键；每个分隔键等于它右边子树的最小键。
 *   - 插入：叶子溢出（m 个键）时左叶子留前 ceil(m/2) 个键，其余归右叶子（右叶子插进
 *     叶子链表、紧跟左叶子），右叶子首键拷贝上移当分隔键；内部节点溢出（m+1 个孩子、
 *     m 个键）时左节点留前 ceil((m+1)/2) 个孩子与相应少一个的键，第 ceil((m+1)/2)
 *     个键上移，其余归右节点；根分裂长出新根、高度加 1。
 *   - 删除：不足下限先看左兄弟，有富余就借一个；否则看右兄弟，有富余就借一个；
 *     都不行就与左兄弟（没有左兄弟就与右兄弟）合并。内部节点同理。根内部节点只剩
 *     1 个孩子时孩子当新根、高度减 1；根叶子空了就是空树。
 *   - 确定性：不使用随机数与系统时钟，同一串操作做两遍 entries() 与 stats() 完全相同。
 */

export type KeyCompare<K> = (a: K, b: K) => number;

export interface BPlusStats {
  size: number;
  height: number;
  order: number;
  /** 全部节点数（含根；空树 0） */
  nodeCount: number;
  leafCount: number;
  /** 各叶子键数之和 ÷ (leafCount × (order − 1))，空树记 0 */
  avgLeafFill: number;
  splits: number;
  merges: number;
  borrows: number;
}

interface LeafNode<K, V> {
  leaf: true;
  keys: K[];
  values: V[];
  next: LeafNode<K, V> | null;
}

interface InternalNode<K, V> {
  leaf: false;
  keys: K[];
  children: Array<InternalNode<K, V> | LeafNode<K, V>>;
}

type TreeNode<K, V> = InternalNode<K, V> | LeafNode<K, V>;

export class BPlusTree<K, V> {
  private readonly compareFn: KeyCompare<K>;
  private readonly orderValue: number;
  private readonly minLeafKeys: number;
  private readonly maxLeafKeys: number;
  private readonly minInternalChildren: number;
  private readonly maxChildren: number;

  private root: TreeNode<K, V> | null = null;
  private count = 0;
  private heightValue = 0;
  private splitCount = 0;
  private mergeCount = 0;
  private borrowCount = 0;

  constructor(opts: { order?: number; compare: KeyCompare<K> }) {
    if (!opts || typeof opts.compare !== 'function') {
      throw new TypeError('BPlusTree 构造需要 compare(a, b) 比较函数');
    }
    const order = opts.order ?? 8;
    if (!Number.isInteger(order) || order < 4) {
      throw new RangeError(`BPlusTree 阶 order 必须是大于等于 4 的整数，收到 ${String(order)}`);
    }
    this.compareFn = opts.compare;
    this.orderValue = order;
    this.minLeafKeys = Math.ceil((order - 1) / 2);
    this.maxLeafKeys = order - 1;
    this.minInternalChildren = Math.ceil(order / 2);
    this.maxChildren = order;
  }

  get size(): number {
    return this.count;
  }

  get height(): number {
    return this.heightValue;
  }

  get order(): number {
    return this.orderValue;
  }

  set(key: K, value: V): this {
    if (this.root === null) {
      this.root = { leaf: true, keys: [key], values: [value], next: null };
      this.count = 1;
      this.heightValue = 1;
      return this;
    }

    const path: Array<{ node: InternalNode<K, V>; index: number }> = [];
    let cur: TreeNode<K, V> = this.root;
    while (cur.leaf === false) {
      const idx = this.childIndexForSearch(cur, key);
      path.push({ node: cur, index: idx });
      cur = cur.children[idx];
    }

    const leaf = cur;
    const pos = this.lowerBoundLeaf(leaf.keys, key);
    if (pos < leaf.keys.length && this.compareFn(leaf.keys[pos], key) === 0) {
      leaf.values[pos] = value;
      return this;
    }
    leaf.keys.splice(pos, 0, key);
    leaf.values.splice(pos, 0, value);
    this.count++;

    if (leaf.keys.length <= this.maxLeafKeys) {
      this.repairPathMinKeys(path);
      return this;
    }

    // 叶子溢出：左留 ceil(m/2)，其余归右；右首键上移当分隔键
    const leftCount = Math.ceil(this.orderValue / 2);
    const rightKeys = leaf.keys.slice(leftCount);
    const rightValues = leaf.values.slice(leftCount);
    leaf.keys = leaf.keys.slice(0, leftCount);
    leaf.values = leaf.values.slice(0, leftCount);
    const rightLeaf: LeafNode<K, V> = { leaf: true, keys: rightKeys, values: rightValues, next: leaf.next };
    leaf.next = rightLeaf;
    this.splitCount++;

    let promotedKey = rightKeys[0];
    let newChild: TreeNode<K, V> = rightLeaf;
    let p = path.length - 1;
    while (p >= 0) {
      const entry = path[p];
      const parent = entry.node;
      const idx = entry.index;
      parent.keys.splice(idx, 0, promotedKey);
      parent.children.splice(idx + 1, 0, newChild);

      if (parent.children.length <= this.maxChildren) break;

      // 内部节点溢出：m+1 个孩子、m 个键
      const leftChildCount = Math.ceil((this.orderValue + 1) / 2);
      const midKeyIndex = leftChildCount - 1;
      const midKey = parent.keys[midKeyIndex];
      const leftKeys = parent.keys.slice(0, midKeyIndex);
      const rightKeysInner = parent.keys.slice(midKeyIndex + 1);
      const leftChildren = parent.children.slice(0, leftChildCount);
      const rightChildren = parent.children.slice(leftChildCount);
      parent.keys = leftKeys;
      parent.children = leftChildren;
      const rightInner: InternalNode<K, V> = { leaf: false, keys: rightKeysInner, children: rightChildren };
      this.splitCount++;
      promotedKey = midKey;
      newChild = rightInner;
      p--;
    }

    if (p < 0) {
      // 根分裂：长出新根，高度加 1
      this.root = { leaf: false, keys: [promotedKey], children: [this.root, newChild] };
      this.heightValue++;
    }
    this.repairPathMinKeys(path);
    return this;
  }

  get(key: K): V | undefined {
    const leaf = this.findLeaf(key);
    if (!leaf) return undefined;
    const pos = this.lowerBoundLeaf(leaf.keys, key);
    if (pos < leaf.keys.length && this.compareFn(leaf.keys[pos], key) === 0) return leaf.values[pos];
    return undefined;
  }

  has(key: K): boolean {
    const leaf = this.findLeaf(key);
    if (!leaf) return false;
    const pos = this.lowerBoundLeaf(leaf.keys, key);
    return pos < leaf.keys.length && this.compareFn(leaf.keys[pos], key) === 0;
  }

  delete(key: K): boolean {
    if (this.root === null) return false;
    const res = this.deleteFrom(this.root, key);
    if (!res.deleted) return false;
    this.root = res.node;
    if (this.root !== null && this.root.leaf === false && this.root.children.length === 1) {
      this.root = this.root.children[0];
      this.heightValue--;
    }
    return true;
  }

  clear(): void {
    this.root = null;
    this.count = 0;
    this.heightValue = 0;
    this.splitCount = 0;
    this.mergeCount = 0;
    this.borrowCount = 0;
  }

  first(): [K, V] | undefined {
    if (this.root === null) return undefined;
    let node: TreeNode<K, V> = this.root;
    while (node.leaf === false) node = node.children[0];
    if (node.keys.length === 0) return undefined;
    return [node.keys[0], node.values[0]];
  }

  last(): [K, V] | undefined {
    if (this.root === null) return undefined;
    let node: TreeNode<K, V> = this.root;
    while (node.leaf === false) node = node.children[node.children.length - 1];
    if (node.keys.length === 0) return undefined;
    const i = node.keys.length - 1;
    return [node.keys[i], node.values[i]];
  }

  range(lo: K, hi: K): Array<[K, V]> {
    const out: Array<[K, V]> = [];
    if (this.compareFn(lo, hi) > 0) return out;
    this.forEachFrom(lo, (key, value) => {
      if (this.compareFn(key, hi) > 0) return false;
      out.push([key, value]);
      return;
    });
    return out;
  }

  forEachFrom(start: K, cb: (key: K, value: V) => boolean | void): void {
    if (this.root === null) return;
    let node: TreeNode<K, V> = this.root;
    while (node.leaf === false) {
      node = node.children[this.childIndexForSearch(node, start)];
    }
    let leaf: LeafNode<K, V> | null = node;
    let startIndex = this.lowerBoundLeaf(leaf.keys, start);
    while (leaf !== null) {
      for (let i = startIndex; i < leaf.keys.length; i++) {
        if (cb(leaf.keys[i], leaf.values[i]) === false) return;
      }
      leaf = leaf.next;
      startIndex = 0;
    }
  }

  forEach(cb: (key: K, value: V) => void): void {
    if (this.root === null) return;
    let node: TreeNode<K, V> = this.root;
    while (node.leaf === false) node = node.children[0];
    let leaf: LeafNode<K, V> | null = node;
    while (leaf !== null) {
      for (let i = 0; i < leaf.keys.length; i++) cb(leaf.keys[i], leaf.values[i]);
      leaf = leaf.next;
    }
  }

  entries(): Array<[K, V]> {
    const out: Array<[K, V]> = [];
    this.forEach((key, value) => {
      out.push([key, value]);
    });
    return out;
  }

  stats(): BPlusStats {
    let nodeCount = 0;
    let leafCount = 0;
    let leafKeySum = 0;
    const walk = (node: TreeNode<K, V>): void => {
      nodeCount++;
      if (node.leaf) {
        leafCount++;
        leafKeySum += node.keys.length;
        return;
      }
      for (const child of node.children) walk(child);
    };
    if (this.root !== null) walk(this.root);
    const avgLeafFill = leafCount > 0 ? leafKeySum / (leafCount * (this.orderValue - 1)) : 0;
    return {
      size: this.count,
      height: this.heightValue,
      order: this.orderValue,
      nodeCount,
      leafCount,
      avgLeafFill,
      splits: this.splitCount,
      merges: this.mergeCount,
      borrows: this.borrowCount,
    };
  }

  /** 违反任一条不变量就抛 Error 并说明是哪一条 */
  checkInvariants(): void {
    if (this.root === null) {
      if (this.count !== 0) throw new Error(`不变量①违反：空树 size 应为 0，实际 ${this.count}`);
      if (this.heightValue !== 0) throw new Error(`不变量⑤违反：空树高度应为 0，实际 ${this.heightValue}`);
      return;
    }

    let nodeCount = 0;
    let leafCount = 0;
    let keyTotal = 0;
    let leafDepth = -1;
    const treeLeaves: Array<LeafNode<K, V>> = [];

    const walk = (node: TreeNode<K, V>, depth: number, isRoot: boolean): void => {
      nodeCount++;
      if (node.leaf) {
        leafCount++;
        if (leafDepth === -1) leafDepth = depth;
        else if (leafDepth !== depth) {
          throw new Error(`不变量⑤违反：叶子不在同一层（${leafDepth} 与 ${depth}）`);
        }
        treeLeaves.push(node);
        keyTotal += node.keys.length;
        const minKeys = isRoot ? 0 : this.minLeafKeys;
        if (node.keys.length < minKeys || node.keys.length > this.maxLeafKeys) {
          throw new Error(
            `不变量②违反：${isRoot ? '根' : '非根'}叶子键数=${node.keys.length} 不在 [${minKeys}, ${this.maxLeafKeys}]`,
          );
        }
        for (let i = 1; i < node.keys.length; i++) {
          if (this.compareFn(node.keys[i - 1], node.keys[i]) >= 0) {
            throw new Error(`不变量①违反：叶子内键未严格升序（第 ${i - 1} 个与第 ${i} 个）`);
          }
        }
        return;
      }
      const minChildren = isRoot ? 2 : this.minInternalChildren;
      if (node.children.length < minChildren || node.children.length > this.maxChildren) {
        throw new Error(
          `不变量③违反：${isRoot ? '根' : '非根'}内部节点孩子数=${node.children.length} 不在 [${minChildren}, ${this.maxChildren}]`,
        );
      }
      if (node.keys.length !== node.children.length - 1) {
        throw new Error(
          `不变量③违反：内部节点键数=${node.keys.length} 不等于孩子数减 1（孩子数=${node.children.length}）`,
        );
      }
      for (let i = 1; i < node.keys.length; i++) {
        if (this.compareFn(node.keys[i - 1], node.keys[i]) >= 0) {
          throw new Error(`不变量④违反：内部节点分隔键未严格升序（第 ${i - 1} 个与第 ${i} 个）`);
        }
      }
      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i], depth + 1, false);
      }
      for (let i = 1; i < node.children.length; i++) {
        const minKey = this.minKeyOf(node.children[i]);
        if (this.compareFn(node.keys[i - 1], minKey) !== 0) {
          throw new Error(`不变量④违反：第 ${i} 个分隔键不等于其右边子树的最小键`);
        }
      }
    };
    walk(this.root, 1, true);

    if (this.heightValue !== leafDepth) {
      throw new Error(`不变量⑤违反：height=${this.heightValue}，叶子实际层级=${leafDepth}`);
    }
    if (keyTotal !== this.count) {
      throw new Error(`不变量①违反：树内键总数=${keyTotal}，size=${this.count}`);
    }

    // 沿叶子链表检查：严格升序、总数等于 size、节点顺序与树结构一致
    let chainLeafCount = 0;
    let chainKeyTotal = 0;
    let hasPrev = false;
    let prevKey: K | undefined;
    let cursor: LeafNode<K, V> | null = this.leftmostLeaf();
    while (cursor !== null) {
      if (chainLeafCount >= treeLeaves.length || cursor !== treeLeaves[chainLeafCount]) {
        throw new Error('不变量①违反：叶子链表顺序与树结构不一致');
      }
      chainLeafCount++;
      for (let i = 0; i < cursor.keys.length; i++) {
        const key = cursor.keys[i];
        if (hasPrev && this.compareFn(prevKey as K, key) >= 0) {
          throw new Error('不变量①违反：叶子链表上的键未严格升序');
        }
        prevKey = key;
        hasPrev = true;
        chainKeyTotal++;
      }
      cursor = cursor.next;
    }
    if (chainLeafCount !== leafCount) {
      throw new Error(`不变量①违反：叶子链表节点数=${chainLeafCount}，叶子实际数=${leafCount}`);
    }
    if (chainKeyTotal !== this.count) {
      throw new Error(`不变量①违反：叶子链表键总数=${chainKeyTotal}，size=${this.count}`);
    }
    // nodeCount 仅用于吞掉局部变量未使用告警不必要；这里确保持久结构节点统计与 stats 一致
    const expectedNodes = this.countNodes(this.root);
    if (expectedNodes !== nodeCount) throw new Error('内部计数不一致');
  }

  private countNodes(node: TreeNode<K, V>): number {
    if (node.leaf) return 1;
    let n = 1;
    for (const child of node.children) n += this.countNodes(child);
    return n;
  }

  private findLeaf(key: K): LeafNode<K, V> | null {
    if (this.root === null) return null;
    let node: TreeNode<K, V> = this.root;
    while (node.leaf === false) node = node.children[this.childIndexForSearch(node, key)];
    return node;
  }

  private leftmostLeaf(): LeafNode<K, V> | null {
    if (this.root === null) return null;
    let node: TreeNode<K, V> = this.root;
    while (node.leaf === false) node = node.children[0];
    return node;
  }

  /** 从内部节点选孩子：第一个满足 key < keys[i] 的下标 i；都不满足则最后一个孩子 */
  private childIndexForSearch(node: InternalNode<K, V>, key: K): number {
    const keys = node.keys;
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.compareFn(key, keys[mid]) < 0) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** 叶子内第一个满足 keys[i] >= key 的下标 */
  private lowerBoundLeaf(keys: K[], key: K): number {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.compareFn(keys[mid], key) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private minKeyOf(node: TreeNode<K, V>): K {
    let cur: TreeNode<K, V> = node;
    while (cur.leaf === false) cur = cur.children[0];
    return cur.keys[0];
  }

  /** 插入后自底向上修复沿路分隔键：分隔键必须等于其右边子树的最小键 */
  private repairPathMinKeys(path: Array<{ node: InternalNode<K, V>; index: number }>): void {
    for (let p = path.length - 1; p >= 0; p--) {
      const entry = path[p];
      if (entry.index > 0 && entry.index < entry.node.children.length) {
        entry.node.keys[entry.index - 1] = this.minKeyOf(entry.node.children[entry.index]);
      }
    }
  }

  private refreshSeparator(parent: InternalNode<K, V>, idx: number): void {
    if (idx > 0 && idx < parent.children.length) {
      parent.keys[idx - 1] = this.minKeyOf(parent.children[idx]);
    }
  }

  private deleteFrom(node: TreeNode<K, V>, key: K): { deleted: boolean; node: TreeNode<K, V> | null } {
    if (node.leaf) {
      const pos = this.lowerBoundLeaf(node.keys, key);
      if (pos >= node.keys.length || this.compareFn(node.keys[pos], key) !== 0) {
        return { deleted: false, node };
      }
      node.keys.splice(pos, 1);
      node.values.splice(pos, 1);
      this.count--;
      if (node.keys.length === 0 && this.root === node) {
        this.root = null;
        this.heightValue = 0;
        return { deleted: true, node: null };
      }
      return { deleted: true, node };
    }

    const idx = this.childIndexForSearch(node, key);
    const res = this.deleteFrom(node.children[idx], key);
    if (!res.deleted) return { deleted: false, node };
    if (res.node === null) {
      node.children.splice(idx, 1);
      return { deleted: true, node };
    }
    node.children[idx] = res.node;
    const child = res.node;
    // 子节点删除后最小键可能已变，先修本层的分隔键，再做借位/合并（借位要把这个分隔键下移）
    this.refreshSeparator(node, idx);
    if (child.leaf) {
      if (child.keys.length < this.minLeafKeys) this.mergeOrBorrowLeaf(node, idx);
      else this.refreshSeparator(node, idx);
    } else if (child.children.length < this.minInternalChildren) {
      this.mergeOrBorrowInternal(node, idx);
    } else {
      this.refreshSeparator(node, idx);
    }
    this.refreshSeparator(node, idx);
    return { deleted: true, node };
  }

  private mergeOrBorrowLeaf(parent: InternalNode<K, V>, idx: number): void {
    const child = parent.children[idx] as LeafNode<K, V>;
    if (idx > 0) {
      const left = parent.children[idx - 1] as LeafNode<K, V>;
      if (left.keys.length > this.minLeafKeys) {
        const movedKey = left.keys.pop() as K;
        const movedValue = left.values.pop() as V;
        child.keys.unshift(movedKey);
        child.values.unshift(movedValue);
        parent.keys[idx - 1] = child.keys[0];
        this.borrowCount++;
        return;
      }
    }
    if (idx < parent.children.length - 1) {
      const right = parent.children[idx + 1] as LeafNode<K, V>;
      if (right.keys.length > this.minLeafKeys) {
        const movedKey = right.keys.shift() as K;
        const movedValue = right.values.shift() as V;
        child.keys.push(movedKey);
        child.values.push(movedValue);
        parent.keys[idx] = right.keys[0];
        this.borrowCount++;
        return;
      }
    }
    if (idx > 0) {
      const left = parent.children[idx - 1] as LeafNode<K, V>;
      left.keys.push(...child.keys);
      left.values.push(...child.values);
      left.next = child.next;
      parent.keys.splice(idx - 1, 1);
      parent.children.splice(idx, 1);
      this.mergeCount++;
    } else {
      const right = parent.children[1] as LeafNode<K, V>;
      child.keys.push(...right.keys);
      child.values.push(...right.values);
      child.next = right.next;
      parent.keys.splice(0, 1);
      parent.children.splice(1, 1);
      this.mergeCount++;
    }
  }

  private mergeOrBorrowInternal(parent: InternalNode<K, V>, idx: number): void {
    const child = parent.children[idx] as InternalNode<K, V>;
    if (idx > 0) {
      const left = parent.children[idx - 1] as InternalNode<K, V>;
      if (left.children.length > this.minInternalChildren) {
        const sep = parent.keys[idx - 1];
        const movedKey = left.keys.pop() as K;
        const movedChild = left.children.pop() as TreeNode<K, V>;
        child.keys.unshift(sep);
        child.children.unshift(movedChild);
        parent.keys[idx - 1] = movedKey;
        this.borrowCount++;
        return;
      }
    }
    if (idx < parent.children.length - 1) {
      const right = parent.children[idx + 1] as InternalNode<K, V>;
      if (right.children.length > this.minInternalChildren) {
        const sep = parent.keys[idx];
        const movedKey = right.keys.shift() as K;
        const movedChild = right.children.shift() as TreeNode<K, V>;
        child.keys.push(sep);
        child.children.push(movedChild);
        parent.keys[idx] = movedKey;
        this.borrowCount++;
        return;
      }
    }
    if (idx > 0) {
      const left = parent.children[idx - 1] as InternalNode<K, V>;
      const sep = parent.keys[idx - 1];
      left.keys.push(sep);
      left.keys.push(...child.keys);
      left.children.push(...child.children);
      parent.keys.splice(idx - 1, 1);
      parent.children.splice(idx, 1);
      this.mergeCount++;
    } else {
      const right = parent.children[1] as InternalNode<K, V>;
      const sep = parent.keys[0];
      child.keys.push(sep);
      child.keys.push(...right.keys);
      child.children.push(...right.children);
      parent.keys.splice(0, 1);
      parent.children.splice(1, 1);
      this.mergeCount++;
    }
  }
}
