// 3D view (Three.js via @react-three/fiber) of one vehicle in the procedural
// town. The static town is generated in the browser from the same seed as the
// server; only actor positions stream in (10 Hz) and are interpolated here.
//
// Visual language:
//   green rays  = LiDAR returns     blue rays = radar returns
//   red ray     = Path B target     dashed box / "hidden" = occluded from sensors
//   white ring  = object the AI is reasoning about

import { OrbitControls } from '@react-three/drei';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as THREE from 'three';
import { CLASS_PROPS } from '../../../shared/constants';
import type { SceneActor, SceneSnapshot } from '../../../shared/types';
import { crosswalkPositions, edgeHalfWidth, getTown, LANE_W, SIDEWALK_W, type Town, type TownEdge } from '../../../shared/town';
import { lotToWorld, townLots } from '../../../shared/parking';
import AiOverlay3D from './AiOverlay3D';
import { SpeedSigns, TrafficSignals } from './RoadFurniture3D';
import { DECISION_COLOR, classLabel } from '../lib/format';
import { useLive } from '../lib/store';
import { subscribeScene } from '../lib/ws';
import { cx, DecisionBadge } from './ui';

// sim (x east, y north) -> three (x, y up, -z north)
const V = (x: number, y: number, h = 0) => new THREE.Vector3(x, h, -y);

