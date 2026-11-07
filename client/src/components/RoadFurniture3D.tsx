// Traffic signals and signs for the 3D view:
//   - standard vehicle signal heads (red / amber / green lamps with visors and a
//     backplate) on corner poles, facing each approach, with a countdown display
//   - pedestrian signals (red standing man / green walking man) at the crosswalks
//   - speed-limit signs (white disc, red ring), with a SCHOOL ZONE plate in school streets
// The AI driver does not get these states from the simulator: it has to read them
// from (simulated) camera evidence.

import { useMemo } from 'react';
import * as THREE from 'three';
import type { SceneSnapshot } from '../../../shared/types';
import type { Town, TownNode } from '../../../shared/town';

const V = (x: number, y: number, h = 0) => new THREE.Vector3(x, h, -y);
const LAMP = { red: '#ff2a1a', yellow: '#ffb000', green: '#19e36b' } as const;
const LAMP_OFF = { red: '#3a0f0c', yellow: '#3a2a08', green: '#0c2e1a' } as const;

const texCache = new Map<string, THREE.CanvasTexture>();
function canvasTex(key: string, w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  let t = texCache.get(key);
  if (!t) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    draw(c.getContext('2d')!);
    t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    texCache.set(key, t);
  }
  return t;
}

function countdownTex(n: number, color: string) {
  return canvasTex(`cd${n}${color}`, 96, 64, (ctx) => {
    ctx.fillStyle = '#050505';
    ctx.fillRect(0, 0, 96, 64);
    ctx.fillStyle = color;
    ctx.font = 'bold 50px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = color;
    ctx.shadowBlur = 8;
    ctx.fillText(String(Math.max(0, Math.min(99, n))).padStart(2, '0'), 48, 35);
  });
}

