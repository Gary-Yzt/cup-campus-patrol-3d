/**
 * 自实现 AVL 平衡二叉树（阶段九·段1）
 *
 * 用途：给坐标索引层提供按一维 key 的有序索引（当前是节点 x 坐标）。
 * 不引第三方库、不用有序数组/跳表/内置排序冒充，所有平衡都靠真实的
 * LL / LR / RL / RR 旋转完成，节点身高与子树规模每次变更都维护。
 *
 * 设计要点：
 *   - key 泛型 + 比较器，调用方决定顺序（坐标索引用 (a, b) => a - b）。
 *   - 真实路网里同一 x 坐标可能落在多个节点上（北校 40 组、最大 7 个），
 *     所以相同 key 的多个 value 聚合在同一棵树节点的 values 数组里，
 *     不会像普通 Map 那样互相覆盖；size 统计的是「全部 value 条数」。
 *   - 空树 height = 0，叶子 height = 1。
 *   - 删除双子节点时用中序后继补位，再对后继原位置自底向上重平衡。
 */

export interface AvlEntry<K, V> {
  key: K;
  value: V;
}

export interface AvlInvariantReport {
  ok: boolean;
  errors: string[];
}

interface AvlNode<K, V> {
  key: K;
  /** 同一 key 下的多个 value（保持插入顺序） */
  values: V[];
  left: AvlNode<K, V> | null;
  right: AvlNode<K, V> | null;
  /** 子树高度：空 = 0，叶子 = 1 */
  height: number;
  /** 子树内 value 总数（含本节点 values.length） */
  size: number;
}

type Bound<K> = { key: K } | null;

function heightOf<K, V>(node: AvlNode<K, V> | null): number {
  return node ? node.height : 0;
}

function sizeOf<K, V>(node: AvlNode<K, V> | null): number {
  return node ? node.size : 0;
}

export class AvlTree<K, V> {
  private readonly compare: (a: K, b: K) => number;
  private root: AvlNode<K, V> | null = null;

  constructor(compare: (a: K, b: K) => number) {
    this.compare = compare;
  }

  /** 已存 value 总数（相同 key 的多个 value 都计入） */
  get size(): number {
    return sizeOf(this.root);
  }

  /** 树高（空 = 0，叶子 = 1） */
  get height(): number {
    return heightOf(this.root);
  }

  /** 插入 key→value；key 已存在时把 value 追加到该 key 的聚合桶里 */
  insert(key: K, value: V): void {
    this.root = this.insertNode(this.root, key, value);
  }

  /**
   * 删除整个 key（含该 key 下所有 value）。
   * 返回是否真的删掉了东西。
   */
  delete(key: K): boolean {
    const res = this.deleteNode(this.root, key);
    this.root = res.node;
    return res.removed;
  }

  /** 查找 key 下的第一个 value；没有返回 undefined */
  find(key: K): V | undefined {
    const node = this.findNode(key);
    return node ? node.values[0] : undefined;
  }

  /** 查找 key 下的全部 value（返回副本，避免外部改到树内数组） */
  findAll(key: K): V[] {
    const node = this.findNode(key);
    return node ? node.values.slice() : [];
  }

  has(key: K): boolean {
    return this.findNode(key) !== null;
  }

  /** 中序遍历（按 key 升序；同一 key 的多个 value 相邻输出） */
  inOrder(): AvlEntry<K, V>[] {
    const out: AvlEntry<K, V>[] = [];
    const walk = (node: AvlNode<K, V> | null): void => {
      if (!node) return;
      walk(node.left);
      for (const value of node.values) out.push({ key: node.key, value });
      walk(node.right);
    };
    walk(this.root);
    return out;
  }

  /** 闭区间 [min, max] 范围查询，按 key 升序返回区间内全部 value */
  range(min: K, max: K): AvlEntry<K, V>[] {
    const out: AvlEntry<K, V>[] = [];
    this.forEachInRange(min, max, (value, key) => {
      out.push({ key, value });
    });
    return out;
  }

  /**
   * 闭区间 [min, max] 范围遍历（不构造中间 entry 数组，供索引层直接过滤候选）。
   * 按 key 升序回调 visit(value, key)。
   */
  forEachInRange(
    min: K,
    max: K,
    visit: (value: V, key: K) => void,
  ): void {
    // 反向区间直接空；NaN 比较也会落到这里（比较器返回 NaN 时 !== 判断不可靠，单独交给下面条件）
    if (this.compare(min, max) > 0) return;
    const walk = (node: AvlNode<K, V> | null): void => {
      if (!node) return;
      // 左子树可能还有 >= min 的 key，仅当 node.key > min 时向左走
      if (this.compare(node.key, min) > 0) walk(node.left);
      const geMin = this.compare(node.key, min) >= 0;
      const leMax = this.compare(node.key, max) <= 0;
      if (geMin && leMax) {
        for (const value of node.values) visit(value, node.key);
      }
      // 右子树可能还有 <= max 的 key，仅当 node.key < max 时向右走
      if (this.compare(node.key, max) < 0) walk(node.right);
    };
    walk(this.root);
  }