// ---------------------------------------------------------------------------
// Static town
// ---------------------------------------------------------------------------
function edgeCenter(town: Town, e: TownEdge) {
  const a = town.nodes[e.a];
  const b = town.nodes[e.b];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function Box({ x, y, w, d, h, y0 = 0, color, rot = 0, opacity }: { x: number; y: number; w: number; d: number; h: number; y0?: number; color: string; rot?: number; opacity?: number }) {
  return (
    <mesh position={V(x, y, y0 + h / 2)} rotation={[0, rot, 0]}>
      <boxGeometry args={[w, h, d]} />
      <meshStandardMaterial color={color} transparent={opacity !== undefined} opacity={opacity ?? 1} />
    </mesh>
  );
}

function Instanced({ items, color, geometry }: { items: { x: number; y: number; z: number; sx: number; sy: number; sz: number; rot?: number; color?: string }[]; color?: string; geometry: 'box' | 'sphere' | 'cylinder' }) {
  const ref = useRef<THREE.InstancedMesh>(null);
  useEffect(() => {
    const m = ref.current;
    if (!m) return;
    const o = new THREE.Object3D();
    const c = new THREE.Color();
    items.forEach((it, i) => {
      o.position.set(it.x, it.z, -it.y);
      o.rotation.set(0, it.rot ?? 0, 0);
      o.scale.set(it.sx, it.sy, it.sz);
      o.updateMatrix();
      m.setMatrixAt(i, o.matrix);
      if (it.color) m.setColorAt(i, c.set(it.color));
    });
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }, [items]);
  return (
    <instancedMesh ref={ref} args={[undefined, undefined, items.length]} frustumCulled={false}>
      {geometry === 'box' && <boxGeometry args={[1, 1, 1]} />}
      {geometry === 'sphere' && <sphereGeometry args={[1, 10, 8]} />}
      {geometry === 'cylinder' && <cylinderGeometry args={[1, 1, 1, 8]} />}
      <meshStandardMaterial color={color ?? '#ffffff'} />
    </instancedMesh>
  );
}

function TownStatic({ town }: { town: Town }) {
  const data = useMemo(() => {
    const roads: { x: number; y: number; w: number; d: number; color: string }[] = [];
    const sidewalks: { x: number; y: number; z: number; sx: number; sy: number; sz: number }[] = [];
    const whiteMarks: { x: number; y: number; z: number; sx: number; sy: number; sz: number }[] = [];
    const yellowMarks: { x: number; y: number; z: number; sx: number; sy: number; sz: number }[] = [];
    const barriers: { x: number; y: number; z: number; sx: number; sy: number; sz: number }[] = [];
    for (const e of town.edges) {
      const c = edgeCenter(town, e);
      const hw = edgeHalfWidth(e);
      const alongX = e.axis === 'x';
      const L = e.length;
      const color = e.zone === 'school' ? '#5b5446' : e.zone === 'highway' ? '#3f4652' : '#4b5563';
      roads.push({ x: c.x, y: c.y, w: alongX ? L : hw * 2, d: alongX ? hw * 2 : L, color });
      const a = town.nodes[e.a];
      const ra = town.nodes[e.a].radius;
      const rb = town.nodes[e.b].radius;
      const segLen = L - ra - rb;
      const mid = ra + segLen / 2;
      const pos = (s: number, lat: number) => (alongX ? { x: a.x + s, y: a.y + lat } : { x: a.x - lat, y: a.y + s });
      if (e.sidewalks) {
        for (const side of [1, -1]) {
          const p = pos(mid, side * (hw + SIDEWALK_W / 2));
          sidewalks.push({ x: p.x, y: p.y, z: 0.09, sx: alongX ? segLen : SIDEWALK_W, sy: 0.18, sz: alongX ? SIDEWALK_W : segLen });
        }
      }
      // centre line
      if (e.zone === 'highway') {
        const p = pos(mid, 0);
        barriers.push({ x: p.x, y: p.y, z: 0.45, sx: alongX ? segLen : 0.6, sy: 0.9, sz: alongX ? 0.6 : segLen });
        for (const side of [1, -1]) {
          const q = pos(mid, side * (hw + 0.4));
          barriers.push({ x: q.x, y: q.y, z: 0.45, sx: alongX ? segLen : 0.5, sy: 0.9, sz: alongX ? 0.5 : segLen });
        }
      } else if (e.lanes > 1) {
        for (const off of [-0.12, 0.12]) {
          const p = pos(mid, off);
          yellowMarks.push({ x: p.x, y: p.y, z: 0.03, sx: alongX ? segLen : 0.12, sy: 0.02, sz: alongX ? 0.12 : segLen });
        }
      } else {
        for (let s = ra + 2; s < L - rb - 2; s += 6) {
          const p = pos(s + 1.5, 0);
          whiteMarks.push({ x: p.x, y: p.y, z: 0.03, sx: alongX ? 3 : 0.15, sy: 0.02, sz: alongX ? 0.15 : 3 });
        }
      }
      // lane separators (dashed)
      for (let k = 1; k < e.lanes; k++) {
        for (const side of [1, -1]) {
          for (let s = ra + 2; s < L - rb - 2; s += 9) {
            const p = pos(s + 2, side * k * LANE_W);
            whiteMarks.push({ x: p.x, y: p.y, z: 0.03, sx: alongX ? 4 : 0.15, sy: 0.02, sz: alongX ? 0.15 : 4 });
          }
        }
      }
      // crosswalk stripes
      for (const s of crosswalkPositions(town, e)) {
        for (let lat = -hw + 0.6; lat < hw - 0.4; lat += 1.1) {
          const p = pos(s, lat + 0.3);
          whiteMarks.push({ x: p.x, y: p.y, z: 0.035, sx: alongX ? 3.2 : 0.6, sy: 0.02, sz: alongX ? 0.6 : 3.2 });
        }
      }
    }
    const nodes = town.nodes.map((n) => ({ x: n.x, y: n.y, s: n.radius * 2 }));
    const buildings = town.buildings.map((b) => ({ x: b.x, y: b.y, z: b.h / 2, sx: b.w, sy: b.h, sz: b.d, color: b.color }));
    const trunks = town.trees.map((t) => ({ x: t.x, y: t.y, z: 1.2, sx: 0.25, sy: 2.4, sz: 0.25 }));
    const crowns = town.trees.map((t) => ({ x: t.x, y: t.y, z: 2.4 + t.r * 0.6, sx: t.r, sy: t.r * 0.9, sz: t.r }));
    const stalls = town.stalls.map((s, i) => ({ x: s.x, y: s.y, z: 1.2, sx: s.w, sy: 2.4, sz: s.d, color: ['#f97316', '#22c55e', '#3b82f6', '#eab308', '#ec4899'][i % 5] }));
    return { roads, sidewalks, whiteMarks, yellowMarks, barriers, nodes, buildings, trunks, crowns, stalls };
  }, [town]);
  return (
    <group>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[town.width / 2, -0.02, -town.height / 2]}>
        <planeGeometry args={[town.width + 600, town.height + 600]} />
        <meshStandardMaterial color="#cfd8c4" />
      </mesh>
      {town.fields.map((f, i) => (
        <mesh key={`f${i}`} rotation={[-Math.PI / 2, 0, 0]} position={V(f.x, f.y, 0.0)}>
          <planeGeometry args={[f.w, f.d]} />
          <meshStandardMaterial color="#9fc98a" />
        </mesh>
      ))}
      {town.parkingLots.map((p, i) => (
        <mesh key={`p${i}`} rotation={[-Math.PI / 2, 0, 0]} position={V(p.x, p.y, 0.01)}>
          <planeGeometry args={[p.w, p.d]} />
          <meshStandardMaterial color="#9ca3af" />
        </mesh>
      ))}
      {data.roads.map((r, i) => (
        <Box key={`r${i}`} x={r.x} y={r.y} w={r.w} d={r.d} h={0.04} color={r.color} />
      ))}
      {data.nodes.map((n, i) => (
        <Box key={`n${i}`} x={n.x} y={n.y} w={n.s} d={n.s} h={0.045} color="#4b5563" />
      ))}
      <Instanced items={data.sidewalks} geometry="box" color="#d6d3d1" />
      <Instanced items={data.whiteMarks} geometry="box" color="#f8fafc" />
      <Instanced items={data.yellowMarks} geometry="box" color="#facc15" />
      <Instanced items={data.barriers} geometry="box" color="#cbd5e1" />
      <Instanced items={data.buildings} geometry="box" />
      <Instanced items={data.trunks} geometry="cylinder" color="#7c5a3a" />
      <Instanced items={data.crowns} geometry="sphere" color="#4d8a3f" />
      <Instanced items={data.stalls} geometry="box" />
    </group>
  );
}

// ---------------------------------------------------------------------------
// Parking lots: bay lines and driveway (static), parked cars and target bay (live)
// ---------------------------------------------------------------------------
const LOT_CAR_COLORS = ['#475569', '#b91c1c', '#1d4ed8', '#e2e8f0', '#0f766e', '#a16207', '#334155', '#f1f5f9'];

