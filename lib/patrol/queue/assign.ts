/**
 * 堆排序 · 多机任务分配（纯函数，不碰 DOM / THREE）
 *
 * 先按任务优先级（级别 → 截止 → 到达序）用自实现堆排序排好，高优先级任务先分配；
 * 再对每个任务给同校区每只犬算匹配评分（片区归属加分 − 距离惩罚 − 在途负载惩罚，
 * 权重随级别变化、级别越高权重越大），把候选犬放进自实现最大堆取评分最高者。
 *
 * 片区归属是「加分项」而不是硬锁：本片区犬通常得分更高，但邻区犬若明显更近/更闲
 * 仍可胜出。同分时负载小者优先，再同分 robotId 小者优先，保证结果确定。
 */

import { MaxHeap, heapSort } from '../heap';

export interface AssignWeights {
  /** 下标是任务级别 0..3：每米距离扣分 */
  distPenaltyPerM: number[];
  /** 下标是任务级别 0..3：每单位在途负载扣分 */
  loadPenalty: number[];
  /** 片区归属加分 */
  subareaBonus: number;
}

export const ASSIGN_WEIGHTS: AssignWeights = {
  distPenaltyPerM: [0.3, 0.2, 0.12, 0.08],
  loadPenalty: [80, 60, 40, 25],
  subareaBonus: 60,
};

export interface AssignTaskInput {
  id: string;
  level: number;
  deadlineS: number;
  seq: number;
  pointId: string;
  node: string;
}

export interface AssignDogInput {
  robotId: number;
  baseLoad: number;
}

export interface AssignCandidate {
  robotId: number;
  score: number;
  distM: number;
  load: number;
  owner: boolean;
}

export interface AssignDecision {
  taskId: string;
  robotId: number;
  score: number;
  candidates: AssignCandidate[];
}

export interface AssignContext {
  distanceM: (robotId: number, task: AssignTaskInput) => number;
  ownerOf: (pointId: string) => number | undefined;
}

/** >0 表示 a 先分配：level 小优先，同级 deadlineS 小优先，再 seq 小优先 */
export function priorityCompare(
  a: { level: number; deadlineS: number; seq: number },
  b: { level: number; deadlineS: number; seq: number },
): number {
  if (a.level !== b.level) return b.level - a.level;
  if (a.deadlineS !== b.deadlineS) return b.deadlineS - a.deadlineS;
  return b.seq - a.seq;
}

/** 匹配评分：距离不是有限数（NaN、±Infinity）时返回 -Infinity */
export function scoreCandidate(
  level: number,
  distM: number,
  load: number,
  owner: boolean,
  weights: AssignWeights = ASSIGN_WEIGHTS,
): number {
  if (!Number.isFinite(distM)) return Number.NEGATIVE_INFINITY;
  const idx = Math.max(0, Math.min(3, Math.floor(level)));
  return (owner ? weights.subareaBonus : 0) - distM * weights.distPenaltyPerM[idx] - load * weights.loadPenalty[idx];
}

/**
 * 对单个任务的全部候选犬打分，放进最大堆后逐个 pop，
 * 返回「分数高→低，同分负载小→大，再同分 robotId 小→大」的完整候选。
 */
export function rankCandidates(
  level: number,
  inputs: Array<{ robotId: number; distM: number; load: number; owner: boolean }>,
  weights: AssignWeights = ASSIGN_WEIGHTS,
): AssignCandidate[] {
  const heap = new MaxHeap<AssignCandidate>((a, b) => {
    if (a.score > b.score) return 1;
    if (a.score < b.score) return -1;
    if (a.load !== b.load) return a.load < b.load ? 1 : -1;
    if (a.robotId !== b.robotId) return a.robotId < b.robotId ? 1 : -1;
    return 0;
  });
  for (const input of inputs) {
    const score = scoreCandidate(level, input.distM, input.load, input.owner, weights);
    heap.push({
      robotId: input.robotId,
      score,
      distM: input.distM,
      load: input.load,
      owner: input.owner,
    });
  }
  const out: AssignCandidate[] = [];
  while (heap.size > 0) {
    const c = heap.pop();
    if (c !== undefined) out.push(c);
  }
  return out;
}

/**
 * 整批分配：按优先级从高到低依次给每个任务选一只犬，
 * 选中后把该犬的负载加 1 参与后续任务评分。不修改入参。
 */
export function assignByHeap(
  tasks: AssignTaskInput[],
  dogs: AssignDogInput[],
  ctx: AssignContext,
  weights: AssignWeights = ASSIGN_WEIGHTS,
): AssignDecision[] {
  if (dogs.length === 0) return [];
  const ordered = heapSort(tasks, priorityCompare);
  const loadMap = new Map<number, number>();
  for (const d of dogs) loadMap.set(d.robotId, d.baseLoad);
  const decisions: AssignDecision[] = [];
  for (const task of ordered) {
    const owner = ctx.ownerOf(task.pointId);
    const inputs = dogs.map((d) => ({
      robotId: d.robotId,
      distM: ctx.distanceM(d.robotId, task),
      load: loadMap.get(d.robotId) ?? 0,
      owner: owner === d.robotId,
    }));
    const candidates = rankCandidates(task.level, inputs, weights);
    const best = candidates[0];
    loadMap.set(best.robotId, (loadMap.get(best.robotId) ?? 0) + 1);
    decisions.push({
      taskId: task.id,
      robotId: best.robotId,
      score: best.score,
      candidates,
    });
  }
  return decisions;
}
