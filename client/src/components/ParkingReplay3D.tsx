// 3D replay of parking attempts from the Parking Training lab. Each training
// generation records three attempts in the same lot (current policy, best
// candidate, an exploring candidate); this view plays them back in the lot
// frame with the steered front wheels, reverse lights and the driven path.

import { OrbitControls } from '@react-three/drei';
import { Canvas, useFrame } from '@react-three/fiber';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { CAR, lotLength, type Box as LotBox, type LotSpec } from '../../../shared/parking';
import { SERIES } from '../lib/format';
import { Badge, cx } from './ui';

export interface ParkingReplay {
  gen: number | string;
  stage: number;
  env: { spec: LotSpec; obstacles: LotBox[]; target: { x: number; y: number; h: number }; side: 1 | -1 };
  runs: { label: string; kind: 'policy' | 'best' | 'explore'; result: string; time: number; traj: number[][] }[];
}

export const RUN_COLOR: Record<string, string> = { policy: SERIES[0], best: SERIES[2], explore: SERIES[1] };
const DT = 0.1;

// lot frame (x along the aisle, y left) -> three (x, y up, -z)
const V = (x: number, y: number, h = 0) => new THREE.Vector3(x, h, -y);

/** Car centre from a recorded rear-axle pose. */
function centre(f: number[]) {
  return { x: f[0] + CAR.axleToCenter * Math.cos(f[2]), y: f[1] + CAR.axleToCenter * Math.sin(f[2]), h: f[2], v: f[3], steer: f[4] };
}

function samplePose(traj: number[][], t: number) {
  const i = Math.min(traj.length - 1, Math.max(0, Math.floor(t / DT)));
  const j = Math.min(traj.length - 1, i + 1);
  const u = Math.min(1, Math.max(0, t / DT - i));
  const a = centre(traj[i]);
  const b = centre(traj[j]);
  let dh = b.h - a.h;
  while (dh > Math.PI) dh -= 2 * Math.PI;
  while (dh < -Math.PI) dh += 2 * Math.PI;
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, h: a.h + dh * u, v: a.v + (b.v - a.v) * u, steer: a.steer + (b.steer - a.steer) * u };
}

function Lot({ env }: { env: ParkingReplay['env'] }) {
  const { spec } = env;
  const L = lotLength(spec);
  const lines = useMemo(() => {
    const out: { x: number; y: number; len: number }[] = [];
    for (let i = 0; i <= spec.bays; i++) {
      const x = spec.entryMargin + i * spec.bayWidth;
      out.push({ x, y: spec.bayDepth / 2, len: spec.bayDepth });
      out.push({ x, y: -spec.aisle - spec.bayDepth / 2, len: spec.bayDepth });
    }
    return out;
  }, [spec]);
  const totalW = spec.aisle + 2 * spec.bayDepth + 1.4;
  return (
    <group>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={V(L / 2, -spec.aisle / 2, -0.01)}>
        <planeGeometry args={[L + 30, totalW + 30]} />
        <meshStandardMaterial color="#cbd5c0" />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={V(L / 2, -spec.aisle / 2, 0)}>
        <planeGeometry args={[L, totalW]} />
        <meshStandardMaterial color="#9ca3af" />
      </mesh>
      {lines.map((l, i) => (
        <mesh key={i} position={V(l.x, l.y, 0.015)}>
          <boxGeometry args={[0.12, 0.02, l.len]} />
          <meshStandardMaterial color="#f8fafc" />
        </mesh>
      ))}
      {/* entry arrow */}
      <mesh rotation={[-Math.PI / 2, 0, -Math.PI / 2]} position={V(2.5, -spec.aisle / 2, 0.02)}>
        <circleGeometry args={[0.9, 3]} />
        <meshStandardMaterial color="#f8fafc" />
      </mesh>
      {env.obstacles.map((o, i) => {
        const wall = o.wid < 0.6 || o.len < 0.6;
        const colors = ['#475569', '#b91c1c', '#1d4ed8', '#e2e8f0', '#0f766e', '#a16207'];
        return wall ? (
          <mesh key={i} position={V(o.cx, o.cy, 0.15)} rotation={[0, o.h, 0]}>
            <boxGeometry args={[o.len, 0.3, o.wid]} />
            <meshStandardMaterial color="#d6d3d1" />
          </mesh>
        ) : (
          <group key={i} position={V(o.cx, o.cy)} rotation={[0, o.h, 0]}>
            <mesh position={[0, 0.7, 0]}>
              <boxGeometry args={[o.len, 0.8, o.wid]} />
              <meshStandardMaterial color={colors[i % colors.length]} />
            </mesh>
            <mesh position={[-0.2, 1.37, 0]}>
              <boxGeometry args={[o.len * 0.52, 0.55, o.wid * 0.88]} />
              <meshStandardMaterial color="#1e293b" />
            </mesh>
          </group>
        );
      })}
      <group position={V(env.target.x, env.target.y, 0.03)} rotation={[0, env.target.h, 0]}>
        <mesh rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[CAR.len + 0.4, CAR.wid + 0.5]} />
          <meshBasicMaterial color="#0ea5e9" transparent opacity={0.3} />
        </mesh>
      </group>
    </group>
  );
}

