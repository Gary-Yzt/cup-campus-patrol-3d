'use client';

import type { ReactNode } from 'react';

/** 原生复选框行（不引第三方组件，靠 accent-color 统一配色） */
export function CheckRow({
  checked,
  onChange,
  label,
  title,
  hint,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  title?: string;
  hint?: ReactNode;
}) {
  return (
    <label
      className="flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-[3px] hover:bg-zinc-100/80"
      title={title}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onChange}
        className="size-3 shrink-0 cursor-pointer accent-orange-500"
      />
      <span className="min-w-0 flex-1 truncate text-[11.5px] leading-tight text-zinc-700">{label}</span>
      {hint}
    </label>
  );
}

/** 原生倍速滑块（1×–10×） */
export function Slider({
  value,
  min,
  max,
  step,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      aria-label={ariaLabel}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value))}
      className={`h-1.5 w-full appearance-none rounded-full bg-zinc-200 accent-sky-600 ${
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
      }`}
    />
  );
}
