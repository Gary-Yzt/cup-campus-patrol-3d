'use client';

import { Button } from '@/components/ui/button';
import { Slider } from './ui-bits';

interface Props {
  started: boolean;
  playing: boolean;
  speed: number;
  simTimeS: number;
  makespanS: number;
  animationEndS: number;
  k: number;
  hardCount: number;
  softCount: number;
  selectionCount: number;
  speedMps: number;
  /** 调度台接管中：主控与倍速转发后端，仅本地选点/犬数失效 */
  opsControlled?: boolean;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onSpeed: (v: number) => void;
  onK: (k: number) => void;
}

function fmt(s: number): string {
  if (!Number.isFinite(s)) return '--:--';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

/** 操作台：启动 / 暂停 / 结束 + 倍速滑块 + 三个时刻 + 犬数 */
export function ConsolePanel({
  started,
  playing,
  speed,
  simTimeS,
  makespanS,
  animationEndS,
  k,
  hardCount,
  softCount,
  selectionCount,
  speedMps,
  opsControlled = false,
  onStart,
  onPause,
  onResume,
  onStop,
  onSpeed,
  onK,
}: Props) {
  const blocked = selectionCount === 0 || hardCount > 0;
  const pct = animationEndS > 0 ? Math.min(100, (simTimeS / animationEndS) * 100) : 0;
  const mkPct = animationEndS > 0 && Number.isFinite(makespanS) ? (makespanS / animationEndS) * 100 : 0;

  return (
    <section className="shrink-0 rounded-xl bg-white/92 px-3 py-2 shadow-md backdrop-blur">
      {opsControlled && (
        <div className="mb-1.5 rounded-md bg-emerald-50 px-2 py-1 text-[10px] leading-snug text-emerald-700 ring-1 ring-emerald-200">
          由调度台接管：下方主控与倍速直接控制后端；结束后或关闭调度台回本地模式
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <Button
          size="sm"
          className="flex-1"
          disabled={!opsControlled && blocked}
          onClick={!started ? onStart : playing ? onPause : onResume}
        >
          {!started ? '▶ 启动巡检' : playing ? '⏸ 暂停' : '▶ 继续'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!opsControlled && !started}
          onClick={onStop}
          className="text-red-600"
        >
          ■ 结束
        </Button>
        <div className="flex items-center gap-0.5 rounded-md bg-zinc-100 px-1 py-0.5">
          {[3, 4].map((n) => (
            <button
              key={n}
              type="button"
              disabled={opsControlled}
              onClick={() => onK(n)}
              className={`rounded px-1 py-0.5 text-[10px] tabular-nums transition ${
                k === n ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'
              } ${opsControlled ? 'cursor-not-allowed opacity-50' : ''}`}
            >
              K{n}
            </button>
          ))}
        </div>
        {/* 后端调度台：独立路由，新窗口打开，方便与地图并排演示 */}
        <a
          href="/patrol/ops?from=map&autostart=0"
          target="_blank"
          rel="noreferrer"
          className="shrink-0 rounded-md border border-zinc-300 px-1.5 py-1 text-[10px] text-zinc-600 transition hover:border-zinc-400 hover:bg-white hover:text-zinc-900"
          title="打开后端调度台：事件生成 + 四级优先队列 + 应急抢占 + 调度日志（与地图分离）"
        >
          调度台 ↗
        </a>
      </div>

      <div className="mt-2 flex items-center gap-2">
        <span className="shrink-0 text-[10px] text-zinc-400">倍速</span>
        <div className="min-w-0 flex-1">
          <Slider
            value={speed}
            min={1}
            max={10}
            step={0.5}
            onChange={onSpeed}
            ariaLabel="仿真倍速"
          />
        </div>
        <span className="w-8 shrink-0 text-right text-[11px] font-semibold tabular-nums text-zinc-700">
          {speed.toFixed(1)}×
        </span>
      </div>

      <div className="mt-1.5">
        <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-200">
          <div className="h-full rounded-full bg-sky-500 transition-[width] duration-150" style={{ width: `${pct}%` }} />
          {mkPct > 0 && mkPct < 100 && (
            <span
              className="absolute top-0 h-full w-[2px] bg-zinc-500/70"
              style={{ left: `${mkPct}%` }}
              title="巡检完成时刻"
            />
          )}
        </div>
        {opsControlled ? (
          <div className="mt-1 text-[10px] text-zinc-500">
            仿真时刻 <b className="text-zinc-800">{fmt(simTimeS)}</b>
            <span className="ml-1 text-zinc-400">· 本地时刻表（巡检完成 / 全部归位）不参与调度</span>
          </div>
        ) : (
          <div className="mt-1 grid grid-cols-3 gap-1 text-[10px] tabular-nums">
            <span className="text-zinc-500">
              仿真 <b className="text-zinc-800">{fmt(simTimeS)}</b>
            </span>
            <span className="text-zinc-500">
              巡检完成 <b className="text-zinc-800">{fmt(makespanS)}</b>
            </span>
            <span className="text-right text-zinc-500">
              全部归位 <b className="text-zinc-800">{fmt(animationEndS)}</b>
            </span>
          </div>
        )}
      </div>

      <div className="mt-1 flex items-center gap-2 text-[10px] text-zinc-400">
        <span>巡航 {speedMps.toFixed(1)} m/s</span>
        <span className="text-zinc-300">·</span>
        <span>{selectionCount} 个点</span>
        {softCount > 0 && <span className="text-amber-600">{softCount} 处软违约</span>}
        {selectionCount === 0 && <span className="text-red-500">请先勾选巡检点</span>}
      </div>
    </section>
  );
}