function PathLine({ traj, color, opacity }: { traj: number[][]; color: string; opacity: number }) {
  const line = useMemo(() => {
    const pts = traj.map((f) => {
      const c = centre(f);
      return V(c.x, c.y, 0.06);
    });
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    return new THREE.Line(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
  }, [traj, color, opacity]);
  useEffect(() => () => line.geometry.dispose(), [line]);
  return <primitive object={line} />;
}

function Car({ traj, clock }: { traj: number[][]; clock: React.MutableRefObject<number> }) {
  const ref = useRef<THREE.Group>(null);
  const wl = useRef<THREE.Mesh>(null);
  const wr = useRef<THREE.Mesh>(null);
  const rev = useRef<THREE.MeshStandardMaterial>(null);
  useFrame(() => {
    if (!traj.length || !ref.current) return;
    const p = samplePose(traj, clock.current);
    ref.current.position.copy(V(p.x, p.y));
    ref.current.rotation.y = p.h;
    if (wl.current) wl.current.rotation.y = p.steer;
    if (wr.current) wr.current.rotation.y = p.steer;
    if (rev.current) rev.current.emissiveIntensity = p.v < -0.05 ? 2.5 : 0.1;
  });
  const fx = CAR.wheelbase / 2 + 0.05;
  return (
    <group ref={ref}>
      <mesh position={[0, 0.75, 0]}>
        <boxGeometry args={[CAR.len, 0.9, CAR.wid]} />
        <meshStandardMaterial color="#f8fafc" metalness={0.2} roughness={0.4} />
      </mesh>
      <mesh position={[-0.2, 1.5, 0]}>
        <boxGeometry args={[2.4, 0.65, 1.7]} />
        <meshStandardMaterial color="#0f172a" />
      </mesh>
      <mesh position={[0.1, 1.95, 0]}>
        <cylinderGeometry args={[0.3, 0.3, 0.25, 16]} />
        <meshStandardMaterial color="#0d9488" emissive="#0d9488" emissiveIntensity={0.6} />
      </mesh>
      {/* steered front wheels (show what the policy commands) */}
      {[
        [fx, CAR.wid / 2 - 0.05, wl],
        [fx, -CAR.wid / 2 + 0.05, wr],
      ].map(([x, z, r], i) => (
        <mesh key={i} ref={r as React.RefObject<THREE.Mesh>} position={[x as number, 0.35, -(z as number)]}>
          <boxGeometry args={[0.7, 0.7, 0.28]} />
          <meshStandardMaterial color="#111827" />
        </mesh>
      ))}
      {[CAR.wid / 2 - 0.05, -CAR.wid / 2 + 0.05].map((z, i) => (
        <mesh key={`r${i}`} position={[-fx, 0.35, -z]}>
          <boxGeometry args={[0.7, 0.7, 0.28]} />
          <meshStandardMaterial color="#111827" />
        </mesh>
      ))}
      {/* reverse lights */}
      <mesh position={[-CAR.len / 2 - 0.02, 0.85, 0]}>
        <boxGeometry args={[0.05, 0.22, 1.4]} />
        <meshStandardMaterial ref={rev} color="#e5e7eb" emissive="#ffffff" emissiveIntensity={0.1} />
      </mesh>
    </group>
  );
}

function Player({ playing, speed, clock, duration, onEnd }: { playing: boolean; speed: number; clock: React.MutableRefObject<number>; duration: number; onEnd: () => void }) {
  const ended = useRef(false);
  useFrame((_, dt) => {
    if (!playing) return;
    clock.current += Math.min(dt, 0.1) * speed;
    if (clock.current >= duration + 1.2) {
      if (!ended.current) {
        ended.current = true;
        onEnd();
      }
    } else ended.current = false;
  });
  return null;
}

export default function ParkingReplay3D({ latest, height = 420 }: { latest: ParkingReplay | null; height?: number }) {
  const [shown, setShown] = useState<ParkingReplay | null>(latest);
  const [kind, setKind] = useState<'policy' | 'best' | 'explore'>('policy');
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(2);
  const [follow, setFollow] = useState(true);
  const clock = useRef(0);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!shown && latest) setShown(latest);
  }, [latest, shown]);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 200);
    return () => clearInterval(t);
  }, []);
  const run = shown?.runs.find((r) => r.kind === kind) ?? shown?.runs[0];
  const duration = run ? run.traj.length * DT : 0;
  const onEnd = () => {
    if (follow && latest && shown && latest.gen !== shown.gen) setShown(latest);
    clock.current = 0;
  };
  if (!shown || !run) {
    return (
      <div className="grid place-items-center rounded-xl bg-slate-900 text-sm text-slate-300 ring-1 ring-slate-200" style={{ height }}>
        No recorded parking attempts yet.
      </div>
    );
  }
  const { spec, target } = shown.env;
  const L = lotLength(spec);
  const t = Math.min(clock.current, duration);
  const pose = run.traj.length ? samplePose(run.traj, t) : null;
  const tone = run.result === 'parked' ? 'green' : run.result === 'collision' ? 'red' : 'amber';
  return (
    <div className="relative overflow-hidden rounded-xl bg-slate-900 ring-1 ring-slate-200" style={{ height }}>
      <Canvas key={`${shown.gen}`} camera={{ fov: 45, near: 0.5, far: 400, position: [target.x - 4, 24, -target.y + 20] }} dpr={[1, 1.5]}>
        <color attach="background" args={['#dbeafe']} />
        <ambientLight intensity={0.85} />
        <hemisphereLight args={['#ffffff', '#9ca3af', 0.5]} />
        <directionalLight position={[40, 60, 30]} intensity={1.1} />
        <Lot env={shown.env} />
        {shown.runs.map((r) => (
          <PathLine key={r.kind} traj={r.traj} color={RUN_COLOR[r.kind]} opacity={r.kind === run.kind ? 1 : 0.35} />
        ))}
        <Car traj={run.traj} clock={clock} />
        <Player playing={playing} speed={speed} clock={clock} duration={duration} onEnd={onEnd} />
        <OrbitControls target={V(Math.min(L - 4, target.x + 1), -spec.aisle / 2 + (target.y > 0 ? 1.5 : -1.5))} maxPolarAngle={Math.PI / 2.15} />
      </Canvas>

      <div className="pointer-events-none absolute top-3 left-3 max-w-[60%] rounded-xl bg-white/95 px-3 py-2 shadow-lg ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-slate-900">{typeof shown.gen === 'number' ? `Generation ${shown.gen}` : `Model ${shown.gen}`}</span>
          {shown.stage > 0 && <Badge tone="brand">Stage {shown.stage}</Badge>}
          <Badge tone={tone}>{run.result}</Badge>
        </div>
        <div className="mt-1 text-xs text-slate-600">
          {run.label} · {run.time.toFixed(1)} s · bay {spec.bayWidth.toFixed(1)} m wide
          {latest && latest.gen !== shown.gen && <span className="ml-1 text-slate-500">({latest.gen} is ready)</span>}
        </div>
        {pose && (
          <div className="mt-0.5 text-xs text-slate-600 tabular">
            {pose.v < -0.05 ? '◀ Reversing' : pose.v > 0.05 ? '▶ Forward' : '■ Stopped'} · {(Math.abs(pose.v) * 3.6).toFixed(1)} km/h · steering {((pose.steer * 180) / Math.PI).toFixed(0)}°
          </div>
        )}
      </div>

      <div className="absolute top-3 right-3 flex flex-col items-end gap-1.5">
        <div className="flex gap-1 rounded-lg bg-white/95 p-1 shadow ring-1 ring-slate-200">
          {shown.runs.map((r) => (
            <button key={r.kind} onClick={() => ((clock.current = 0), setKind(r.kind))} className={cx('flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold', r.kind === run.kind ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100')}>
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: RUN_COLOR[r.kind] }} />
              {r.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-white/95 p-1 shadow ring-1 ring-slate-200">
          <button onClick={() => setPlaying((p) => !p)} className="rounded-md px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100">
            {playing ? '❚❚ Pause' : '▶ Play'}
          </button>
          <button onClick={() => (clock.current = 0)} className="rounded-md px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100">
            ↺ Restart
          </button>
          {[1, 2, 4].map((s) => (
            <button key={s} onClick={() => setSpeed(s)} className={cx('rounded-md px-2 py-1 text-xs font-semibold', speed === s ? 'bg-brand-600 text-white' : 'text-slate-600 hover:bg-slate-100')}>
              {s}×
            </button>
          ))}
          <button onClick={() => setFollow((f) => !f)} className={cx('rounded-md px-2 py-1 text-xs font-semibold', follow ? 'bg-brand-50 text-brand-800' : 'text-slate-500 hover:bg-slate-100')} title="Switch to the newest generation when this attempt finishes">
            {follow ? '● Follow latest' : '○ Follow latest'}
          </button>
        </div>
      </div>

      <div className="absolute right-3 bottom-3 left-3 rounded-lg bg-white/95 px-3 py-2 shadow ring-1 ring-slate-200">
        <div className="mb-1 flex justify-between text-[11px] text-slate-500 tabular">
          <span>
            {t.toFixed(1)} s / {duration.toFixed(1)} s
          </span>
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <span className="h-2.5 w-4 rounded-sm bg-[#0ea5e9]/40 ring-1 ring-[#0ea5e9]" /> Target bay
            </span>
            <span className="flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-white ring-1 ring-slate-400" /> Reverse lights on = reversing
            </span>
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-slate-200">
          <div className="h-full rounded-full" style={{ width: `${duration ? (t / duration) * 100 : 0}%`, backgroundColor: RUN_COLOR[run.kind] }} />
        </div>
      </div>
    </div>
  );
}