  /**
   * 顺序统计：按秩取 value（0 基，按 key 升序、同 key 桶内按插入顺序逐个计数）。
   * 利用每个节点维护的子树 size 往下走，O(log n)，不做中序全量展开。
   * 越界（负数 / ≥ size / 非整数）返回 undefined。
   */
  kth(rank: number): AvlEntry<K, V> | undefined {
    if (!Number.isInteger(rank) || rank < 0 || rank >= this.size) return undefined;
    let cur = this.root;
    let r = rank;
    while (cur) {
      const leftSize = sizeOf(cur.left);
      if (r < leftSize) {
        cur = cur.left;
        continue;
      }
      if (r < leftSize + cur.values.length) {
        return { key: cur.key, value: cur.values[r - leftSize] };
      }
      r -= leftSize + cur.values.length;
      cur = cur.right;
    }
    return undefined;
  }

  /** 最小 entry（秩 0）；空树返回 undefined */
  minEntry(): AvlEntry<K, V> | undefined {
    return this.kth(0);
  }

  /**
   * 顺序统计：小于 key 的 value 总数。
   * key 存在时返回其桶内第一个 value 的秩；不存在时返回插入位置（小于它的 value 数）。
   * O(log n)。
   */
  rankOf(key: K): number {
    let cur = this.root;
    let acc = 0;
    while (cur) {
      const c = this.compare(key, cur.key);
      if (c < 0) {
        cur = cur.left;
      } else if (c > 0) {
        acc += sizeOf(cur.left) + cur.values.length;
        cur = cur.right;
      } else {
        return acc + sizeOf(cur.left);
      }
    }
    return acc;
  }

  /**
   * 顺序统计：按秩区间 [from, to) 取 value 列表（半开区间，按序）。
   * 越界自动夹到 [0, size]；from >= to 或空树返回 []。
   * 按子树 size 剪枝，复杂度 O(log n + 输出条数)，不做中序全量展开。
   */
  sliceByRank(from: number, to: number): AvlEntry<K, V>[] {
    const n = this.size;
    const start = Math.min(n, Math.max(0, Math.floor(from)));
    const end = Math.min(n, Math.max(0, Math.floor(to)));
    if (!(start < end) || !Number.isFinite(start) || !Number.isFinite(end)) return [];
    const out: AvlEntry<K, V>[] = [];
    const walk = (node: AvlNode<K, V> | null, offset: number): void => {
      if (!node) return;
      const leftSize = sizeOf(node.left);
      const nodeStart = offset + leftSize;
      const nodeEnd = nodeStart + node.values.length;
      // 左子树秩区间 [offset, nodeStart) 与目标区间相交才下探
      if (start < nodeStart) walk(node.left, offset);
      const vLo = Math.max(0, start - nodeStart);
      const vHi = Math.min(node.values.length, end - nodeStart);
      for (let i = vLo; i < vHi; i++) out.push({ key: node.key, value: node.values[i] });
      // 右子树秩区间 [nodeEnd, offset + node.size) 与目标区间相交才下探
      if (end > nodeEnd) walk(node.right, nodeEnd);
    };
    if (this.root) walk(this.root, 0);
    return out;
  }

  /**
   * 结构自检：逐节点验证
   *   ① BST 有序（左子树 < 本节点 < 右子树）
   *   ② |平衡因子| ≤ 1
   *   ③ height 字段与子树实算一致
   *   ④ size 字段与子树实算一致
   */
  checkInvariants(): AvlInvariantReport {
    const errors: string[] = [];
    const checkNode = (
      node: AvlNode<K, V>,
      low: Bound<K>,
      high: Bound<K>,
    ): void => {
      const tag = `key=${String(node.key)}`;
      if (low !== null && this.compare(node.key, low.key) <= 0) {
        errors.push(`${tag}: 违反 BST 下界 (low=${String(low.key)})`);
      }
      if (high !== null && this.compare(node.key, high.key) >= 0) {
        errors.push(`${tag}: 违反 BST 上界 (high=${String(high.key)})`);
      }
      if (!Array.isArray(node.values) || node.values.length === 0) {
        errors.push(`${tag}: values 为空（合法节点至少挂 1 个 value）`);
      }
      const lh = heightOf(node.left);
      const rh = heightOf(node.right);
      const expectedHeight = 1 + Math.max(lh, rh);
      if (node.height !== expectedHeight) {
        errors.push(`${tag}: height=${node.height}，实算应为 ${expectedHeight}`);
      }
      const balance = lh - rh;
      if (Math.abs(balance) > 1) {
        errors.push(`${tag}: 平衡因子=${balance}（|bf| 必须 ≤ 1）`);
      }
      const expectedSize = sizeOf(node.left) + sizeOf(node.right) + node.values.length;
      if (node.size !== expectedSize) {
        errors.push(`${tag}: size=${node.size}，实算应为 ${expectedSize}`);
      }
      if (node.left) checkNode(node.left, low, { key: node.key });
      if (node.right) checkNode(node.right, { key: node.key }, high);
    };
    if (this.root) checkNode(this.root, null, null);
    return { ok: errors.length === 0, errors };
  }

