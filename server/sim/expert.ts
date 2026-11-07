// Rule-based "expert driver". It sees the simulation's ground truth (the real
// object, its true distance and closing speed, even if the sensors missed it)
// and says what a careful human driver would do. It plays two roles:
//   1. labels the synthetic data used to train model v1, and
//   2. hindsight-labels clean driving logs (like a human annotator would).
// It is never used to drive the car. It only reacts to "knowable" hazards
// (visible and detected by at least one sensor); nobody can be blamed for not
// reacting to something no sensor could perceive.

import { CLASS_PROPS, type Action } from '../../shared/constants';
import { stopDistance, type Env, type Hazard } from './world';

export interface ExpertInput {
  egoV: number;
  hazard: Hazard | null;
  occluderNear: boolean;
  vruZone: boolean;
  sensorDegraded: boolean;
  env: Env;
}

export function expertLabel(i: ExpertInput): Action {
  const h = i.hazard;
  if (h && h.visibleFrac > 0 && h.detected) {
    const props = CLASS_PROPS[h.actor.cls];
    const stop = stopDistance(i.egoV, i.env, 0.45);
    const ttc = h.ttc ?? Infinity;
    // Standing still right behind something: hold the brake.
    if (i.egoV < 1 && h.gap < 3) return 'brake';
    if (props.group === 'vehicle') {
      if (ttc < 1.8 || (h.gap < stop + 1 && i.egoV > 1)) return 'brake';
      if (ttc < 3.0) return 'slow';
    } else {
      if (ttc < 2.6 || (h.gap < stop + 2.5 && i.egoV > 0.5)) return 'brake';
      if ((props.vru && h.gap < 7) || (props.group === 'static' && h.gap < 6)) return 'brake';
      if (ttc < 5 || (props.vru && h.gap < 25) || (props.group === 'static' && h.gap < 30)) return 'slow';
    }
  }
  if (i.sensorDegraded) return 'slow';
  // Defensive driving: slow down past large parked vehicles where children may appear.
  if (i.occluderNear && i.vruZone && i.egoV > 4.5) return 'slow';
  return 'proceed';
}
