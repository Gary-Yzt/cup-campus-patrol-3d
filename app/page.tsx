'use client';

import { useEffect } from 'react';

// 本项目只保留巡检功能：访问根地址时直接进入三维巡检页（本地开发和静态站点都适用）
export default function Home() {
  const go = () => window.location.replace('./patrol/');
  useEffect(() => {
    go();
  }, []);
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        fontFamily: 'sans-serif',
        color: '#374151',
      }}
    >
      <p>正在进入多四足机器人校园巡检…</p>
      <button
        type="button"
        onClick={go}
        style={{ color: '#0891b2', background: 'none', border: 'none', cursor: 'pointer', fontSize: 16 }}
      >
        如果没有自动跳转，请点击这里进入
      </button>
    </main>
  );
}
