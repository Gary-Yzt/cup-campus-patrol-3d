'use client';

import type { OpsSnapshot } from '@/lib/patrol/queue';
import { ASSIGN_WEIGHTS } from '@/lib/patrol/queue';

const STRATEGY_LABEL: Record<'load' | 'subarea' | 'heap', string> = {
  heap: '堆评分',
  subarea: '片区归属',
  load: '负载均衡',
};

function levelColorOf(snap: OpsSnapshot, level: number): string {
  return snap.levels.find((lv) => lv.level === level)?.color ?? '#71717a';
}

/** 多机任务分配 · 最大堆评分面板：只格式化快照里的 assignBoard，不做业务计算 */
export function OpsAssign({ snap, onToggleHeap }: { snap: OpsSnapshot; onToggleHeap: () => void }) {
  const board = snap.assignBoard;
  const heapOn = snap.params.heapAssign;
  const shown = board.tasks.slice(0, 8);
  const extra = board.totalQueued - shown.length;
  const weightTitle =
    `距离惩罚/米（L0~L3）：${ASSIGN_WEIGHTS.distPenaltyPerM.join(' / ')}；` +
    `在途负载惩罚（L0~L3）：${ASSIGN_WEIGHTS.loadPenalty.join(' / ')}；` +
    `片区归属加分：${ASSIGN_WEIGHTS.subareaBonus}`;

  return (
    <section className="flex shrink-0 flex-col rounded-lg border border-zinc-800 bg-zinc-900/60">
      <header className="flex items-center gap-2 border-b border-zinc-800 px-2.5 py-1.5">
        <span className="text-[12px] font-semibold text-zinc-100">多机任务分配 · 最大堆评分</span>
        <button
          type="button"
          onClick={onToggleHeap}
          aria-label="堆评分分配开关"
          className={`ml-auto rounded border px-1.5 py-px text-[10px] ${
            heapOn
              ? 'border-emerald-700/60 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
              : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:bg-zinc-800'
          }`}
        >
          {heapOn ? '堆评分：开' : '堆评分：关'}
        </button>
      </header>

      <div className="border-b border-zinc-800 px-2.5 py-1 text-[10px] leading-tight text-zinc-400" title={weightTitle}>
        <span>当前策略：{STRATEGY_LABEL[board.strategy]}</span>
        <span className="ml-2 text-zinc-500">
          评分 = 片区归属加 {ASSIGN_WEIGHTS.subareaBonus} − 距离×级别权重 − 在途负载×级别权重（级别越高权重越大）
        </span>
      </div>

      <div className="space-y-1 px-1.5 py-1.5">
        {board.tasks.length === 0 && <div className="px-1 py-1 text-[11px] text-zinc-600">（暂无等待任务）</div>}
        {shown.map((t) => {
          const color = levelColorOf(snap, t.level);
          const candidates = t.candidates.slice(0, 4);
          return (
            <article
              key={t.taskId}
              className="rounded border border-zinc-800/80 bg-zinc-950/60 px-2 py-1 text-[11px] leading-tight"
              style={{ borderLeft: `3px solid ${color}` }}
            >
              <div className="flex items-baseline gap-1.5">
                <span className="font-mono text-[10px] text-zinc-500">{t.taskId}</span>
                <span className="truncate font-medium text-zinc-100">{t.pointName}</span>
                <span
                  className="shrink-0 rounded px-1 font-mono text-[9px] font-semibold"
                  style={{ background: `${color}22`, color }}
                >
                  L{t.level}
                </span>
                <span className="ml-auto shrink-0 font-mono text-[10px] text-zinc-300">
                  {t.assignedRobotId === null ? '—' : `#${t.assignedRobotId + 1}`}
                </span>
              </div>
              {heapOn && t.score !== null && (
                <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px]">
                  <span className="font-mono tabular-nums text-emerald-300">得分 {t.score.toFixed(1)}</span>
                  {candidates.map((c) => {
                    const winner = c.robotId === t.assignedRobotId;
                    return (
                      <span
                        key={c.robotId}
                        className={`rounded px-1 font-mono tabular-nums ${
                          winner ? 'bg-emerald-500/15 text-emerald-300' : 'bg-zinc-800 text-zinc-500'
                        }`}
                      >
                        #{c.robotId + 1} {c.score === null ? '—' : c.score.toFixed(1)}
                      </span>
                    );
                  })}
                </div>
              )}
              {!heapOn && <div className="mt-0.5 text-[9px] text-zinc-600">开启后可看评分与候选</div>}
            </article>
          );
        })}
        {extra > 0 && <div className="px-1 py-1 text-[10px] text-zinc-500">…另有 {extra} 条等待任务</div>}
      </div>

      <footer className="border-t border-zinc-800 px-2.5 py-1 text-[10px] text-zinc-500">
        等待任务 {board.totalQueued} 条 · 故障下线 {board.faults} 次 · 在车队卡片点「故障」可模拟犬只故障下线并自动重排
      </footer>
    </section>
  );
}