function LotMarkings({ town }: { town: Town }) {
  const data = useMemo(() => {
    const lines: { x: number; y: number; z: number; sx: number; sy: number; sz: number; rot: number }[] = [];
    const drive: { x: number; y: number; w: number; d: number }[] = [];
    for (const lot of townLots(town)) {
      const { spec } = lot;
      const line = (x: number, y0: number, y1: number) => {
        const p = lotToWorld(lot, x, (y0 + y1) / 2);
        lines.push({ x: p.x, y: p.y, z: 0.03, sx: Math.abs(y1 - y0), sy: 0.02, sz: 0.12, rot: lot.angle + Math.PI / 2 });
      };
      for (let i = 0; i <= spec.bays; i++) {
        const x = spec.entryMargin + i * spec.bayWidth;
        line(x, 0, spec.bayDepth);
        line(x, -spec.aisle, -spec.aisle - spec.bayDepth);
      }
      // Driveway from the lot entry across the sidewalk to the street kerb.
      const e = town.edges[lot.accessEdge];
      const kerbX = town.nodes[e.a].x - edgeHalfWidth(e);
      const a = lotToWorld(lot, 0, -spec.aisle / 2);
      drive.push({ x: (a.x + kerbX) / 2, y: a.y, w: Math.abs(kerbX - a.x) + 0.6, d: spec.aisle + 1 });
    }
    return { lines, drive };
  }, [town]);
  return (
    <group>
      {data.drive.map((d, i) => (
        <mesh key={i} rotation={[-Math.PI / 2, 0, 0]} position={V(d.x, d.y, 0.2)}>
          <planeGeometry args={[d.w, d.d]} />
          <meshStandardMaterial color="#6b7280" />
        </mesh>
      ))}
      <Instanced items={data.lines} geometry="box" color="#f8fafc" />
    </group>
  );
}

function LotCars({ cars, target }: { cars: SceneSnapshot['lotCars']; target: SceneSnapshot['parkingTarget'] }) {
  const { bodies, cabins } = useMemo(() => {
    const bodies = (cars ?? []).map((c) => ({ x: c.x, y: c.y, z: 0.7, sx: 4.4, sy: 0.8, sz: 1.8, rot: c.h, color: LOT_CAR_COLORS[Math.abs(Math.round(c.x * 7 + c.y * 3)) % LOT_CAR_COLORS.length] }));
    const cabins = (cars ?? []).map((c) => ({ x: c.x - Math.cos(c.h) * 0.2, y: c.y - Math.sin(c.h) * 0.2, z: 1.37, sx: 2.3, sy: 0.55, sz: 1.6, rot: c.h, color: '#1e293b' }));
    return { bodies, cabins };
  }, [cars]);
  return (
    <group>
      {bodies.length > 0 && <Instanced key={`b${bodies.length}`} items={bodies} geometry="box" />}
      {cabins.length > 0 && <Instanced key={`c${cabins.length}`} items={cabins} geometry="box" />}
      {target && (
        <group position={V(target.x, target.y, 0.06)} rotation={[0, target.h, 0]}>
          <mesh rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={[5, 2.3]} />
            <meshBasicMaterial color="#0ea5e9" transparent opacity={0.35} />
          </mesh>
          <Label y={1.6} bg="#0369a1" text="Target bay" />
        </group>
      )}
    </group>
  );
}

// ---------------------------------------------------------------------------
// Dynamic: traffic lights, ego, actors, sensor rays
// ---------------------------------------------------------------------------

function colorFor(a: SceneActor): string {
  if (a.cls === 'car') return ['#64748b', '#e2e8f0', '#1e3a8a', '#991b1b', '#0f172a', '#a3a3a3'][a.id % 6];
  if (a.cls === 'jeepney') return ['#ca8a04', '#dc2626', '#16a34a', '#7c3aed', '#e5e7eb'][a.id % 5];
  return CLASS_PROPS[a.cls as keyof typeof CLASS_PROPS]?.color ?? '#94a3b8';
}

