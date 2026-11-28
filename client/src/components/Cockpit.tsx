// Driver's-eye instrument cluster for the vehicle shown in the 3D view:
// steering wheel, speedometer, accelerator / brake pedals, gear selector and
// turn signals - exactly what the controller commands this frame, and who is
// in control (AI model, code assist, Path B override, safety operator, or AI OFF).

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { VehicleControls } from '../../../shared/types';
import { DECISION_COLOR } from '../lib/format';
import { useLive } from '../lib/store';
import { cx } from './ui';

const MODE_STYLE: Record<VehicleControls['mode'], { bg: string; dot: string; title: string }> = {
  ai: { bg: 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/30', dot: 'bg-emerald-400', title: 'AI driving' },
  code: { bg: 'bg-sky-500/15 text-sky-200 ring-sky-400/30', dot: 'bg-sky-400', title: 'Code assist driving' },
  ai_minimal_risk: { bg: 'bg-amber-500/15 text-amber-200 ring-amber-400/30', dot: 'bg-amber-400', title: 'AI - minimal-risk mode' },
  ai_emergency: { bg: 'bg-red-500/20 text-red-200 ring-red-400/40', dot: 'bg-red-400', title: 'AI emergency brake' },
  path_b: { bg: 'bg-red-600/30 text-red-100 ring-red-400/60', dot: 'bg-red-400', title: 'PATH B OVERRIDE' },
  operator: { bg: 'bg-violet-500/20 text-violet-200 ring-violet-400/40', dot: 'bg-violet-400', title: 'Safety operator' },
  ai_off: { bg: 'bg-orange-500/20 text-orange-200 ring-orange-400/40', dot: 'bg-orange-400', title: 'AI OFF' },
  incident: { bg: 'bg-slate-500/30 text-slate-200 ring-slate-400/40', dot: 'bg-slate-300', title: 'Stopped' },
  parking: { bg: 'bg-sky-500/20 text-sky-200 ring-sky-400/40', dot: 'bg-sky-400', title: 'Parking skill' },
};

function SteeringWheel({ deg }: { deg: number }) {
  const side = deg > 3 ? 'left' : deg < -3 ? 'right' : 'straight';
  return (
    <div className="flex flex-col items-center">
      <div className="h-[150px] w-[150px]" style={{ transform: `rotate(${-deg}deg)`, transition: 'transform 140ms linear' }}>
        <svg viewBox="-100 -100 200 200" className="h-full w-full">
          <circle r="84" fill="none" stroke="#1e293b" strokeWidth="18" />
          <circle r="84" fill="none" stroke="#475569" strokeWidth="2" strokeDasharray="2 6" />
          <circle r="93" fill="none" stroke="#0b1220" strokeWidth="1.5" />
          {/* spokes: left, right, bottom */}
          <path d="M -26 4 L -78 14" stroke="#334155" strokeWidth="14" strokeLinecap="round" />
          <path d="M 26 4 L 78 14" stroke="#334155" strokeWidth="14" strokeLinecap="round" />
          <path d="M 0 28 L 0 78" stroke="#334155" strokeWidth="14" strokeLinecap="round" />
          <circle r="30" fill="#0f172a" stroke="#334155" strokeWidth="3" />
          <text y="6" textAnchor="middle" fontSize="16" fontWeight="700" fill="#2dd4bf">
            AI
          </text>
          {/* 12 o'clock marker shows how far the wheel is turned */}
          <rect x="-5" y="-101" width="10" height="20" rx="3" fill="#2dd4bf" />
        </svg>
      </div>
      <div className="mt-1 text-center text-xs text-slate-300">
        <span className="font-semibold text-white tabular">{Math.abs(deg).toFixed(0)}°</span> {side}
      </div>
    </div>
  );
}

function polar(r: number, angDeg: number) {
  const a = ((angDeg - 90) * Math.PI) / 180;
  return { x: r * Math.cos(a), y: r * Math.sin(a) };
}

function arc(r: number, from: number, to: number) {
  const p0 = polar(r, from);
  const p1 = polar(r, to);
  return `M ${p0.x} ${p0.y} A ${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${p1.x} ${p1.y}`;
}

function Speedometer({ kmh, limit, decision }: { kmh: number; limit: number; decision: string }) {
  const max = limit > 60 ? 120 : 80;
  const A0 = -120;
  const A1 = 120;
  const ang = (v: number) => A0 + (Math.min(max, Math.max(0, v)) / max) * (A1 - A0);
  const needle = polar(70, ang(kmh));
  const ticks: ReactNode[] = [];
  for (let v = 0; v <= max; v += 10) {
    const a = ang(v);
    const p0 = polar(v % 20 === 0 ? 70 : 76, a);
    const p1 = polar(82, a);
    ticks.push(<line key={v} x1={p0.x} y1={p0.y} x2={p1.x} y2={p1.y} stroke="#64748b" strokeWidth={v % 20 === 0 ? 2.5 : 1.5} />);
    if (v % 20 === 0) {
      const t = polar(58, a);
      ticks.push(
        <text key={`t${v}`} x={t.x} y={t.y + 4} textAnchor="middle" fontSize="11" fill="#94a3b8">
          {v}
        </text>,
      );
    }
  }
  const lim = polar(88, ang(limit));
  return (
    <div className="flex flex-col items-center">
      <svg viewBox="-100 -100 200 170" className="h-[150px] w-[180px]">
        <path d={arc(82, A0, A1)} fill="none" stroke="#1e293b" strokeWidth="10" strokeLinecap="round" />
        <path d={arc(82, A0, ang(kmh))} fill="none" stroke={DECISION_COLOR[decision] ?? '#2dd4bf'} strokeWidth="10" strokeLinecap="round" style={{ transition: 'd 140ms linear' }} />
        {ticks}
        {/* speed limit marker */}
        <circle cx={lim.x} cy={lim.y} r="7" fill="#fff" stroke="#dc2626" strokeWidth="3" />
        <line x1="0" y1="0" x2={needle.x} y2={needle.y} stroke="#f8fafc" strokeWidth="3.5" strokeLinecap="round" style={{ transition: 'all 140ms linear' }} />
        <circle r="7" fill="#f8fafc" />
        <text y="38" textAnchor="middle" fontSize="30" fontWeight="700" fill="#fff">
          {kmh.toFixed(0)}
        </text>
        <text y="54" textAnchor="middle" fontSize="10" fill="#94a3b8">
          km/h · limit {limit}
        </text>
      </svg>
    </div>
  );
}

function Pedal({ label, value, color, wide }: { label: string; value: number; color: string; wide?: boolean }) {
  const pct = Math.round(value * 100);
  return (
    <div className="flex flex-col items-center gap-1.5">
      <div className={cx('relative overflow-hidden rounded-xl border-2 border-slate-600 bg-slate-800', wide ? 'h-[104px] w-[62px]' : 'h-[120px] w-[40px]')} style={{ transform: `perspective(300px) rotateX(${value * 28}deg)`, transformOrigin: 'bottom', transition: 'transform 140ms linear' }}>
        <div className="absolute inset-x-0 bottom-0 transition-all duration-150" style={{ height: `${pct}%`, backgroundColor: color, opacity: 0.85 }} />
        {[0.2, 0.4, 0.6, 0.8].map((y) => (
          <div key={y} className="absolute inset-x-2 h-[3px] rounded bg-slate-600/80" style={{ top: `${y * 100}%` }} />
        ))}
      </div>
      <div className="text-center text-[11px] leading-tight text-slate-300">
        {label}
        <div className="text-sm font-semibold text-white tabular">{pct}%</div>
      </div>
    </div>
  );
}

function Gear({ gear }: { gear: VehicleControls['gear'] }) {
  return (
    <div className="flex flex-col items-center gap-1">
      {(['P', 'R', 'N', 'D'] as const).map((g) => (
        <div key={g} className={cx('grid h-7 w-9 place-items-center rounded-md text-sm font-bold transition', g === gear ? 'bg-teal-400 text-slate-900 shadow-[0_0_12px_rgba(45,212,191,0.6)]' : 'bg-slate-800 text-slate-500')}>
          {g}
        </div>
      ))}
      <div className="mt-0.5 text-[11px] text-slate-400">Gear</div>
    </div>
  );
}

function Signal({ dir, on }: { dir: 'left' | 'right'; on: boolean }) {
  return (
    <svg viewBox="0 0 40 30" className={cx('h-7 w-9', on && 'blink')}>
      <path d={dir === 'left' ? 'M2 15 L18 3 L18 10 L38 10 L38 20 L18 20 L18 27 Z' : 'M38 15 L22 3 L22 10 L2 10 L2 20 L22 20 L22 27 Z'} fill={on ? '#22c55e' : '#1e293b'} stroke={on ? '#86efac' : '#334155'} strokeWidth="1.5" />
    </svg>
  );
}

/** Short two-tone car horn with the Web Audio API (only if the viewer turned sound on). */
let audio: AudioContext | null = null;
function playHorn(seconds: number) {
  try {
    audio ??= new AudioContext();
    const t = audio.currentTime;
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.18, t + 0.03);
    gain.gain.setValueAtTime(0.18, t + seconds - 0.05);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + seconds);
    gain.connect(audio.destination);
    for (const f of [415, 523]) {
      const o = audio.createOscillator();
      o.type = 'square';
      o.frequency.value = f;
      o.connect(gain);
      o.start(t);
      o.stop(t + seconds);
    }
  } catch {
    /* audio not available */
  }
}

