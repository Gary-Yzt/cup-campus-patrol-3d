'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildAgents } from '@/lib/patrol/catalog';
import { LEVELS, OpsKernel, type OpsSnapshot, type PatrolHistory } from '@/lib/patrol/queue';
import { loadOpsDataset, type OpsDataset } from '@/lib/patrol/ops-data';
import {
  OPS_CHANNEL_NAME,
  OPS_HEARTBEAT_MS,
  OpsBroadcaster,
  reduceOpsControl,
  type OpsBroadcastMeta,
  type OpsControl,
} from '@/lib/patrol/ops-link';
import type { CampusKey } from '@/lib/patrol/types';
import { OpsQueue, OpsRobots, OpsTrace } from './ops-panels';
import { OpsHistory } from './history-panel';
import { OpsAssign } from './assign-panel';

const SEED_DEFAULT = 20261031;

const CAMPUS_OPTIONS: Array<{ key: CampusKey; label: string }> = [
  { key: 'north', label: '北校园' },
  { key: 'south', label: '南校园' },
  { key: 'east', label: '东校园' },
];

function fmtClock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 3600)
    .toString()
    .padStart(2, '0')}:${Math.floor((t % 3600) / 60)
    .toString()
    .padStart(2, '0')}:${(t % 60).toString().padStart(2, '0')}`;
}

/**
 * 调度内核控制台（后端）
 *
 * 与校园三维界面完全分离：独立路由 /patrol/ops，不加载 three.js、不画地图，
 * 只做「队列 + 犬 + 日志」三件事，方便课上把两个窗口并排放。
 *
 * 内核状态全部放在 ref 里、由 rAF 循环驱动，React 只以 8 Hz 渲染快照：
 * 每帧 setState 会把主线程拖死（三维页踩过同样的坑）。
 */
export function OpsConsole() {
  const [data, setData] = useState<OpsDataset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<OpsSnapshot | null>(null);
  const [history, setHistory] = useState<PatrolHistory | null>(null);
  /** 直接打开默认自动运行；地图入口 ?autostart=0 在挂载后切为待命 */
  const [running, setRunning] = useState(true);
  const [ended, setEnded] = useState(false);
  /** 用户选择的仿真倍速：与事件率倍率相互独立，默认 1× */
  const [speed, setSpeed] = useState(1);
  const [rateScale, setRateScale] = useState(3);
  const [emgScale, setEmgScale] = useState(1.5);
  const [seed, setSeed] = useState(SEED_DEFAULT);
  /** 自定义应急：校区 → 点位 → 名称 → 级别（默认 L0） */
  const [emgCampus, setEmgCampus] = useState<CampusKey>('north');
  const [emgPointId, setEmgPointId] = useState('');
  const [emgLabel, setEmgLabel] = useState('自定义应急');
  const [emgLevel, setEmgLevel] = useState(0);
  /** 地图联动广播是否可用（BroadcastChannel 缺失时给出提示） */
  const [linkReady, setLinkReady] = useState(false);

  const kernelRef = useRef<OpsKernel | null>(null);
  const dataRef = useRef<OpsDataset | null>(null);
  const runningRef = useRef(true);
  const endedRef = useRef(false);
  const speedRef = useRef(1);
  const rateRef = useRef(rateScale);
  const emgRef = useRef(emgScale);
  const seedRef = useRef(seed);
  /** 需要重建内核（数据 / seed 变了）；犬数由地图投放面板增量管理，不再触发重建 */
  const dirtyRef = useRef(false);

  /** 本页按钮与地图 control 消息走同一个动作入口，避免两套状态语义 */
  const applyControl = useCallback((control: OpsControl) => {
    const previous = { running: runningRef.current, ended: endedRef.current, speed: speedRef.current };
    const next = reduceOpsControl(previous, control);
    const k = kernelRef.current;
    if (control.action === 'start' && previous.ended && k) {
      k.reset(seedRef.current);
      k.setParams({ rateScale: rateRef.current, emergencyScale: emgRef.current });
    }
    // 投放/回收：增量增删犬，不重建内核、不清仿真时钟与队列日志
    if (k && control.depotId) {
      if (control.action === 'deploy') k.deployAt(control.depotId);
      else if (control.action === 'recall') k.recallAt(control.depotId);
    }
    runningRef.current = next.running;
    endedRef.current = next.ended;
    speedRef.current = next.speed;
    setRunning(next.running);
    setEnded(next.ended);
    setSpeed(next.speed);
    if (k) setSnap(k.snapshot());
  }, []);

  // 地图入口明确不自动开始；直接打开 /patrol/ops 保持默认自动运行
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('autostart') === '0') {
      applyControl({ action: 'pause' });
    }
  }, [applyControl]);

  // ref 只在 effect/动作回调里写（React Compiler 规则：渲染期不得读写 ref）
  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  useEffect(() => {
    endedRef.current = ended;
  }, [ended]);

  useEffect(() => {
    speedRef.current = speed;
  }, [speed]);

  useEffect(() => {
    rateRef.current = rateScale;
    kernelRef.current?.setParams({ rateScale });
  }, [rateScale]);

  useEffect(() => {
    emgRef.current = emgScale;
    kernelRef.current?.setParams({ emergencyScale: emgScale });
  }, [emgScale]);

  useEffect(() => {
    seedRef.current = seed;
    dirtyRef.current = true;
  }, [seed]);

  // 载入数据（只拉路网与点位，几百 KB）
  useEffect(() => {
    const ctl = new AbortController();
    loadOpsDataset(ctl.signal)
      .then((ds) => {
        dataRef.current = ds;
        setData(ds);
        dirtyRef.current = true;
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => ctl.abort();
  }, []);

  // 驱动：用户选择的 speed 同时缩放内核时钟、任务进度、事件生成和地图犬速。
  // 同一循环里做跨页广播：8 Hz 快照 + 1 Hz 心跳（暂停/结束也发，关闭页面才停）
  //
  // 用 setInterval 而不是 requestAnimationFrame：浏览器会**暂停隐藏标签页的 rAF**，
  // 一旦用户切到地图页（调度台在后台），心跳就会断，地图误判离线、事件也停止生成。
  // 定时器在后台最多被压到 ~1 Hz，对 1 s 心跳和「按真实时间推进」都够用。
  useEffect(() => {
    const bus = new OpsBroadcaster(OPS_CHANNEL_NAME, applyControl);
    bus.hello();
    let announced = false;
    let last = performance.now();
    let lastPush = 0;
    let lastBeat = 0;
    let meta: OpsBroadcastMeta | null = null;
    const tick = () => {
      const now = performance.now();
      // 后台被节流时 dt 会变大，这里按真实经过时间补上，仿真时间不丢
      const dtReal = Math.min(2, (now - last) / 1000);
      last = now;

      // 首帧再报「广播是否可用」：避免在 effect 体内同步 setState
      if (!announced) {
        announced = true;
        setLinkReady(bus.supported);
      }

      if (dirtyRef.current && dataRef.current) {
        const ds = dataRef.current;
        const k = new OpsKernel({
          graphs: ds.graphs,
          points: ds.points,
          agents: buildAgents(4, ds.depots),
          depots: ds.depots,
          speedMps: ds.speedMps,
          serviceS: ds.serviceS,
          seed: seedRef.current,
          // 调度台演示页默认开启堆评分分配（并保留片区归属加分）；内核默认仍为 false，旧派单/旧日志逐位不变
          params: { subareaAssign: true, heapAssign: true },
        });
        k.setParams({ rateScale: rateRef.current, emergencyScale: emgRef.current });
        kernelRef.current = k;
        setHistory(k.historyIndex());
        dirtyRef.current = false;
      }

      const k = kernelRef.current;
      if (!k) return;
      if (runningRef.current && !endedRef.current) k.advance(dtReal * speedRef.current);

      if (now - lastPush > 120) {
        lastPush = now;
        const s = k.snapshot();
        setSnap(s);
        meta = {
          tS: s.tS,
          running: runningRef.current,
          speed: speedRef.current,
          robotCount: s.robots.length,
          ended: endedRef.current,
        };
        bus.publishSnapshot(s, meta);
      }
      if (now - lastBeat > OPS_HEARTBEAT_MS) {
        lastBeat = now;
        bus.heartbeat(
          meta ?? {
            tS: k.timeS,
            running: runningRef.current,
            speed: speedRef.current,
            robotCount: 0,
            ended: endedRef.current,
          },
        );
      }
    };
    const timer = setInterval(tick, 120);
    // 切回前台立刻补一拍，避免刚回来时界面是旧的
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);

    // 正常关页的快速通道；真正的离线判定在地图侧的心跳超时
    const onPageHide = () => bus.close();
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      clearInterval(timer);
      bus.close();
    };
  }, [applyControl]);

  const step = useCallback((seconds: number) => {
    const k = kernelRef.current;
    if (!k || endedRef.current) return;
    k.advance(seconds);
    setSnap(k.snapshot());
  }, []);

  const toggleHeap = useCallback(() => {
    const k = kernelRef.current;
    if (!k) return;
    k.setParams({ heapAssign: !k.paramsView.heapAssign });
    setSnap(k.snapshot());
  }, []);

  const faultRobot = useCallback((robotId: number) => {
    const k = kernelRef.current;
    if (!k) return;
    if (k.faultRobot(robotId)) setSnap(k.snapshot());
  }, []);

  const reset = useCallback(() => {
    const k = kernelRef.current;
    if (!k) return;
    k.reset(seedRef.current);
    k.setParams({ rateScale: rateRef.current, emergencyScale: emgRef.current });
    runningRef.current = true;
    endedRef.current = false;
    setRunning(true);
    setEnded(false);
    setSnap(k.snapshot());
  }, []);

  const inject = useCallback(() => {
    const k = kernelRef.current;
    if (!k || endedRef.current) return;
    const t = k.inject();
    setSnap(k.snapshot());
    if (!t) setError('注入失败：没有可用的巡检点');
  }, []);

  const emgPoints = useMemo(
    () => (data ? data.points.filter((p) => p.campus === emgCampus) : []),
    [data, emgCampus],
  );

  // 换校区后原来选的点不在本校区，自动落到本校区最近的第一个点
  const emgPointValid = emgPoints.some((p) => p.id === emgPointId);
  const emgPointValue = emgPointValid ? emgPointId : (emgPoints[0]?.id ?? '');

  /** 自定义应急：指定校区点位 + 名称 + 级别（默认 L0），插入后立即触发抢占与重分配 */
  const injectCustom = useCallback(() => {
    const k = kernelRef.current;
    if (!k || endedRef.current) return;
    if (!emgPointValue) {
      setError('请先选择要插入应急的点位');
      return;
    }
    const t = k.injectTask(emgPointValue, emgLevel, emgLabel.trim() || '自定义应急');
    setSnap(k.snapshot());
    if (!t) setError('插入失败：该点位不可达');
  }, [emgPointValue, emgLabel, emgLevel]);

  const exportTrace = useCallback(() => {
    const k = kernelRef.current;
    if (!k) return;
    const blob = new Blob([k.traceJsonl()], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dispatch-trace-seed${seedRef.current}.jsonl`;
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  if (error) {
    return (
      <div className="flex h-dvh items-center justify-center bg-zinc-950 p-8 text-[13px] text-rose-400">
        调度面板加载失败：{error}
      </div>
    );
  }

  return (
    <div className="flex h-dvh flex-col bg-zinc-950 text-zinc-200">
      {/* 顶栏：时钟 + 主控 */}
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-zinc-800 px-3 py-2">
        <div className="min-w-0">
          <h1 className="flex items-center gap-1.5 text-[13px] font-semibold leading-tight text-zinc-100">
            调度内核 · 任务队列控制台
            <span
              className={`rounded px-1 py-px text-[9px] font-normal ${
                linkReady ? 'bg-emerald-500/15 text-emerald-400' : 'bg-zinc-800 text-zinc-500'
              }`}
              title={
                linkReady
                  ? '通过 BroadcastChannel 向 /patrol 地图广播快照与心跳；关闭本页后地图会在 3.5 s 内回到本地模式'
                  : '当前浏览器不支持 BroadcastChannel，地图无法跟随调度'
              }
            >
              {linkReady ? '地图联动 · 广播中' : '地图联动不可用'}
            </span>
          </h1>
          <p className="text-[10px] leading-tight text-zinc-500">
            {ended
              ? '本轮调度已结束 · 事件生成与仿真推进均已停止，可重新开始'
              : running
                ? '运行中 · 默认 1× · 地图可双向控制暂停、结束与仿真倍速'
                : 'paused / 待命 · 仍广播快照与心跳，点击继续后开始生成事件'}
          </p>
        </div>

        <div className="ml-2 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-[15px] tabular-nums text-emerald-400">
          {snap ? fmtClock(snap.tS) : '--:--:--'}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => applyControl({ action: ended ? 'start' : running ? 'pause' : 'resume' })}
            className={`rounded px-2.5 py-1 text-[11px] font-medium ${
              running ? 'bg-amber-500/20 text-amber-300' : 'bg-emerald-600 text-white hover:bg-emerald-500'
            }`}
            title="暂停保留地图联动与周期快照；结束后可用开始动作重置并重新运行"
          >
            {ended ? '▶ 重新开始' : running ? '⏸ 暂停仿真' : '▶ 继续仿真'}
          </button>
          <button
            type="button"
            onClick={() => applyControl({ action: 'stop' })}
            disabled={ended}
            className="rounded border border-rose-800 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-950/50 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:text-zinc-600"
          >
            ■ 结束
          </button>
          <button
            type="button"
            onClick={() => step(30)}
            disabled={ended}
            className="rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:text-zinc-600"
          >
            ⏭ +30s
          </button>
          <button
            type="button"
            onClick={reset}
            className="rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
          >
            ↺ 重置
          </button>
          <button
            type="button"
            onClick={exportTrace}
            className="rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
          >
            ⇩ JSONL
          </button>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Control label="仿真倍速" value={`${speed.toFixed(1)}×`}>
            <input
              type="range"
              min={1}
              max={10}
              step={0.5}
              value={speed}
              onChange={(e) => applyControl({ action: 'setSpeed', speed: Number(e.target.value) })}
              className="w-20 accent-sky-500"
              aria-label="仿真倍速"
            />
          </Control>
          <Control label="事件倍率" value={rateScale.toFixed(1)}>
            <input
              type="range"
              min={0.5}
              max={6}
              step={0.5}
              value={rateScale}
              onChange={(e) => setRateScale(Number(e.target.value))}
              className="w-20 accent-emerald-500"
              aria-label="事件率倍率"
            />
          </Control>
          <Control label="应急倍率" value={emgScale.toFixed(1)}>
            <input
              type="range"
              min={0}
              max={4}
              step={0.5}
              value={emgScale}
              onChange={(e) => setEmgScale(Number(e.target.value))}
              className="w-16 accent-rose-500"
              aria-label="应急事件权重倍率"
            />
          </Control>
          <div
            className="rounded bg-zinc-900 px-2 py-1 font-mono text-[11px] tabular-nums text-zinc-300"
            title="在场犬数由地图右侧投放面板管理（投放/回收）；本页只读"
          >
            在场 {snap ? snap.robots.length : 4} 犬
          </div>
          <label className="flex items-center gap-1 text-[10px] text-zinc-500">
            seed
            <input
              type="number"
              value={seed}
              onChange={(e) => setSeed(Number(e.target.value) || 0)}
              className="w-[76px] rounded border border-zinc-700 bg-zinc-900 px-1 py-0.5 font-mono text-[10px] text-zinc-300"
            />
          </label>
          <Link
            href="/patrol"
            className="rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
          >
            ← 返回地图
          </Link>
        </div>
      </header>

      {/* 应急插入条：随机 / 自定义（校区 + 点位 + 名称 + 级别，默认 L0） */}
      <section className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-800 bg-zinc-900/40 px-3 py-1.5">
        <span className="text-[10px] font-semibold text-rose-300">应急插入</span>
        <button
          type="button"
          onClick={inject}
          disabled={ended}
          className="rounded border border-rose-700/60 bg-rose-950/40 px-2 py-0.5 text-[11px] text-rose-300 hover:bg-rose-900/40 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-600"
          title="随机挑一个可达巡检点，立刻生成一条 L0 应急并触发抢占"
        >
          ⚡ 随机应急
        </button>

        <span className="mx-1 h-4 w-px bg-zinc-800" />

        <select
          aria-label="应急校区"
          value={emgCampus}
          onChange={(e) => setEmgCampus(e.target.value as CampusKey)}
          className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-200"
        >
          {CAMPUS_OPTIONS.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
        <select
          aria-label="应急点位"
          value={emgPointValue}
          onChange={(e) => setEmgPointId(e.target.value)}
          className="max-w-[190px] rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-200"
        >
          {emgPoints.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.classLabel}
            </option>
          ))}
          {emgPoints.length === 0 && <option value="">（本校区无可达点位）</option>}
        </select>
        <input
          aria-label="应急名称"
          value={emgLabel}
          onChange={(e) => setEmgLabel(e.target.value)}
          placeholder="事件名称"
          className="w-[120px] rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-200"
        />
        <select
          aria-label="应急级别"
          value={emgLevel}
          onChange={(e) => setEmgLevel(Number(e.target.value))}
          className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-200"
          title="默认 L0（应急）；L1~L3 为普通任务"
        >
          {LEVELS.map((lv) => (
            <option key={lv.level} value={lv.level}>
              L{lv.level} · {lv.short}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={injectCustom}
          disabled={!emgPointValue || ended}
          className="rounded bg-rose-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:bg-zinc-700 disabled:text-zinc-400"
          title="按所选点位与级别插入应急；地图上的犬会立刻改道/重新分配"
        >
          插入自定义应急
        </button>
        <span className="text-[10px] text-zinc-500">
          插入后立即抢占行驶段，被抢任务挂起、处置完成后 LIFO 恢复
        </span>
      </section>

      {!data || !snap ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-zinc-500">正在加载路网与点位…</div>
      ) : (
        <main className="grid min-h-0 flex-1 grid-cols-[minmax(280px,1fr)_360px_minmax(320px,1.05fr)] grid-rows-[minmax(0,1fr)] gap-2 p-2">
          <OpsQueue snap={snap} />
          <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
            <OpsRobots snap={snap} onFault={faultRobot} />
            <OpsAssign snap={snap} onToggleHeap={toggleHeap} />
          </div>
          <div className="grid min-h-0 grid-rows-[minmax(0,55fr)_minmax(0,45fr)] gap-2">
            <OpsTrace snap={snap} />
            <OpsHistory history={history} nowS={snap.tS} points={data.points} />
          </div>
        </main>
      )}

      <footer className="shrink-0 border-t border-zinc-800 px-3 py-1 text-[10px] text-zinc-500">
        开局 4 犬全满（北 2 · 南 1 · 东 1）· 犬数由地图投放面板管理 · 巡航 {(data?.speedMps ?? 1.2).toFixed(1)} m/s · 单次处置{' '}
        {(data?.serviceS ?? 90).toFixed(0)} s · 同一 seed 下日志可逐条复算 · 规则：服务段为临界区不可抢占，挂起任务 LIFO 恢复并重新寻路
      </footer>
    </div>
  );
}

function Control({ label, value, children }: { label: string; value: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-[10px] text-zinc-500">{label}</span>
      {children}
      <span className="w-8 font-mono text-[10px] tabular-nums text-zinc-300">{value}</span>
    </div>
  );
}
