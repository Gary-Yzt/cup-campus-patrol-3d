'use client';

import type { OpsSnapshot, QueueTaskView } from '@/lib/patrol/queue';

function TaskRow({ task, snap }: { task: QueueTaskView; snap: OpsSnapshot }) {
  const color = snap.levels[task.level]?.color ?? '#71717a';
  return (
    <li className="rounded-md border border-zinc-200/80 bg-white/75 px-2 py-1" style={{ borderLeft: `3px solid ${color}` }}>
      <div className="flex items-center gap-1.5 text-[10px] leading-tight">
        <span className="font-mono text-[9px] text-zinc-400">{task.id}</span>
        <span className="rounded px-1 font-mono text-[9px] font-semibold" style={{ background: `${color}18`, color }}>
          L{task.level}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-zinc-700" title={task.pointName}>
          {task.pointName}
        </span>
      </div>
      <div className="mt-0.5 truncate pl-1 text-[9px] text-zinc-400" title={task.kindLabel}>
        {task.kindLabel}
      </div>
    </li>
  );
}

function TaskGroup({ title, tasks, snap }: { title: string; tasks: QueueTaskView[]; snap: OpsSnapshot }) {
  return (
    <div className="mt-1.5">
      <div className="flex items-center px-1 text-[9px] font-medium text-zinc-400">
        <span>{title}</span>
        <span className="ml-auto tabular-nums">{tasks.length}</span>
      </div>
      {tasks.length > 0 ? (
        <ul className="mt-0.5 space-y-0.5">
          {tasks.map((task) => (
            <TaskRow key={task.id} task={task} snap={snap} />
          ))}
        </ul>
      ) : (
        <div className="px-1 py-0.5 text-[9px] text-zinc-300">无</div>
      )}
    </div>
  );
}

/** 联动左栏：每台犬独立显示当前、挂起与自己的等待队列 */
export function TaskQueue({ snap }: { snap: OpsSnapshot }) {
  const total = snap.robots.reduce(
    (sum, robot) => sum + (robot.currentTask ? 1 : 0) + robot.suspendedTasks.length + robot.waitingTasks.length,
    0,
  );
  return (
    <section data-testid="ops-task-queue" className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl bg-white/92 shadow-md backdrop-blur">
      <header className="flex shrink-0 items-center gap-2 border-b border-zinc-200/70 px-3 py-2">
        <h2 className="text-[11px] font-semibold text-zinc-700">任务队列</h2>
        <span className="text-[10px] tabular-nums text-zinc-400">{total} 项</span>
        <span className="ml-auto text-[9px] text-zinc-400">级别 → 截止 → 到达序</span>
      </header>
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-1.5 [scrollbar-width:thin]">
        {snap.robots.map((robot) => (
          <section key={robot.id} data-robot-id={robot.id} className="rounded-lg bg-zinc-100/70 p-1.5 ring-1 ring-zinc-200/60">
            <header className="flex items-center gap-1.5 px-1 text-[10px]">
              <span className="font-mono font-semibold text-zinc-700">犬 #{robot.id + 1}</span>
              <span className="text-zinc-400">{robot.campusName}</span>
              <span className={`ml-auto rounded px-1 text-[9px] ${robot.status === 'idle' ? 'bg-zinc-200 text-zinc-500' : 'bg-sky-100 text-sky-700'}`}>
                {robot.statusLabel}
              </span>
            </header>
            <TaskGroup title="当前执行" tasks={robot.currentTask ? [robot.currentTask] : []} snap={snap} />
            <TaskGroup title="被挂起 · 待恢复" tasks={[...robot.suspendedTasks].reverse()} snap={snap} />
            <TaskGroup title="等待执行 · 本犬队列" tasks={robot.waitingTasks} snap={snap} />
          </section>
        ))}
      </div>
    </section>
  );
}