  private findNode(key: K): AvlNode<K, V> | null {
    let cur = this.root;
    while (cur) {
      const c = this.compare(key, cur.key);
      if (c === 0) return cur;
      cur = c < 0 ? cur.left : cur.right;
    }
    return null;
  }

  private update(node: AvlNode<K, V>): void {
    node.height = 1 + Math.max(heightOf(node.left), heightOf(node.right));
    node.size = sizeOf(node.left) + sizeOf(node.right) + node.values.length;
  }

  /** 右旋（LL 情形的最后一步） */
  private rotateRight(y: AvlNode<K, V>): AvlNode<K, V> {
    const x = y.left;
    if (!x) return y;
    y.left = x.right;
    x.right = y;
    this.update(y);
    this.update(x);
    return x;
  }

  /** 左旋（RR 情形的最后一步） */
  private rotateLeft(x: AvlNode<K, V>): AvlNode<K, V> {
    const y = x.right;
    if (!y) return x;
    x.right = y.left;
    y.left = x;
    this.update(x);
    this.update(y);
    return y;
  }

  /** 自底向上重算并做 LL / LR / RL / RR 四类旋转 */
  private rebalance(node: AvlNode<K, V>): AvlNode<K, V> {
    this.update(node);
    const bf = heightOf(node.left) - heightOf(node.right);
    if (bf > 1) {
      const left = node.left;
      if (!left) return node;
      // LR：左子树右重，先左旋左孩子，再右旋自己
      if (heightOf(left.left) < heightOf(left.right)) {
        node.left = this.rotateLeft(left);
      }
      // LL：左子树左重（或已化为 LL），右旋自己
      return this.rotateRight(node);
    }
    if (bf < -1) {
      const right = node.right;
      if (!right) return node;
      // RL：右子树左重，先右旋右孩子，再左旋自己
      if (heightOf(right.right) < heightOf(right.left)) {
        node.right = this.rotateRight(right);
      }
      // RR：右子树右重（或已化为 RR），左旋自己
      return this.rotateLeft(node);
    }
    return node;
  }

  private insertNode(
    node: AvlNode<K, V> | null,
    key: K,
    value: V,
  ): AvlNode<K, V> {
    if (!node) {
      return { key, values: [value], left: null, right: null, height: 1, size: 1 };
    }
    const c = this.compare(key, node.key);
    if (c === 0) {
      node.values.push(value);
      this.update(node);
      return node;
    }
    if (c < 0) {
      node.left = this.insertNode(node.left, key, value);
    } else {
      node.right = this.insertNode(node.right, key, value);
    }
    return this.rebalance(node);
  }

  private deleteNode(
    node: AvlNode<K, V> | null,
    key: K,
  ): { node: AvlNode<K, V> | null; removed: boolean } {
    if (!node) return { node: null, removed: false };
    const c = this.compare(key, node.key);
    if (c < 0) {
      const leftRes = this.deleteNode(node.left, key);
      if (!leftRes.removed) return { node, removed: false };
      node.left = leftRes.node;
      return { node: this.rebalance(node), removed: true };
    }
    if (c > 0) {
      const rightRes = this.deleteNode(node.right, key);
      if (!rightRes.removed) return { node, removed: false };
      node.right = rightRes.node;
      return { node: this.rebalance(node), removed: true };
    }
    // 命中目标 key
    if (!node.left) return { node: node.right, removed: true };
    if (!node.right) return { node: node.left, removed: true };
    // 双子节点：取右子树最小节点当后继，把它从右子树摘掉后顶到当前位置
    const successor = this.minNode(node.right);
    if (!successor) return { node: node.left, removed: true };
    const succKey = successor.key;
    const succValues = successor.values;
    const rightRes = this.deleteNode(node.right, succKey);
    node.key = succKey;
    node.values = succValues;
    node.right = rightRes.node;
    return { node: this.rebalance(node), removed: true };
  }

  private minNode(node: AvlNode<K, V>): AvlNode<K, V> | null {
    let cur: AvlNode<K, V> | null = node;
    while (cur && cur.left) cur = cur.left;
    return cur;
  }
}

/** 导出的结构自检入口（等价于 tree.checkInvariants()） */
export function checkInvariants<K, V>(tree: AvlTree<K, V>): AvlInvariantReport {
  return tree.checkInvariants();
}