function ActorShape({ a }: { a: SceneActor }) {
  const c = colorFor(a);
  const op = a.occluded ? 0.35 : 1;
  const mat = (color: string, extra: object = {}) => <meshStandardMaterial color={a.hit ? '#7f1d1d' : color} transparent={op < 1} opacity={op} {...extra} />;
  switch (a.cls) {
    case 'car':
    case 'jeepney':
    case 'bus':
    case 'tricycle': {
      const bodyH = a.cls === 'bus' ? 2.6 : a.cls === 'jeepney' ? 1.5 : a.cls === 'tricycle' ? 1.2 : 0.8;
      return (
        <group>
          <mesh position={[0, 0.3 + bodyH / 2, 0]}>
            <boxGeometry args={[a.len, bodyH, a.wid]} />
            {mat(c)}
          </mesh>
          {(a.cls === 'car' || a.cls === 'tricycle') && (
            <mesh position={[a.cls === 'car' ? -a.len * 0.05 : -a.len * 0.1, 0.3 + bodyH + 0.3, 0]}>
              <boxGeometry args={[a.len * 0.55, 0.6, a.wid * 0.9]} />
              {mat('#cbd5e1')}
            </mesh>
          )}
          {a.cls === 'jeepney' && (
            <mesh position={[0, 0.3 + bodyH + 0.12, 0]}>
              <boxGeometry args={[a.len * 0.95, 0.25, a.wid * 1.02]} />
              {mat('#e5e7eb')}
            </mesh>
          )}
        </group>
      );
    }
    case 'motorcycle':
    case 'cyclist':
      return (
        <group>
          <mesh position={[0, 0.55, 0]}>
            <boxGeometry args={[a.len, 0.5, 0.35]} />
            {mat(c)}
          </mesh>
          <mesh position={[-0.1, 1.35, 0]}>
            <capsuleGeometry args={[0.22, 0.6, 4, 8]} />
            {mat('#1e293b')}
          </mesh>
        </group>
      );
    case 'pedestrian_adult':
    case 'pedestrian_child':
    case 'pedestrian_elderly': {
      const h = a.height;
      return (
        <group>
          <mesh position={[0, h * 0.4, 0]}>
            <cylinderGeometry args={[0.2 * (h / 1.7), 0.22 * (h / 1.7), h * 0.8, 10]} />
            {mat(c)}
          </mesh>
          <mesh position={[0, h * 0.88, 0]}>
            <sphereGeometry args={[0.14 * (h / 1.5), 12, 10]} />
            {mat(a.cls === 'pedestrian_elderly' ? '#e5e7eb' : '#f1c27d')}
          </mesh>
        </group>
      );
    }
    case 'dog':
    case 'cat':
      return (
        <group>
          <mesh position={[0, a.height * 0.6, 0]}>
            <boxGeometry args={[a.len * 0.75, a.height * 0.5, a.wid]} />
            {mat(c)}
          </mesh>
          <mesh position={[a.len * 0.42, a.height * 0.85, 0]}>
            <boxGeometry args={[a.len * 0.25, a.height * 0.35, a.wid * 0.9]} />
            {mat(c)}
          </mesh>
        </group>
      );
    case 'cone':
      return (
        <mesh position={[0, 0.35, 0]}>
          <coneGeometry args={[0.2, 0.7, 12]} />
          {mat('#f97316')}
        </mesh>
      );
    case 'barrier':
      return (
        <mesh position={[0, 0.5, 0]}>
          <boxGeometry args={[a.len, 1.0, a.wid]} />
          {mat('#facc15')}
        </mesh>
      );
    case 'debris':
      return (
        <group>
          <mesh position={[0, 0.12, 0]} rotation={[0.3, 0.6, 0.2]}>
            <boxGeometry args={[0.6, 0.22, 0.4]} />
            {mat('#78716c')}
          </mesh>
          <mesh position={[0.25, 0.1, 0.2]} rotation={[0.1, 1.2, 0.4]}>
            <boxGeometry args={[0.3, 0.18, 0.25]} />
            {mat('#a8a29e')}
          </mesh>
        </group>
      );
    case 'pothole':
      return (
        <mesh position={[0, 0.03, 0]}>
          <cylinderGeometry args={[0.45, 0.45, 0.02, 16]} />
          {mat('#111827')}
        </mesh>
      );
    default:
      return (
        <mesh position={[0, 0.5, 0]}>
          <boxGeometry args={[a.len, 1, a.wid]} />
          {mat(c)}
        </mesh>
      );
  }
}

// Text labels as canvas-texture sprites (no extra React DOM roots inside the canvas).
const labelCache = new Map<string, { tex: THREE.CanvasTexture; w: number; h: number }>();
function labelTexture(text: string, bg: string) {
  const key = `${text}|${bg}`;
  let t = labelCache.get(key);
  if (!t) {
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d')!;
    const font = '600 26px Inter, system-ui, sans-serif';
    ctx.font = font;
    const w = Math.ceil(ctx.measureText(text).width) + 22;
    const h = 40;
    c.width = w;
    c.height = h;
    ctx.font = font;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 9);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 11, h / 2 + 1);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    t = { tex, w, h };
    labelCache.set(key, t);
  }
  return t;
}

function Label({ text, bg, y }: { text: string; bg: string; y: number }) {
  const t = labelTexture(text, bg);
  // Constant on-screen size (no size attenuation): ~3.2% of the viewport height.
  const h = 0.032;
  return (
    <sprite position={[0, y, 0]} scale={[(t.w / t.h) * h, h, 1]} renderOrder={10}>
      <spriteMaterial map={t.tex} depthTest={false} transparent sizeAttenuation={false} />
    </sprite>
  );
}

/** Amber turn indicators at the four corners; blink at ~1.4 Hz when `side` matches. */
function Indicators({ len, wid, y, side }: { len: number; wid: number; y: number; side: 'left' | 'right' | null }) {
  const left = useRef<THREE.MeshStandardMaterial[]>([]);
  const right = useRef<THREE.MeshStandardMaterial[]>([]);
  useFrame(({ clock }) => {
    const on = Math.floor(clock.getElapsedTime() / 0.36) % 2 === 0;
    for (const m of left.current) m.emissiveIntensity = side === 'left' && on ? 3 : 0.05;
    for (const m of right.current) m.emissiveIntensity = side === 'right' && on ? 3 : 0.05;
  });
  const corners: [number, number, 'l' | 'r'][] = [
    [len / 2, wid / 2, 'l'],
    [-len / 2, wid / 2, 'l'],
    [len / 2, -wid / 2, 'r'],
    [-len / 2, -wid / 2, 'r'],
  ];
  return (
    <group>
      {corners.map(([x, z, s], i) => (
        // three.js: +z is to the RIGHT of a car facing +x, so the left side is -z.
        <mesh key={i} position={[x * 0.98, y, s === 'l' ? -Math.abs(z) : Math.abs(z)]}>
          <boxGeometry args={[0.22, 0.16, 0.22]} />
          <meshStandardMaterial
            ref={(m) => {
              if (!m) return;
              const arr = s === 'l' ? left.current : right.current;
              if (!arr.includes(m)) arr.push(m);
            }}
            color="#7c4a03"
            emissive="#ffae00"
            emissiveIntensity={0.05}
          />
        </mesh>
      ))}
    </group>
  );
}