function Horn({ on, reason }: { on: boolean; reason: string | null }) {
  const [sound, setSound] = useState(() => {
    try {
      return localStorage.getItem('av-horn-sound') === '1';
    } catch {
      return false;
    }
  });
  const was = useRef(false);
  useEffect(() => {
    if (on && !was.current && sound) playHorn(0.55);
    was.current = on;
  }, [on, sound]);
  const toggle = () => {
    const v = !sound;
    setSound(v);
    try {
      localStorage.setItem('av-horn-sound', v ? '1' : '0');
    } catch {
      /* ignore */
    }
    if (v) playHorn(0.25);
  };
  return (
    <div className="flex flex-col items-center gap-1">
      <div className={cx('grid h-12 w-12 place-items-center rounded-full text-xl ring-2 transition', on ? 'bg-amber-400 text-slate-900 shadow-[0_0_18px_rgba(251,191,36,0.8)] ring-amber-200' : 'bg-slate-800 text-slate-500 ring-slate-700')}>📯</div>
      <div className="max-w-[110px] text-center text-[11px] leading-tight text-slate-300">{on ? reason ?? 'Horn' : 'Auto horn'}</div>
      <button onClick={toggle} className="rounded-md bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-300 hover:bg-slate-700">
        {sound ? '🔊 sound on' : '🔈 sound off'}
      </button>
    </div>
  );
}

