/**
 * 四级队列（多级反馈队列的简化版）
 *
 * 结构：4 个独立的二叉堆，L0 应急 / L1 高 / L2 常规 / L3 低。
 * 派单永远从 L0 往下找「本校区第一个任务」，即严格优先级抢占式调度。
 *
 * 为什么要有 4 个堆而不是 1 个堆带级别键：
 *   面板要实时显示「每级积压多少」，4 个堆的 size 是 O(1)；
 *   而且 aging 升级就是「从 k 堆取出、push 进 k-1 堆」，语义一眼可读，报告好写。
 *
 * aging（防饿死）：低级别任务等够 agingS 秒就升一级，最高升到 L1（不升到应急——
 *   应急是「事件性质」不是「等待时长」，人为升级会污染抢占语义）。
 */

import type { CampusKey } from '../types';
import { MAX_LEVEL } from './events';
import { TaskQueue, type QueueEntry } from './priority-queue';

export interface LeveledTask {
  id: string;
  /** 当前级别 0..3（aging 会改动它） */
  level: number;
  deadlineS: number;
  seq: number;
  campus: CampusKey;
  /** 下达时刻（等待时长从它算起） */
  releaseS: number;
  /** 已被 aging 提升的次数 */
  agedCount: number;
  /** 等待任务的预归属犬；普通多级队列任务可不填 */
  assignedRobotId?: number | null;
}

export interface AgingEvent {
  id: string;
  from: number;
  to: number;
  atS: number;
}

export class MultiLevelQueue<T extends LeveledTask> {
  private levels: Array<TaskQueue<T>> = Array.from({ length: MAX_LEVEL + 1 }, () => new TaskQueue<T>());
  /** id → 当前所在级别，用于 O(1) 定位与移除 */
  private levelOf = new Map<string, number>();

  get size(): number {
    return this.levelOf.size;
  }

  levelSize(level: number): number {
    return this.levels[level]?.size ?? 0;
  }

  levelSizes(): number[] {
    return this.levels.map((q) => q.size);
  }

  push(task: T): void {
    const lv = clampLevel(task.level);
    task.level = lv;
    this.levelOf.set(task.id, lv);
    this.levels[lv].push(entryOf(task));
  }

  remove(id: string): T | null {
    const lv = this.levelOf.get(id);
    if (lv === undefined) return null;
    this.levelOf.delete(id);
    return this.levels[lv].remove(id);
  }

  /** 本犬自己的最高优先级任务；未指定 robotId 时保留旧的全校区取单行为 */
  popBest(campus?: CampusKey, robotId?: number): T | null {
    for (let lv = 0; lv <= MAX_LEVEL; lv++) {
      const q = this.levels[lv];
      if (q.size === 0) continue;
      const hit =
        campus || robotId !== undefined
          ? q.popWhere((t) => (!campus || t.campus === campus) && (robotId === undefined || t.assignedRobotId === robotId))
          : q.pop();
      if (hit) {
        this.levelOf.delete(hit.id);
        return hit;
      }
    }
    return null;
  }

  /** 只看不取（面板/测试用） */
  peek(campus?: CampusKey): T | null {
    for (let lv = 0; lv <= MAX_LEVEL; lv++) {
      const q = this.levels[lv];
      if (q.size === 0) continue;
      const list = q.toArray().filter((e) => !campus || e.value.campus === campus);
      if (list.length > 0) return list[0].value;
    }
    return null;
  }

  /**
   * 全队列 aging：等够 agingS 的低级任务升一级（L3→L2→L1，最高到 L1）。
   * 每 tick 调用一次，返回本次升级的明细供日志记录。
   */
  ageAll(nowS: number, agingS: number): AgingEvent[] {
    const out: AgingEvent[] = [];
    if (agingS <= 0) return out;
    for (let lv = MAX_LEVEL; lv >= 1; lv--) {
      const q = this.levels[lv];
      if (q.size === 0) continue;
      for (const entry of q.toArray()) {
        const task = entry.value;
        // 只升到 L1：应急是「事件性质」而非「等待太久」，不参与 aging
        while (task.level > 1 && nowS - task.releaseS >= (task.agedCount + 1) * agingS) {
          const from = task.level;
          const to = from - 1;
          this.levels[from].remove(task.id);
          task.agedCount += 1;
          task.level = to;
          this.levelOf.set(task.id, to);
          this.levels[to].push(entryOf(task));
          out.push({ id: task.id, from, to, atS: nowS });
        }
      }
    }
    return out;
  }

  /** 按级别、再按队列键排序的全量快照 */
  toArray(): T[] {
    const out: T[] = [];
    for (let lv = 0; lv <= MAX_LEVEL; lv++) {
      for (const e of this.levels[lv].toArray()) out.push(e.value);
    }
    return out;
  }

  has(id: string): boolean {
    return this.levelOf.has(id);
  }

  clear(): void {
    for (const q of this.levels) q.clear();
    this.levelOf.clear();
  }
}

function entryOf<T extends LeveledTask>(task: T): QueueEntry<T> {
  return { id: task.id, level: task.level, deadlineS: task.deadlineS, seq: task.seq, value: task };
}

function clampLevel(v: number): number {
  return v < 0 ? 0 : v > MAX_LEVEL ? MAX_LEVEL : Math.floor(v);
}
