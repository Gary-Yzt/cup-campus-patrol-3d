import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: '多四足机器人校园巡检 | 中国石油大学（北京）',
  icons: { icon: `${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/favicon.svg` },
  description:
    '四足机器人校园巡检：`/patrol` 三维巡检页 + `/patrol/ops` 调度台。Three.js + React + vinext，纯本地运行。',
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
