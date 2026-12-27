import type { Metadata } from 'next';
import { PatrolHud } from '@/components/patrol-hud';

export const metadata: Metadata = {
  title: '多四足机器人校园巡检控制台 | 中国石油大学（北京）',
  description:
    '三台四足机器狗在中国石油大学（北京）北/南/东三个校区的巡检演示：自选巡检点、带时间窗路径规划（VRPTW）、K=2 不可行、K=3 可行，巡检后自动返回出发点。',
};

export default function PatrolPage() {
  return <PatrolHud />;
}