export default function Cockpit({ vehicleId }: { vehicleId: string }) {
  const scene = useLive((s) => s.scene);
  const s = scene && scene.vid === vehicleId ? scene : null;
  if (!s || !s.ego.controls) {
    return <div className="mt-3 rounded-2xl bg-slate-900 px-5 py-6 text-center text-sm text-slate-400">Waiting for the {vehicleId} control stream...</div>;
  }
  const c = s.ego.controls;
  const m = MODE_STYLE[c.mode];
  return (
    <div className="mt-3 rounded-2xl bg-gradient-to-b from-slate-900 to-slate-950 p-4 text-slate-100 shadow-inner ring-1 ring-slate-800">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <span className={cx('inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-bold tracking-wide ring-1', m.bg)}>
          <span className={cx('h-2 w-2 rounded-full', m.dot, c.mode === 'path_b' && 'animate-ping')} />
          {m.title}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-slate-300">{c.modeLabel}</span>
        <span className="rounded-full bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-200">{c.maneuver}</span>
      </div>
      <div className="grid grid-cols-2 items-center gap-4 sm:grid-cols-3 xl:grid-cols-[auto_auto_1fr_auto_auto_auto]">
        <SteeringWheel deg={c.wheelDeg} />
        <div className="flex flex-col items-center gap-2">
          <div className="flex gap-3">
            <Signal dir="left" on={c.signal === 'left'} />
            <Signal dir="right" on={c.signal === 'right'} />
          </div>
          <div className="text-center text-[11px] text-slate-400">
            {c.signal ? <span className="font-semibold text-emerald-300">Indicating {c.signal}</span> : 'Indicators off'}
            <br />
            Road wheels <span className="font-semibold text-slate-200 tabular">{Math.abs(c.steerDeg).toFixed(1)}°</span>
            <br />
            Accel <span className="font-semibold text-slate-200 tabular">{c.accel > 0 ? '+' : ''}{c.accel.toFixed(1)} m/s²</span>
          </div>
        </div>
        <div className="col-span-2 flex justify-center sm:col-span-1">
          <Speedometer kmh={s.ego.v * 3.6} limit={c.speedLimit} decision={s.ego.decision} />
        </div>
        <Horn on={c.horn} reason={c.hornReason} />
        <Gear gear={c.gear} />
        <div className="flex items-end justify-center gap-4">
          <Pedal label="Brake" value={c.brake} color={c.mode === 'path_b' || c.brake > 0.6 ? '#ef4444' : '#f97316'} wide />
          <Pedal label="Accelerator" value={c.throttle} color="#22c55e" />
        </div>
      </div>
    </div>
  );
}
