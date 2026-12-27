'use client';

import type { RobotHudState, RobotStatus } from '@/lib/patrol';

const STATUS: Record<RobotStatus, { label: string; cls: string }> = {
  standby: { label: '未启动', cls: 'bg-zinc-400' },
  idle: { label: '待命', cls: 'bg-zinc-400' },
  travel: { label: '行驶中', cls: 'bg-sky-500' },
  wait: { label: '等待中', cls: 'bg-amber-500' },
  service: { label: '检查中', cls: 'bg-emerald-500' },
  yield: { label: '让行中', cls: 'bg-rose-500' },
  return: { label: '返回中', cls: 'bg-violet-500' },
  done: { label: '已完成', cls: 'bg-indigo-500' },
};

function Bar({ value, color }: { value: number; color: string }) {
  return (
    <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-200">
      <div
        className="h-full rounded-full transition-[width] duration-200"
        style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%`, backgroundColor: color }}
      />
    </div>
  );
}

/**
 * 机器狗状态卡
 * 点卡片切到该犬的第三人称跟随；再点一次（或「上帝视角」）回到全局视角。
 */
export function RobotCards({
  robots,
  started,
  followId,
  onFollow,
}: {
  robots: RobotHudState[];
  started: boolean;
  followId: number | null;
  onFollow: (id: number | null) => void;
}) {
  if (robots.length === 0) {
    return (
      <div className="rounded-xl bg-white/92 px-3 py-2 text-[11px] text-zinc-500 shadow-md backdrop-blur">
        暂无可派犬（请先选择巡检点，或检查 K 是否足够覆盖所选校区）
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-white/92 p-2 shadow-md backdrop-blur">
      <div className="mb-1 flex items-center gap-2 px-0.5">
        <span className="text-[10px] font-semibold text-zinc-500">机器狗状态</span>
        {followId === null ? (
          <span className="ml-auto text-[9px] text-zinc-400">点卡片可第三人称跟随</span>
        ) : (
          <button
            type="button"
            onClick={() => onFollow(null)}
            className="ml-auto rounded bg-zinc-900/85 px-1.5 py-[1px] text-[9px] text-white transition hover:bg-zinc-900"
          >
            ← 上帝视角
          </button>
        )}
      </div>
      <div className="space-y-1.5">
        {robots.map((r) => {
          const idle = r.stopsTotal === 0;
          const st = !started
            ? STATUS.standby
            : idle
              ? { label: '待命', cls: 'bg-zinc-400' }
              : STATUS[r.status];
          const following = followId === r.robotId;
          return (
            <button
              key={r.robotId}
              type="button"
              onClick={() => onFollow(following ? null : r.robotId)}
              title={following ? '点击回到上帝视角' : '点击切换到该犬的第三人称视角'}
              className={`block w-full rounded-lg px-2 py-1.5 text-left ring-1 transition ${
                following
                  ? 'bg-sky-50 ring-2 ring-sky-500'
                  : 'bg-white/85 ring-zinc-200/70 hover:bg-white hover:ring-zinc-300'
              }`}
            >
              <div className="flex items-center gap-1.5">
                <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: r.color }} />
                <span className="text-[11px] font-semibold text-zinc-800">
                  #{r.robotId + 1} {r.campusName}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  {following && (
                    <span className="rounded bg-sky-500 px-1 py-[1px] text-[9px] text-white">跟随中</span>
                  )}
                  <span className={`rounded px-1 py-[1px] text-[9px] text-white ${st.cls}`}>{st.label}</span>
                </span>
              </div>

              <div className="mt-0.5 flex items-baseline gap-1.5">
                <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-600" title={r.positionLabel}>
                  {idle && started ? '待命 · 无任务' : r.positionLabel}
                </span>
                <span className="shrink-0 text-[9px] tabular-nums text-zinc-400">
                  {r.speedMps.toFixed(1)} m/s
                </span>
              </div>

              <div className="mt-1 flex items-center gap-1.5 text-[9px] tabular-nums text-zinc-400">
                <span className="w-[52px] shrink-0">
                  {r.stopsDone}/{r.stopsTotal} 巡检
                </span>
                <Bar value={r.progress} color={r.color} />
              </div>

              {r.teamNote && (
                <div className="mt-0.5 truncate text-[9px] text-rose-600/90" title={r.teamNote}>
                  ⇄ {r.teamNote}
                </div>
              )}

              {r.returnProgress > 0 && (
                <div className="mt-0.5 flex items-center gap-1.5 text-[9px] tabular-nums text-zinc-400">
                  <span className="w-[52px] shrink-0">返程</span>
                  <Bar value={r.returnProgress} color="#8b5cf6" />
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
