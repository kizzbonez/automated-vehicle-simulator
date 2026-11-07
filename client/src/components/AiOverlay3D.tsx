// What the AI driver network sees and predicts, drawn into the 3D view:
//   - its own planned trajectory for the next 3 s (cyan ribbon with 1 / 2 / 3 s markers)
//   - the predicted trajectories of tracked people, animals, two-wheelers and cars (dashed)
//   - the 360-degree roof LiDAR scan: free distance in 12 sectors around the car

import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import type { AiView } from '../../../shared/types';

const V = (x: number, y: number, h = 0) => new THREE.Vector3(x, h, -y);
const KIND_COLOR: Record<string, string> = { person: '#f97316', animal: '#eab308', twowheeler: '#a855f7', vehicle: '#60a5fa' };

// Flat arrowhead on the ground, pointing along local +X (rotated to the sim heading).
const arrowGeom = (() => {
  const sh = new THREE.Shape();
  sh.moveTo(0.55, 0);
  sh.lineTo(-0.35, 0.42);
  sh.lineTo(-0.15, 0);
  sh.lineTo(-0.35, -0.42);
  sh.closePath();
  return new THREE.ShapeGeometry(sh);
})();

function Arrow({ x, y, h, size = 1, color, opacity = 0.95, z = 0.16 }: { x: number; y: number; h: number; size?: number; color: string; opacity?: number; z?: number }) {
  return (
    <group position={V(x, y, z)} rotation={[0, h, 0]}>
      <mesh geometry={arrowGeom} rotation={[-Math.PI / 2, 0, 0]} scale={[size, size, size]}>
        <meshBasicMaterial color={color} transparent opacity={opacity} side={THREE.DoubleSide} depthWrite={false} />
      </mesh>
    </group>
  );
}

const headingOf = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.atan2(b.y - a.y, b.x - a.x);

function PlannedPath({ pts }: { pts: { x: number; y: number }[] }) {
  const { geom, chevrons } = useMemo(() => {
    if (pts.length < 2 || Math.hypot(pts[pts.length - 1].x - pts[0].x, pts[pts.length - 1].y - pts[0].y) < 0.6) return { geom: null, chevrons: [] };
    const curve = new THREE.CatmullRomCurve3(pts.map((p) => V(p.x, p.y, 0.12)));
    // Chevrons along the path, pointing the way the car will go.
    const chevrons = [0.2, 0.4, 0.6, 0.8, 0.995].map((u) => {
      const p = curve.getPointAt(u);
      const t = curve.getTangentAt(u);
      return { x: p.x, y: -p.z, h: Math.atan2(-t.z, t.x), end: u > 0.99 };
    });
    return { geom: new THREE.TubeGeometry(curve, 24, 0.13, 6, false), chevrons };
  }, [pts]);
  useEffect(() => () => geom?.dispose(), [geom]);
  if (!geom) return null;
  return (
    <group>
      <mesh geometry={geom}>
        <meshBasicMaterial color="#22d3ee" transparent opacity={0.85} />
      </mesh>
      {chevrons.map((c, i) => (
        <Arrow key={i} x={c.x} y={c.y} h={c.h} size={c.end ? 1.5 : 0.85} color={c.end ? '#06b6d4' : '#a5f3fc'} z={0.17} />
      ))}
      {pts.slice(1).map((p, i) => (
        <mesh key={i} position={V(p.x, p.y, 0.14)} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[0.32, 0.5, 20]} />
          <meshBasicMaterial color="#22d3ee" transparent opacity={0.9 - i * 0.2} side={THREE.DoubleSide} />
        </mesh>
      ))}
    </group>
  );
}

function Forecast({ o }: { o: AiView['objects'][number] }) {
  const line = useMemo(() => {
    const g = new THREE.BufferGeometry().setFromPoints([V(o.x, o.y, 0.2), ...o.pts.map((p) => V(p.x, p.y, 0.2))]);
    const l = new THREE.Line(g, new THREE.LineDashedMaterial({ color: KIND_COLOR[o.kind] ?? '#e5e7eb', dashSize: 0.5, gapSize: 0.35 }));
    l.computeLineDistances();
    return l;
  }, [o]);
  useEffect(
    () => () => {
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    },
    [line],
  );
  const c = KIND_COLOR[o.kind] ?? '#e5e7eb';
  const all = [{ x: o.x, y: o.y }, ...o.pts];
  const last = all[all.length - 1];
  const prev = all[all.length - 2];
  const moving = Math.hypot(last.x - all[0].x, last.y - all[0].y) > 0.4;
  return (
    <group>
      <primitive object={line} />
      {moving && <Arrow x={last.x} y={last.y} h={headingOf(prev, last)} size={o.kind === 'vehicle' ? 1.3 : 0.8} color={c} z={0.22} />}
      {o.pts.map((p, i) => (
        <mesh key={i} position={V(p.x, p.y, 0.25)}>
          <sphereGeometry args={[0.16 - i * 0.03, 10, 8]} />
          <meshBasicMaterial color={c} transparent opacity={0.85 - i * 0.22} />
        </mesh>
      ))}
    </group>
  );
}

/** 12 ground wedges around the car: radius = free distance, colour by how close. */
function LidarRing({ x, y, h, dist }: { x: number; y: number; h: number; dist: number[] }) {
  const geom = useMemo(() => {
    const pos: number[] = [];
    const col: number[] = [];
    const inner = 2.7;
    const step = (Math.PI * 2) / dist.length;
    dist.forEach((d, k) => {
      const r = inner + Math.min(22, d);
      const c = new THREE.Color(d < 3 ? '#ef4444' : d < 8 ? '#f59e0b' : '#22c55e');
      const a0 = h + k * step - step / 2 + 0.02;
      const a1 = h + k * step + step / 2 - 0.02;
      const segs = 4;
      for (let s = 0; s < segs; s++) {
        const u0 = a0 + ((a1 - a0) * s) / segs;
        const u1 = a0 + ((a1 - a0) * (s + 1)) / segs;
        const p = (a: number, rr: number) => [x + Math.cos(a) * rr, 0.08, -(y + Math.sin(a) * rr)];
        const quad = [p(u0, inner), p(u0, r), p(u1, r), p(u0, inner), p(u1, r), p(u1, inner)];
        for (const q of quad) {
          pos.push(...q);
          col.push(c.r, c.g, c.b);
        }
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    return g;
  }, [x, y, h, dist]);
  useEffect(() => () => geom.dispose(), [geom]);
  return (
    <mesh geometry={geom}>
      <meshBasicMaterial vertexColors transparent opacity={0.2} side={THREE.DoubleSide} depthWrite={false} />
    </mesh>
  );
}

export default function AiOverlay3D({ ai, ego, show }: { ai: AiView | null; ego: { x: number; y: number; h: number }; show: { path: boolean; forecast: boolean; lidar: boolean } }) {
  if (!ai) return null;
  return (
    <group>
      {show.lidar && ai.lidar.length > 0 && <LidarRing x={ego.x} y={ego.y} h={ego.h} dist={ai.lidar} />}
      {show.path && <PlannedPath pts={ai.traj} />}
      {show.forecast && ai.objects.map((o) => <Forecast key={o.id} o={o} />)}
    </group>
  );
}