function ActorMesh({ a }: { a: SceneActor }) {
  const ref = useRef<THREE.Group>(null);
  const target = useRef({ x: a.x, y: a.y, h: a.h });
  target.current = { x: a.x, y: a.y, h: a.h };
  useEffect(() => {
    ref.current?.position.copy(V(a.x, a.y));
    if (ref.current) ref.current.rotation.y = a.h;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useFrame((_, dt) => {
    const g = ref.current;
    if (!g) return;
    const k = Math.min(1, dt * 10);
    const t = V(target.current.x, target.current.y);
    if (g.position.distanceTo(t) > 15) g.position.copy(t);
    else g.position.lerp(t, k);
    let dh = target.current.h - g.rotation.y;
    while (dh > Math.PI) dh -= Math.PI * 2;
    while (dh < -Math.PI) dh += Math.PI * 2;
    g.rotation.y += dh * k;
  });
  const props = CLASS_PROPS[a.cls as keyof typeof CLASS_PROPS];
  const vru = props?.group === 'person' || props?.group === 'animal';
  const showLabel = a.pathBTarget || (a.occluded && vru) || (a.aiTarget && a.inPath);
  return (
    <group ref={ref}>
      <ActorShape a={a} />
      {['car', 'jeepney', 'bus', 'tricycle'].includes(a.cls) && !a.parked && <Indicators len={a.len} wid={a.wid} y={a.cls === 'bus' ? 1.4 : 0.9} side={a.signal} />}
      {a.aiTarget && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.06, 0]}>
          <ringGeometry args={[Math.max(a.len, a.wid) * 0.6 + 0.3, Math.max(a.len, a.wid) * 0.6 + 0.55, 32]} />
          <meshBasicMaterial color="#ffffff" />
        </mesh>
      )}
      {a.occluded && vru && (
        <mesh position={[0, a.height / 2 + 0.1, 0]}>
          <boxGeometry args={[a.len + 0.3, a.height + 0.3, a.wid + 0.3]} />
          <meshBasicMaterial color="#a855f7" wireframe />
        </mesh>
      )}
      {showLabel && <Label y={a.height + 1.2} bg={a.pathBTarget ? '#dc2626' : a.occluded ? '#7c3aed' : 'rgba(15,23,42,0.85)'} text={`${classLabel(a.cls)}${a.occluded ? ' · hidden from sensors' : a.pathBTarget ? ' · Path B target' : ''}`} />}
    </group>
  );
}

function Ego({ snap }: { snap: SceneSnapshot }) {
  const ref = useRef<THREE.Group>(null);
  const target = useRef(snap.ego);
  target.current = snap.ego;
  const night = snap.env.light === 'night';
  useFrame((_, dt) => {
    const g = ref.current;
    if (!g) return;
    const t = V(target.current.x, target.current.y);
    const k = Math.min(1, dt * 10);
    if (g.position.distanceTo(t) > 12) g.position.copy(t);
    else g.position.lerp(t, k);
    let dh = target.current.h - g.rotation.y;
    while (dh > Math.PI) dh -= Math.PI * 2;
    while (dh < -Math.PI) dh += Math.PI * 2;
    g.rotation.y += dh * Math.min(1, dt * 6);
  });
  const color = DECISION_COLOR[snap.ego.decision];
  return (
    <group ref={ref} name="ego">
      <mesh position={[0, 0.75, 0]}>
        <boxGeometry args={[4.5, 0.9, 1.85]} />
        <meshStandardMaterial color="#f8fafc" metalness={0.2} roughness={0.4} />
      </mesh>
      <mesh position={[-0.2, 1.5, 0]}>
        <boxGeometry args={[2.4, 0.65, 1.7]} />
        <meshStandardMaterial color="#0f172a" />
      </mesh>
      {/* roof sensor pod (LiDAR) */}
      <mesh position={[0.1, 1.95, 0]}>
        <cylinderGeometry args={[0.3, 0.3, 0.25, 16]} />
        <meshStandardMaterial color="#0d9488" emissive="#0d9488" emissiveIntensity={0.6} />
      </mesh>
      {/* decision halo */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.05, 0]}>
        <ringGeometry args={[3.0, 3.35, 48]} />
        <meshBasicMaterial color={color} transparent opacity={0.9} />
      </mesh>
      <Indicators len={4.5} wid={1.85} y={0.95} side={snap.ego.controls?.signal ?? null} />
      {snap.ego.controls?.horn && <HornRings />}
      {/* brake lights */}
      <mesh position={[-2.27, 0.85, 0]}>
        <boxGeometry args={[0.06, 0.25, 1.5]} />
        <meshStandardMaterial color="#7f1d1d" emissive="#ef4444" emissiveIntensity={snap.ego.brake ? 3 : 0.2} />
      </mesh>
      {night && <spotLight position={[2.4, 1, 0]} target-position={[30, 0, 0]} angle={0.5} penumbra={0.5} intensity={60} distance={70} color="#fff7e0" />}
    </group>
  );
}

