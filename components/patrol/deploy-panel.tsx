'use client';

import type { DepotSlotView, OpsSnapshot } from '@/lib/patrol/queue';

/** 槽位短名：北·南门 / 北·图书馆北 / 南 / 东（depot label 兜底） */
function shortLabel(d: DepotSlotView): string {
  if (d.campus === 'north') return d.node === 'D001' ? '北·南门' : '北·图书馆北';
  if (d.campus === 'south') return '南';
  return '东';
}

/**
 * 地图右侧投放面板（仅调度台接管模式渲染）
 *
 * 槽位按「狗的物理位置」管理：占槽 = 狗的身体停在该出发点。
 * 出任务离开即空槽可再投；回场停稳才重新占槽；同口停 ≥2 只自动收后来留最早（内核负责）。
 * 投放/回收经 OpsReceiver 发给调度台内核，增量增删犬，不重置仿真。
 */
export function DeployPanel({
  snap,
  onDeploy,
  onRecall,
}: {
  snap: OpsSnapshot;
  onDeploy: (depotId: string) => void;
  onRecall: (depotId: string) => void;
}) {
  const total = snap.robots.length;
  return (
    <section
      data-testid="deploy-panel"
      className="flex max-h-[40vh] min-h-0 flex-col overflow-hidden rounded-xl bg-zinc-900/85 shadow-md backdrop-blur"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-zinc-700/60 px-3 py-2">
        <h2 className="text-[11px] font-semibold text-zinc-100">出发点投放</h2>
        <span className="font-mono text-[10px] tabular-nums text-zinc-400">在场 {total} 犬</span>
        <span className="ml-auto text-[9px] text-zinc-500">占槽 = 狗停在口上</span>
      </header>

      {total > 8 ? (
        <div className="shrink-0 border-b border-rose-800/50 bg-rose-950/50 px-3 py-1 text-[10px] leading-snug text-rose-400">
          犬数过多（{total} 只，每只约 14.5 万面），帧率可能明显下降；仍可继续投放
        </div>
      ) : total > 6 ? (
        <div className="shrink-0 border-b border-amber-700/50 bg-amber-950/40 px-3 py-1 text-[10px] leading-snug text-amber-400">
          犬数较多（{total} 只，每只约 14.5 万面），帧率可能下降
        </div>
      ) : null}

      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2 [scrollbar-width:thin]">
        {snap.depots.map((d) => {
          const parked = d.parked.length;
          const away = d.away.length;
          const statusText = parked > 0 ? `${parked} 只停驻` : away > 0 ? '空闲可投' : '空闲可投';
          return (
            <article
              key={d.depotId}
              data-depot-id={d.depotId}
              className="rounded-lg bg-zinc-800/70 px-2 py-1.5 ring-1 ring-zinc-700/50"
            >
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-semibold text-zinc-100">{shortLabel(d)}</span>
                <span className="truncate text-[9px] text-zinc-500" title={d.label}>
                  {d.label}
                </span>
                <span
                  className={`ml-auto shrink-0 rounded px-1 py-px text-[9px] ${
                    parked > 0 ? 'bg-emerald-500/15 text-emerald-400' : 'bg-sky-500/15 text-sky-400'
                  }`}
                >
                  {statusText}
                  {away > 0 ? ` · ${away} 只在外` : ''}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-1 text-[9px] text-zinc-400">
                <span className="shrink-0">停驻：</span>
                <span className="min-w-0 flex-1 truncate font-mono">
                  {parked > 0 ? d.parked.map((id) => `#${id + 1}`).join(' ') : '（空）'}
                </span>
              </div>
              <div className="mt-1 flex gap-1">
                <button
                  type="button"
                  data-action="deploy"
                  disabled={!d.canDeploy}
                  onClick={() => onDeploy(d.depotId)}
                  title={d.canDeploy ? '在该口投放一只新犬，立即可被派单' : '该口有狗停驻，出任务离开后才能再投'}
                  className="flex-1 rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-medium text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-zinc-700 disabled:text-zinc-500"
                >
                  投放
                </button>
                <button
                  type="button"
                  data-action="recall"
                  disabled={parked === 0}
                  onClick={() => onRecall(d.depotId)}
                  title={parked > 0 ? '回收该口回场最晚的一只停驻犬（忙碌犬不可回收）' : '没有停驻犬可回收'}
                  className="flex-1 rounded border border-zinc-600 px-2 py-0.5 text-[10px] text-zinc-300 transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:border-zinc-700/60 disabled:text-zinc-600"
                >
                  回收
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}