/** Standing (stop) or walking (go) figure, lit or dark. */
function pedTex(walk: boolean, lit: boolean) {
  return canvasTex(`ped${walk}${lit}`, 128, 128, (ctx) => {
    ctx.fillStyle = '#070707';
    ctx.fillRect(0, 0, 128, 128);
    const col = lit ? (walk ? '#3df5d0' : '#ff3b1f') : walk ? '#123b33' : '#3b120c';
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = 11;
    ctx.lineCap = 'round';
    if (lit) {
      ctx.shadowColor = col;
      ctx.shadowBlur = 10;
    }
    ctx.beginPath();
    ctx.arc(64, 24, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    if (walk) {
      ctx.moveTo(62, 40);
      ctx.lineTo(56, 72); // body
      ctx.moveTo(60, 48);
      ctx.lineTo(80, 64); // front arm
      ctx.moveTo(60, 48);
      ctx.lineTo(42, 60); // back arm
      ctx.moveTo(56, 72);
      ctx.lineTo(76, 108); // front leg
      ctx.moveTo(56, 72);
      ctx.lineTo(38, 106); // back leg
    } else {
      ctx.moveTo(64, 40);
      ctx.lineTo(64, 76);
      ctx.moveTo(64, 46);
      ctx.lineTo(48, 72);
      ctx.moveTo(64, 46);
      ctx.lineTo(80, 72);
      ctx.moveTo(64, 76);
      ctx.lineTo(54, 110);
      ctx.moveTo(64, 76);
      ctx.lineTo(74, 110);
    }
    ctx.stroke();
  });
}

function speedSignTex(value: number) {
  return canvasTex(`sign${value}`, 128, 128, (ctx) => {
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(64, 64, 62, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#d71920';
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.arc(64, 64, 54, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#111111';
    ctx.font = 'bold 50px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(value), 64, 68);
  });
}

function plateTex(text: string, bg: string, fg: string) {
  return canvasTex(`plate${text}${bg}`, 160, 64, (ctx) => {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 160, 64);
    ctx.strokeStyle = fg;
    ctx.lineWidth = 5;
    ctx.strokeRect(4, 4, 152, 56);
    ctx.fillStyle = fg;
    ctx.font = 'bold 26px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 80, 34);
  });
}

// ---------------------------------------------------------------------------
// Vehicle signal head: local +X faces the traffic it controls.
// ---------------------------------------------------------------------------
function SignalHead({ state, countdown }: { state: string; countdown: number }) {
  const lamps: ['red' | 'yellow' | 'green', number][] = [
    ['red', 0.4],
    ['yellow', 0],
    ['green', -0.4],
  ];
  const cdColor = state === 'red' ? LAMP.red : state === 'yellow' ? LAMP.yellow : LAMP.green;
  return (
    <group>
      {/* backplate */}
      <mesh position={[-0.19, 0, 0]}>
        <boxGeometry args={[0.03, 1.55, 0.8]} />
        <meshStandardMaterial color="#0d0d0d" roughness={0.8} />
      </mesh>
      {/* housing */}
      <mesh>
        <boxGeometry args={[0.34, 1.28, 0.44]} />
        <meshStandardMaterial color="#141414" roughness={0.6} metalness={0.2} />
      </mesh>
      {lamps.map(([c, y]) => {
        const on = state === c;
        return (
          <group key={c} position={[0, y, 0]}>
            <mesh position={[0.172, 0, 0]} rotation={[0, Math.PI / 2, 0]}>
              <circleGeometry args={[0.155, 24]} />
              <meshStandardMaterial color={on ? LAMP[c] : LAMP_OFF[c]} emissive={on ? LAMP[c] : '#000000'} emissiveIntensity={on ? 2.6 : 0} roughness={0.3} />
            </mesh>
            {/* visor (open half-cylinder over the lamp) */}
            <mesh position={[0.31, 0, 0]} rotation={[0, 0, -Math.PI / 2]}>
              <cylinderGeometry args={[0.19, 0.19, 0.28, 16, 1, true, Math.PI, Math.PI]} />
              <meshStandardMaterial color="#0a0a0a" side={THREE.DoubleSide} roughness={0.7} />
            </mesh>
          </group>
        );
      })}
      {/* countdown display */}
      <mesh position={[0.02, -0.86, 0]}>
        <boxGeometry args={[0.1, 0.34, 0.46]} />
        <meshStandardMaterial color="#0b0b0b" />
      </mesh>
      <mesh position={[0.075, -0.86, 0]} rotation={[0, Math.PI / 2, 0]}>
        <planeGeometry args={[0.42, 0.28]} />
        <meshBasicMaterial map={countdownTex(countdown, cdColor)} toneMapped={false} />
      </mesh>
    </group>
  );
}

function PedHead({ walk }: { walk: boolean }) {
  return (
    <group>
      <mesh>
        <boxGeometry args={[0.24, 0.74, 0.38]} />
        <meshStandardMaterial color="#141414" roughness={0.6} />
      </mesh>
      <mesh position={[0.125, 0.18, 0]} rotation={[0, Math.PI / 2, 0]}>
        <planeGeometry args={[0.3, 0.3]} />
        <meshBasicMaterial map={pedTex(false, !walk)} toneMapped={false} />
      </mesh>
      <mesh position={[0.125, -0.18, 0]} rotation={[0, Math.PI / 2, 0]}>
        <planeGeometry args={[0.3, 0.3]} />
        <meshBasicMaterial map={pedTex(true, walk)} toneMapped={false} />
      </mesh>
    </group>
  );
}

interface Corner {
  key: string;
  x: number;
  y: number;
  /** Vehicle head on this corner: heading it faces and the axis it controls. */
  vehicle: { h: number; axis: 'x' | 'y' } | null;
  /** Pedestrian heads: heading they face and the axis whose red light lets people walk. */
  peds: { h: number; axis: 'x' | 'y' }[];
}

function cornersOf(town: Town, n: TownNode): Corner[] {
  const side = (dx: number, dy: number) =>
    n.edges
      .map((id) => town.edges[id])
      .find((e) => {
        const o = town.nodes[e.a === n.id ? e.b : e.a];
        return Math.sign(Math.round(o.x - n.x)) === dx && Math.sign(Math.round(o.y - n.y)) === dy;
      }) ?? null;
  const E = side(1, 0);
  const W = side(-1, 0);
  const N = side(0, 1);
  const S = side(0, -1);
  const d = n.radius + 1.3;
  const mk = (key: string, sx: number, sy: number): Corner => ({ key, x: n.x + sx * d, y: n.y + sy * d, vehicle: null, peds: [] });
  const SE = mk('SE', 1, -1);
  const NE = mk('NE', 1, 1);
  const NW = mk('NW', -1, 1);
  const SW = mk('SW', -1, -1);
  // Far-right corner of each approach (right-hand traffic), facing the drivers.
  if (W) SE.vehicle = { h: Math.PI, axis: 'x' }; // eastbound
  if (E) NW.vehicle = { h: 0, axis: 'x' }; // westbound
  if (S) NE.vehicle = { h: -Math.PI / 2, axis: 'y' }; // northbound
  if (N) SW.vehicle = { h: Math.PI / 2, axis: 'y' }; // southbound
  // Crosswalks across each street: one head at each end, facing the other end.
  if (E?.crosswalks) {
    SE.peds.push({ h: Math.PI / 2, axis: 'x' });
    NE.peds.push({ h: -Math.PI / 2, axis: 'x' });
  }
  if (W?.crosswalks) {
    SW.peds.push({ h: Math.PI / 2, axis: 'x' });
    NW.peds.push({ h: -Math.PI / 2, axis: 'x' });
  }
  if (N?.crosswalks) {
    NW.peds.push({ h: 0, axis: 'y' });
    NE.peds.push({ h: Math.PI, axis: 'y' });
  }
  if (S?.crosswalks) {
    SW.peds.push({ h: 0, axis: 'y' });
    SE.peds.push({ h: Math.PI, axis: 'y' });
  }
  return [SE, NE, NW, SW].filter((c) => c.vehicle || c.peds.length);
}

export function TrafficSignals({ town, lights }: { town: Town; lights: SceneSnapshot['lights'] }) {
  const corners = useMemo(() => new Map(town.nodes.filter((n) => n.hasLight).map((n) => [n.id, cornersOf(town, n)])), [town]);
  return (
    <group>
      {lights.map((l) => (
        <group key={l.node}>
          {(corners.get(l.node) ?? []).map((c) => (
            <group key={c.key} position={V(c.x, c.y)}>
              <mesh position={[0, 2.3, 0]}>
                <cylinderGeometry args={[0.09, 0.11, 4.6, 10]} />
                <meshStandardMaterial color="#3f4650" metalness={0.5} roughness={0.5} />
              </mesh>
              {c.vehicle && (
                <group rotation={[0, c.vehicle.h, 0]}>
                  <group position={[0.36, 3.85, 0]}>
                    <SignalHead state={c.vehicle.axis === 'x' ? l.x : l.y} countdown={c.vehicle.axis === 'x' ? l.cx : l.cy} />
                  </group>
                </group>
              )}
              {c.peds.map((p, i) => (
                <group key={i} rotation={[0, p.h, 0]}>
                  <group position={[0.26, 2.35, 0]}>
                    <PedHead walk={(p.axis === 'x' ? l.x : l.y) === 'red'} />
                  </group>
                </group>
              ))}
            </group>
          ))}
        </group>
      ))}
    </group>
  );
}

export function SpeedSigns({ signs }: { signs: SceneSnapshot['signs'] }) {
  return (
    <group>
      {signs.map((s, i) => (
        <group key={i} position={V(s.x, s.y)} rotation={[0, s.h, 0]}>
          <mesh position={[0, 1.25, 0]}>
            <cylinderGeometry args={[0.04, 0.04, 2.5, 8]} />
            <meshStandardMaterial color="#9aa3ad" metalness={0.6} roughness={0.4} />
          </mesh>
          <mesh position={[0.05, 2.35, 0]} rotation={[0, Math.PI / 2, 0]}>
            <circleGeometry args={[0.38, 32]} />
            <meshBasicMaterial map={speedSignTex(s.value)} toneMapped={false} />
          </mesh>
          <mesh position={[0.03, 2.35, 0]} rotation={[0, -Math.PI / 2, 0]}>
            <circleGeometry args={[0.38, 32]} />
            <meshStandardMaterial color="#8b939c" />
          </mesh>
          {s.school && (
            <mesh position={[0.05, 1.8, 0]} rotation={[0, Math.PI / 2, 0]}>
              <planeGeometry args={[0.62, 0.25]} />
              <meshBasicMaterial map={plateTex('SCHOOL', '#facc15', '#111111')} toneMapped={false} />
            </mesh>
          )}
        </group>
      ))}
    </group>
  );
}