/** Expanding sound rings while the automatic horn sounds. */
function HornRings() {
  const refs = useRef<THREE.Mesh[]>([]);
  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    refs.current.forEach((m, i) => {
      const p = (t * 1.6 + i / 3) % 1;
      m.scale.setScalar(2 + p * 9);
      (m.material as THREE.MeshBasicMaterial).opacity = 0.55 * (1 - p);
    });
  });
  return (
    <group position={[2.2, 1.2, 0]}>
      {[0, 1, 2].map((i) => (
        <mesh
          key={i}
          rotation={[-Math.PI / 2, 0, 0]}
          ref={(m) => {
            if (m && !refs.current.includes(m)) refs.current.push(m);
          }}
        >
          <ringGeometry args={[0.9, 1, 40]} />
          <meshBasicMaterial color="#fbbf24" transparent opacity={0.5} side={THREE.DoubleSide} depthWrite={false} />
        </mesh>
      ))}
    </group>
  );
}

function SensorRays({ snap }: { snap: SceneSnapshot }) {
  const { lines, points } = useMemo(() => {
    const lines: THREE.Line[] = [];
    const mk = (pts: [THREE.Vector3, THREE.Vector3], color: string) => new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 }));
    const points: number[] = [];
    const hx = Math.cos(snap.ego.h);
    const hy = Math.sin(snap.ego.h);
    const origin = V(snap.ego.x + hx * 0.2, snap.ego.y + hy * 0.2, 2.0);
    for (const a of snap.actors) {
      if (a.occluded || (a.lidar < 3 && a.radar < 0.08 && !a.pathBTarget)) continue;
      const tgt = V(a.x, a.y, Math.max(0.3, a.height * 0.6));
      if (a.pathBTarget) lines.push(mk([origin, tgt], '#ef4444'));
      else if (a.inPath || a.aiTarget) lines.push(mk([origin, tgt], a.lidar >= 3 ? '#22c55e' : '#3b82f6'));
      // LiDAR points on the object: fewer for small objects
      const n = Math.min(40, Math.round(a.lidar / 4));
      for (let i = 0; i < n; i++) {
        const ang = (i * 2.399) % (Math.PI * 2);
        const rr = (Math.max(a.len, a.wid) / 2) * ((i % 5) / 5 + 0.2);
        points.push(a.x + Math.cos(ang) * rr, Math.max(0.05, ((i % 7) / 7) * a.height), -(a.y + Math.sin(ang) * rr));
      }
    }
    for (const c of snap.clutter) points.push(c.x, 0.4, -c.y);
    return { lines, points: new Float32Array(points) };
  }, [snap]);
  useEffect(
    () => () => {
      for (const l of lines) {
        l.geometry.dispose();
        (l.material as THREE.Material).dispose();
      }
    },
    [lines],
  );
  return (
    <group>
      {lines.map((l, i) => (
        <primitive key={i} object={l} />
      ))}
      {points.length > 0 && (
        <points>
          <bufferGeometry>
            <bufferAttribute attach="attributes-position" args={[points, 3]} />
          </bufferGeometry>
          <pointsMaterial color="#4ade80" size={0.18} sizeAttenuation />
        </points>
      )}
    </group>
  );
}

function Rain({ active }: { active: boolean }) {
  const ref = useRef<THREE.Points>(null);
  const { camera } = useThree();
  const N = 2500;
  const pos = useMemo(() => {
    const p = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      p[i * 3] = (Math.random() - 0.5) * 80;
      p[i * 3 + 1] = Math.random() * 30;
      p[i * 3 + 2] = (Math.random() - 0.5) * 80;
    }
    return p;
  }, []);
  useFrame((_, dt) => {
    const pts = ref.current;
    if (!pts || !active) return;
    pts.position.set(camera.position.x, 0, camera.position.z);
    const arr = pts.geometry.attributes.position.array as Float32Array;
    for (let i = 0; i < N; i++) {
      arr[i * 3 + 1] -= dt * 22;
      if (arr[i * 3 + 1] < 0) arr[i * 3 + 1] = 30;
    }
    pts.geometry.attributes.position.needsUpdate = true;
  });
  if (!active) return null;
  return (
    <points ref={ref}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[pos, 3]} />
      </bufferGeometry>
      <pointsMaterial color="#bfdbfe" size={0.12} transparent opacity={0.7} />
    </points>
  );
}

type CamMode = 'chase' | 'top' | 'orbit';

