'use client';

import type { CampusKey } from '@/lib/patrol/types';
import type { OpsSnapshot } from '@/lib/patrol/queue';

const CAMPUS_LABEL: Record<CampusKey, string> = { north: '北校园', south: '南校园', east: '东校园' };

function fmtClock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
}

function fmtDur(s: number): string {
  const t = Math.abs(Math.round(s));
  const m = Math.floor(t / 60);
  const sec = t % 60;
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

/** 四级队列视图：L0 在最上面，每级一个色条 + 任务卡 */
export function OpsQueue({ snap }: { snap: OpsSnapshot }) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {snap.levels.map((lv) => (
        <section key={lv.level} className="flex min-h-0 flex-1 flex-col rounded-lg border border-zinc-800 bg-zinc-900/60">
          <header className="flex items-center gap-2 border-b border-zinc-800 px-2.5 py-1.5">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: lv.color }} />
            <span className="text-[12px] font-semibold text-zinc-100">
              {lv.short} · {lv.label}
            </span>
            <span className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[10px] text-zinc-300">{lv.tasks.length}</span>
            <span className="ml-auto truncate text-[10px] text-zinc-500" title={lv.hint}>
              {lv.hint}
            </span>
          </header>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-1.5 py-1.5">
            {lv.tasks.length === 0 && <div className="px-1 py-1 text-[11px] text-zinc-600">（空）</div>}
            {lv.tasks.slice(0, 40).map((t) => {
              const overdue = t.remainS < 0;
              return (
                <article
                  key={t.id}
                  className="rounded border border-zinc-800/80 bg-zinc-950/60 px-2 py-1 text-[11px] leading-tight"
                  style={{ borderLeft: `3px solid ${lv.color}` }}
                >
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-mono text-[10px] text-zinc-500">{t.id}</span>
                    <span className="truncate font-medium text-zinc-100">{t.pointName}</span>
                    <span className="ml-auto shrink-0 rounded bg-zinc-800 px-1 font-mono text-[9px] text-zinc-400">
                      {t.campusName}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px]">
                    <span className="truncate text-zinc-400">{t.kindLabel}</span>
                    {t.dupCount > 0 && (
                      <span className="rounded bg-amber-500/15 px-1 font-mono text-[9px] text-amber-400" title="重复上报已合并">
                        ×{t.dupCount + 1}
                      </span>
                    )}
                    {t.agedCount > 0 && (
                      <span className="rounded bg-sky-500/15 px-1 font-mono text-[9px] text-sky-400" title="等待过久已升级">
                        aging ×{t.agedCount}
                      </span>
                    )}
                    <span className="ml-auto shrink-0 font-mono tabular-nums text-zinc-500">
                      等 {fmtDur(t.waitS)}
                    </span>
                    <span
                      className={`shrink-0 font-mono tabular-nums ${overdue ? 'text-rose-400' : 'text-zinc-400'}`}
                      title={overdue ? '已超过最晚开始时间' : '距最晚开始'}
                    >
                      {overdue ? '超期 ' : '余 '}
                      {fmtDur(t.remainS)}
                    </span>
                  </div>
                </article>
              );
            })}
            {lv.tasks.length > 40 && (
              <div className="px-1 py-1 text-[10px] text-zinc-500">…另有 {lv.tasks.length - 40} 条排在本级队尾</div>
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

/** 犬状态 + 指标 */
export function OpsRobots({ snap, onFault }: { snap: OpsSnapshot; onFault?: (robotId: number) => void }) {
  const m = snap.metrics;
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <section className="rounded-lg border border-zinc-800 bg-zinc-900/60">
        <header className="border-b border-zinc-800 px-2.5 py-1.5 text-[12px] font-semibold text-zinc-100">
          车队 · {snap.robots.length} 台
        </header>
        <div className="grid grid-cols-2 gap-1.5 p-1.5">
          {snap.robots.map((r) => {
            const area = snap.subareas.find((s) => s.campus === r.campus && s.robotId === r.id);
            return (
              <article key={r.id} className="rounded border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
                <div className="flex items-baseline gap-1.5">
                  <span className="font-mono text-[11px] font-semibold text-zinc-200">#{r.id + 1}</span>
                  <span className="text-[10px] text-zinc-500">{r.campusName}</span>
                  <span
                    className={`ml-auto rounded px-1 text-[9px] ${
                      r.status === 'idle'
                        ? 'bg-zinc-800 text-zinc-400'
                        : r.status === 'service'
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : r.status === 'returning'
                            ? 'bg-violet-500/15 text-violet-400'
                            : 'bg-sky-500/15 text-sky-400'
                    }`}
                  >
                    {r.statusLabel}
                  </span>
                  {onFault && (
                    <button
                      type="button"
                      onClick={() => onFault(r.id)}
                      aria-label={`模拟故障 #${r.id + 1}`}
                      title="模拟犬只故障下线：从候选移除，未完成任务退回队列并自动重排"
                      className="shrink-0 rounded border border-rose-700/60 px-1 py-px text-[9px] text-rose-300 hover:bg-rose-950/50"
                    >
                      故障
                    </button>
                  )}
                </div>
                <div className="mt-0.5 flex items-center gap-1 text-[10px]">
                  {r.taskLevelLabel && (
                    <span
                      className="rounded px-1 text-[9px] font-semibold"
                      style={{
                        background: `${snap.levels[r.taskLevel ?? 0].color}22`,
                        color: snap.levels[r.taskLevel ?? 0].color,
                      }}
                    >
                      {r.taskLevelLabel}
                    </span>
                  )}
                  <span className="truncate text-zinc-300">{r.taskLabel ?? '空闲待命'}</span>
                </div>
                {area && (
                  <div
                    className="mt-0.5 truncate text-[9px] text-teal-400"
                    title={area.pointNames.join(' / ') || '本片区暂无点位'}
                  >
                    片区 {area.pointCount} 点
                  </div>
                )}
                <div className="mt-1 h-1 overflow-hidden rounded bg-zinc-800">
                  <div className="h-full bg-sky-500/80" style={{ width: `${Math.round(r.progress * 100)}%` }} />
                </div>
                <div className="mt-1 flex items-center gap-2 text-[9px] text-zinc-500">
                  <span className="font-mono tabular-nums">{r.status === 'idle' ? '—' : `${fmtDur(r.remainS)}`}</span>
                  <span>完成 {r.doneCount}</span>
                  {r.suspendedCount > 0 && (
                    <span className="text-amber-400" title={r.suspendedLabels.join(' / ')}>
                      挂起 {r.suspendedCount}
                    </span>
                  )}
                  <span className="ml-auto font-mono tabular-nums">{(r.travelM / 1000).toFixed(1)} km</span>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2">
        <div className="grid grid-cols-3 gap-x-2 gap-y-1 text-[10px]">
          <Metric label="生成事件" value={m.generated} />
          <Metric label="去重合并" value={m.deduped} accent="text-amber-400" />
          <Metric label="完成" value={m.done} accent="text-emerald-400" />
          <Metric label="应急抢占" value={m.preempted} accent="text-rose-400" />
          <Metric label="挂起/恢复" value={`${m.suspended}/${m.resumed}`} />
          <Metric label="aging 升级" value={m.aged} accent="text-sky-400" />
          <Metric label="超期派工" value={m.slaMiss} accent={m.slaMiss > 0 ? 'text-rose-400' : undefined} />
          <Metric label="队列积压" value={m.queueDepth} />
          <Metric label="平均等待" value={`${Math.round(m.avgWaitS)} s`} />
          <Metric label="最长等待" value={`${Math.round(m.maxWaitS)} s`} />
        </div>
        <div className="mt-2 border-t border-zinc-800 pt-1.5">
          <div className="mb-1 text-[10px] text-zinc-500">事件分布（按校区 / 按级别）</div>
          <div className="flex items-center gap-2 text-[10px]">
            {(['north', 'south', 'east'] as const).map((k) => (
              <span key={k} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono tabular-nums text-zinc-300">
                {CAMPUS_LABEL[k]} {m.byCampus[k]}
              </span>
            ))}
            <span className="ml-auto flex items-center gap-1">
              {snap.levels.map((lv) => (
                <span key={lv.level} className="rounded px-1 font-mono text-[9px]" style={{ background: `${lv.color}22`, color: lv.color }}>
                  L{lv.level} {m.byLevel[lv.level] ?? 0}
                </span>
              ))}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}

function Metric({ label, value, accent }: { label: string; value: number | string; accent?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-1">
      <span className="text-zinc-500">{label}</span>
      <span className={`font-mono tabular-nums ${accent ?? 'text-zinc-200'}`}>{value}</span>
    </div>
  );
}

export const KIND_COLOR: Record<string, string> = {
  gen: 'text-zinc-400',
  inject: 'text-rose-400',
  enqueue: 'text-zinc-500',
  dedup: 'text-amber-400',
  age: 'text-sky-400',
  dispatch: 'text-emerald-400',
  arrive: 'text-zinc-400',
  done: 'text-emerald-500',
  preempt: 'text-rose-400',
  suspend: 'text-amber-400',
  resume: 'text-amber-300',
  replan: 'text-fuchsia-400',
  violate: 'text-red-500',
  boot: 'text-zinc-500',
  return: 'text-violet-400',
  returned: 'text-violet-300',
  deploy: 'text-emerald-300',
  recall: 'text-orange-400',
  obstacle: 'text-orange-400',
  'obstacle-reroute': 'text-amber-300',
  'obstacle-clear': 'text-zinc-400',
  subarea: 'text-teal-400',
  fault: 'text-rose-400',
  strategy: 'text-cyan-400',
};

/** 调度日志：最新在上 */
export function OpsTrace({ snap }: { snap: OpsSnapshot }) {
  return (
    <div className="flex h-full min-h-0 flex-col rounded-lg border border-zinc-800 bg-zinc-900/60">
      <header className="flex items-baseline gap-2 border-b border-zinc-800 px-2.5 py-1.5">
        <span className="text-[12px] font-semibold text-zinc-100">调度日志</span>
        <span className="text-[10px] text-zinc-500">环形缓冲 4096 条 · 最新在上</span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5 font-mono text-[10px] leading-relaxed">
        {snap.trace.map((t) => (
          <div key={t.seq} className="flex gap-1.5 border-b border-zinc-800/40 py-0.5">
            <span className="shrink-0 tabular-nums text-zinc-600">{fmtClock(t.atS)}</span>
            <span className={`w-[52px] shrink-0 ${KIND_COLOR[t.kind] ?? 'text-zinc-400'}`}>{t.kind}</span>
            <span className="min-w-0 text-zinc-300">{t.detail}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
