/**
 * 事件生成：按巡检点分类产出不同「事件类型」，事件类型决定优先级
 *
 * 为什么按分类而不是随机撒：
 *   教学楼的事件是设备/照明/门禁，食堂是燃气/冷藏/排烟，宿舍是用电/漏水/火警。
 *   类别不同 → 事件集合不同 → 优先级分布不同，队列里才会出现「应急总在食堂和宿舍」
 *   这种贴近现实的结构，而不是一堆同质的随机任务。
 *
 * 事件量：北校区 38 个候选点（教学 12 / 宿舍 9 / 行政 8 / 场馆 6 / 食堂 3），
 *   南校 9、东校 13，按「每点每小时事件率」累加后 **北校天然最多**（约 30 : 8 : 11 件/小时）。
 *   这不是硬编码出来的，而是点数与类别的自然结果，测试里锁死这个关系。
 *
 * 全部随机走 mulberry32(seed)：同 seed 同输出，调度日志可复算。
 */

import type { CampusKey } from '../types';

/** 四级的展示与 SLA 元数据（面板、日志、报告共用一份） */
export interface LevelMeta {
  level: number;
  id: string;
  label: string;
  short: string;
  color: string;
  /** 从下达时刻算起的最晚开始处置时间（秒） */
  slaS: number;
  hint: string;
}

export const LEVELS: LevelMeta[] = [
  { level: 0, id: 'emergency', label: '应急', short: 'L0', color: '#dc2626', slaS: 120, hint: '火警 / 燃气 / 医疗求助 → 抢占' },
  { level: 1, id: 'high', label: '高', short: 'L1', color: '#ea580c', slaS: 600, hint: '安防 / 门禁 / 漏水 / 消防通道' },
  { level: 2, id: 'normal', label: '常规', short: 'L2', color: '#2563eb', slaS: 1800, hint: '设备 / 照明 / 排烟 / 卫生' },
  { level: 3, id: 'low', label: '低', short: 'L3', color: '#71717a', slaS: 3600, hint: '抄录 / 耗材 / 秩序 / 噪音' },
];

export const MAX_LEVEL = LEVELS.length - 1;

export function levelMeta(level: number): LevelMeta {
  return LEVELS[Math.max(0, Math.min(MAX_LEVEL, level))];
}

export interface EventTemplate {
  kind: string;
  label: string;
  level: number;
  /** 同类事件内部的相对权重 */
  weight: number;
}

/** 五个建筑类别 → 事件模板表（权重之和不必为 1，抽样时归一化） */
export const EVENT_TEMPLATES: Record<string, EventTemplate[]> = {
  teaching: [
    { kind: 'facility', label: '多媒体设备异常', level: 2, weight: 26 },
    { kind: 'lighting', label: '照明故障', level: 2, weight: 24 },
    { kind: 'access', label: '门禁失效', level: 1, weight: 18 },
    { kind: 'firelane', label: '消防通道堵塞', level: 1, weight: 22 },
    { kind: 'fire', label: '烟雾告警', level: 0, weight: 6 },
  ],
  dorm: [
    { kind: 'power', label: '用电超载', level: 1, weight: 24 },
    { kind: 'water', label: '水管漏水', level: 1, weight: 22 },
    { kind: 'lock', label: '闸机/门锁故障', level: 2, weight: 20 },
    { kind: 'firelane', label: '消防通道占用', level: 1, weight: 16 },
    { kind: 'fire', label: '烟雾告警', level: 0, weight: 6 },
    { kind: 'noise', label: '噪音投诉', level: 3, weight: 10 },
  ],
  dining: [
    { kind: 'gas', label: '燃气泄漏', level: 0, weight: 10 },
    { kind: 'cold', label: '冷藏温度异常', level: 1, weight: 24 },
    { kind: 'exhaust', label: '排烟/油烟异常', level: 2, weight: 22 },
    { kind: 'hygiene', label: '后厨卫生', level: 2, weight: 20 },
    { kind: 'crowd', label: '人员拥挤', level: 1, weight: 14 },
    { kind: 'slip', label: '油污地滑', level: 3, weight: 8 },
  ],
  venue: [
    { kind: 'crowd', label: '观众区拥堵', level: 1, weight: 20 },
    { kind: 'lighting', label: '场地照明', level: 2, weight: 30 },
    { kind: 'equipment', label: '器材损坏', level: 3, weight: 28 },
    { kind: 'rail', label: '看台护栏松动', level: 1, weight: 14 },
    { kind: 'medical', label: '医疗求助', level: 0, weight: 8 },
  ],
  admin: [
    { kind: 'security', label: '安防告警', level: 1, weight: 26 },
    { kind: 'visit', label: '重要来访保障', level: 1, weight: 22 },
    { kind: 'archive', label: '档案/机要安全', level: 1, weight: 16 },
    { kind: 'meeting', label: '会议设备', level: 2, weight: 22 },
    { kind: 'order', label: '门厅秩序', level: 3, weight: 14 },
  ],
};

/** 类别兜底级别（模板缺失时用；报告里的「类别 → 优先级」映射表也引用它） */
export const CLASS_BASE_LEVEL: Record<string, number> = {
  admin: 1,
  teaching: 2,
  dorm: 3,
  venue: 3,
  dining: 3,
};

/**
 * 每点每小时事件率（按类别）
 *
 * 标定依据：3~4 台犬、1.2 m/s、单次处置 90 s，北校驻点到各点平均单程约 250 s，
 * 一台犬每小时约能跑 10 单。按下面的率，北校 ≈ 6.1 件/时（1 犬）、东 ≈ 2.2、南 ≈ 1.6，
 * 面板默认倍率 2 时总量约 20 件/时 —— 北校配 2 犬刚好不吃力，其余校区留余量。
 * 早期版本率定得太高（约 50 件/时），实测一小时后队列积压 36 件、平均等待 8 分钟，
 * 四级队列被 aging 压成一级，演示不出结构。
 */
export const CLASS_RATE_PER_HOUR: Record<string, number> = {
  teaching: 0.18,
  dorm: 0.16,
  dining: 0.32,
  venue: 0.12,
  admin: 0.1,
};

export function classRate(classId: string): number {
  return CLASS_RATE_PER_HOUR[classId] ?? 0.5;
}

export function templatesOf(classId: string): EventTemplate[] {
  const list = EVENT_TEMPLATES[classId];
  if (list && list.length > 0) return list;
  const level = CLASS_BASE_LEVEL[classId] ?? 2;
  return [{ kind: 'generic', label: '常规巡检', level, weight: 1 }];
}

/**
 * 按权重抽一个模板。
 * emergencyScale 只放大 0 级模板的权重（演示时想多看抢占就调大）。
 */
export function sampleTemplate(classId: string, r: number, emergencyScale = 1): EventTemplate {
  const list = templatesOf(classId);
  let total = 0;
  const weights = list.map((t) => {
    const w = t.level === 0 ? t.weight * emergencyScale : t.weight;
    total += w;
    return w;
  });
  let acc = 0;
  const pick = r * total;
  for (let i = 0; i < list.length; i++) {
    acc += weights[i];
    if (pick < acc) return list[i];
  }
  return list[list.length - 1];
}

/** 确定性伪随机（mulberry32）：禁止 Math.random，保证 trace 可复算 */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const CAMPUS_ZH: Record<CampusKey, string> = {
  north: '北校园',
  south: '南校园',
  east: '东校园',
};