function CameraRig({ mode }: { mode: CamMode }) {
  const { camera, scene } = useThree();
  const look = useRef(new THREE.Vector3());
  useFrame((_, dt) => {
    if (mode === 'orbit') return;
    const ego = scene.getObjectByName('ego');
    if (!ego) return;
    const h = ego.rotation.y;
    const fwd = new THREE.Vector3(Math.cos(h), 0, -Math.sin(h));
    const desired = mode === 'chase' ? ego.position.clone().addScaledVector(fwd, -13).add(new THREE.Vector3(0, 6.5, 0)) : ego.position.clone().add(new THREE.Vector3(-0.01, 70, 0.01));
    const k = Math.min(1, dt * 3);
    camera.position.lerp(desired, k);
    const lookAt = mode === 'chase' ? ego.position.clone().addScaledVector(fwd, 14) : ego.position.clone();
    look.current.lerp(lookAt, k);
    camera.lookAt(look.current);
  });
  return null;
}

function OrbitFollow() {
  const { scene } = useThree();
  const ctl = useRef<any>(null);
  useFrame(() => {
    const ego = scene.getObjectByName('ego');
    if (ego && ctl.current) {
      ctl.current.target.lerp(ego.position, 0.1);
      ctl.current.update();
    }
  });
  return <OrbitControls ref={ctl} maxPolarAngle={Math.PI / 2.1} />;
}

type Layers = { path: boolean; forecast: boolean; lidar: boolean };

function World({ snap, mode, layers }: { snap: SceneSnapshot; mode: CamMode; layers: Layers }) {
  const town = useMemo(() => getTown(), []);
  const night = snap.env.light === 'night';
  const fog = snap.env.weather === 'fog';
  const rain = snap.env.weather === 'rain';
  const bg = night ? '#0b1224' : fog ? '#cbd5e1' : snap.env.light === 'glare' ? '#fde7c4' : rain ? '#9aa8b8' : '#bfe3ff';
  const { scene } = useThree();
  useEffect(() => {
    scene.background = new THREE.Color(bg);
    scene.fog = fog ? new THREE.Fog(bg, 10, 75) : night ? new THREE.Fog(bg, 30, 160) : rain ? new THREE.Fog(bg, 30, 190) : new THREE.Fog(bg, 160, 420);
  }, [bg, fog, night, rain, scene]);
  return (
    <>
      <ambientLight intensity={night ? 0.25 : 0.85} />
      <hemisphereLight args={[night ? '#1e293b' : '#ffffff', night ? '#020617' : '#9ca3af', night ? 0.25 : 0.55]} />
      <directionalLight position={snap.env.light === 'glare' ? [-200, 25, 0] : [120, 200, 80]} intensity={night ? 0.15 : snap.env.light === 'glare' ? 1.6 : 1.1} color={snap.env.light === 'glare' ? '#ffd8a8' : '#ffffff'} />
      <TownStatic town={town} />
      <LotMarkings town={town} />
      <LotCars cars={snap.lotCars} target={snap.parkingTarget} />
      <TrafficSignals town={town} lights={snap.lights} />
      <SpeedSigns signs={snap.signs ?? []} />
      <AiOverlay3D ai={snap.ai} ego={{ x: snap.ego.x, y: snap.ego.y, h: snap.ego.h }} show={layers} />
      <Ego snap={snap} />
      {snap.actors.map((a) => (
        <ActorMesh key={a.id} a={a} />
      ))}
      <SensorRays snap={snap} />
      <Rain active={rain} />
      {mode === 'orbit' ? <OrbitFollow /> : <CameraRig mode={mode} />}
    </>
  );
}

class SceneBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { error: e.message };
  }
  render() {
    if (this.state.error)
      return (
        <div className="grid h-full place-items-center p-6 text-center text-sm text-slate-200">
          <div>
            <div className="font-semibold">The 3D view stopped ({this.state.error}).</div>
            <button className="mt-3 rounded-lg bg-white px-3 py-1.5 font-semibold text-slate-900" onClick={() => this.setState({ error: null })}>
              Restart 3D view
            </button>
          </div>
        </div>
      );
    return this.props.children;
  }
}

