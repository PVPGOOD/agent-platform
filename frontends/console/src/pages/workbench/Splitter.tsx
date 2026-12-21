import { useRef, useState } from "react";
export function useRatio(key: string, fallback: number, min: number, max: number) {
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  const [value, setValue] = useState(() => {
    try {
      return clamp(Number(localStorage.getItem("wb." + key)) || fallback);
    } catch {
      return fallback;
    }
  });
  function change(next: number) {
    const n = clamp(Math.round(next));
    setValue(n);
    try {
      localStorage.setItem("wb." + key, String(n));
    } catch {
      /* session only */
    }
  }
  return { value, min, max, change, reset: () => change(fallback) };
}
type Props = ReturnType<typeof useRatio> & {
  label: string;
  extent?: number;
  horizontal?: boolean;
  reverse?: boolean;
};
export function Splitter({
  extent,
  value,
  min,
  max,
  change,
  reset,
  label,
  horizontal,
  reverse,
}: Props) {
  const drag = useRef({ start: 0, value: 0, size: 1 });
  const sign = reverse ? -1 : 1;
  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation={horizontal ? "horizontal" : "vertical"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      title={label + " · 双击还原"}
      tabIndex={0}
      className="wb-divider"
      onDoubleClick={reset}
      onKeyDown={(e) => {
        if (e.key === "Home") reset();
        else if (e.key === (horizontal ? "ArrowUp" : "ArrowLeft")) change(value - 2 * sign);
        else if (e.key === (horizontal ? "ArrowDown" : "ArrowRight")) change(value + 2 * sign);
        else return;
        e.preventDefault();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const p = e.currentTarget.parentElement!;
        drag.current = {
          start: horizontal ? e.clientY : e.clientX,
          value,
          size: extent ?? (horizontal ? p.clientHeight : p.clientWidth),
        };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const d = drag.current;
        change(d.value + (sign * ((horizontal ? e.clientY : e.clientX) - d.start) * 100) / d.size);
      }}
    />
  );
}
