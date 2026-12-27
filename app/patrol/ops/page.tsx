import type { Metadata } from 'next';
import { OpsConsole } from '@/components/patrol/ops/ops-console';

export const metadata: Metadata = {
  title: '调度内核 · 任务队列控制台 | 中国石油大学（北京）',
  description:
    '四足机器人校园巡检的后端调度台：事件生成、四级优先队列（应急/高/常规/低）、应急抢占与挂起恢复、哈希去重、环形调度日志。与校园三维界面分离，可并排投屏。',
};

export default function OpsPage() {
  return <OpsConsole />;
}