export default function Scene3D({ vehicleId, height = 460, overlay }: { vehicleId: string; height?: number; overlay?: ReactNode }) {
  const snap = useLive((s) => s.scene);
  const [mode, setMode] = useState<CamMode>('chase');
  const [layers, setLayers] = useState<Layers>({ path: true, forecast: true, lidar: true });
  useEffect(() => {
    subscribeScene(vehicleId);
    return () => subscribeScene(null);
  }, [vehicleId]);
  const s = snap && snap.vid === vehicleId ? snap : null;
  return (
    <div className="relative overflow-hidden rounded-xl bg-slate-900 ring-1 ring-slate-200" style={{ height }}>
      {s ? (
        <SceneBoundary>
          <Canvas camera={{ fov: 55, near: 0.5, far: 1200, position: [0, 40, 40] }} dpr={[1, 1.5]}>
            <World snap={s} mode={mode} layers={layers} />
          </Canvas>
        </SceneBoundary>
      ) : (
        <div className="grid h-full place-items-center text-sm text-slate-300">Connecting to the {vehicleId} sensor stream...</div>
      )}
      {s && (
        <>
          <div className="pointer-events-none absolute top-3 left-3 max-w-[70%] rounded-xl bg-white/95 px-3 py-2 shadow-lg ring-1 ring-slate-200">
            <div className="flex items-center gap-2">
              <DecisionBadge decision={s.ego.decision} size="lg" />
              <span className="text-sm font-semibold text-slate-900 tabular">{(s.ego.v * 3.6).toFixed(0)} km/h</span>
              <span className="text-xs text-slate-500">limit {s.speedLimit}</span>
            </div>
            <div className="mt-1 text-xs text-slate-600">
              {s.ego.controls?.mode === 'parking' || (s.parkingTarget && s.ego.controls?.mode === 'path_b') ? (
                <>
                  Parking skill: <b>{s.ego.controls.maneuver}</b>
                </>
              ) : (
                <>
                  AI: <b>{s.ego.aiAction ?? 'n/a'}</b>
                  {s.ego.conf != null && ` (${s.ego.conf.toFixed(2)})`}
                </>
              )}{' '}
              · {s.street} · {s.zone}
            </div>
            <div className="text-xs text-slate-600">
              {s.env.light === 'night' ? '☾ Night' : s.env.light === 'glare' ? '☀ Sun glare' : '☀ Day'} · {s.env.weather}
              {s.scenario && <span className="ml-1 font-semibold text-blue-700">· {s.scenario}</span>}
            </div>
            {s.ai?.driver === 'instructor' && <div className="mt-1 rounded bg-sky-600 px-2 py-0.5 text-xs font-bold text-white">CODE ASSIST DRIVING</div>}
            {s.ai && s.ai.driver === 'ai' && (
              <div className="mt-1 flex flex-wrap gap-1 text-[11px]">
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                  AI sees light: <b className={s.ai.light?.state === 'red' ? 'text-red-600' : s.ai.light?.state === 'yellow' ? 'text-amber-600' : s.ai.light?.state === 'green' ? 'text-emerald-600' : 'text-slate-500'}>{s.ai.light ? `${s.ai.light.state} ${Math.round(s.ai.light.p * 100)}%` : 'none'}</b>
                </span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                  sign: <b>{s.ai.sign ? `${s.ai.sign.value} (${Math.round(s.ai.sign.p * 100)}%)` : '-'}</b> · limit <b>{s.ai.rememberedLimit ?? s.speedLimit}</b>
                </span>
                {s.ai.laneOffset !== null && (
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                    lane offset <b>{s.ai.laneOffset > 0 ? '+' : ''}{s.ai.laneOffset.toFixed(2)} m</b>
                  </span>
                )}
                {s.ai.laneDecision && <span className="rounded bg-cyan-50 px-1.5 py-0.5 font-semibold text-cyan-800">lane: move {s.ai.laneDecision.move}</span>}
              </div>
            )}
            {s.ai?.driver === 'none' && <div className="mt-1 rounded bg-orange-500 px-2 py-0.5 text-xs font-bold text-white">AI OFF - NO DRIVER</div>}
            {s.ego.pathB && <div className="mt-1 rounded bg-red-600 px-2 py-0.5 text-xs font-bold text-white">{s.zone === 'Parking lot' ? 'ULTRASONIC SAFETY STOP' : 'PATH B EMERGENCY BRAKE'}</div>}
          </div>
          <div className="absolute top-3 right-3 flex flex-col items-end gap-1.5">
            <div className="flex gap-1 rounded-lg bg-white/95 p-1 shadow ring-1 ring-slate-200">
              {(['chase', 'top', 'orbit'] as CamMode[]).map((m) => (
                <button key={m} onClick={() => setMode(m)} className={cx('rounded-md px-2 py-1 text-xs font-semibold capitalize', mode === m ? 'bg-brand-600 text-white' : 'text-slate-600 hover:bg-slate-100')}>
                  {m}
                </button>
              ))}
            </div>
            <div className="flex gap-1 rounded-lg bg-white/95 p-1 shadow ring-1 ring-slate-200">
              {([
                ['path', 'AI path'],
                ['forecast', 'Predictions'],
                ['lidar', 'LiDAR 360°'],
              ] as [keyof Layers, string][]).map(([k, label]) => (
                <button key={k} onClick={() => setLayers((l) => ({ ...l, [k]: !l[k] }))} className={cx('rounded-md px-2 py-1 text-xs font-semibold', layers[k] ? 'bg-slate-900 text-white' : 'text-slate-500 hover:bg-slate-100')}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap gap-x-3 gap-y-1 rounded-lg bg-white/95 px-3 py-1.5 text-[11px] text-slate-700 shadow ring-1 ring-slate-200">
            <span className="flex items-center gap-1">
              <span className="h-0.5 w-4 bg-[#22c55e]" /> LiDAR
            </span>
            <span className="flex items-center gap-1">
              <span className="h-0.5 w-4 bg-[#3b82f6]" /> Radar
            </span>
            <span className="flex items-center gap-1">
              <span className="h-0.5 w-4 bg-[#ef4444]" /> Path B target
            </span>
            <span className="flex items-center gap-1">
              <span className="h-2.5 w-2.5 border border-[#a855f7]" /> Hidden (occluded)
            </span>
            <span className="flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full border-2 border-slate-400" /> AI focus
            </span>
            <span className="flex items-center gap-1">
              <span className="h-1 w-4 rounded bg-[#22d3ee]" /> AI planned path
            </span>
            <span className="flex items-center gap-1">
              <span className="h-0.5 w-4 border-t-2 border-dashed border-[#f97316]" /> Predicted paths
            </span>
          </div>
          {overlay}
        </>
      )}
    </div>
  );
}
