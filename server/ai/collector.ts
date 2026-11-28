// Automatic data collection and labelling for the driving logs.
//
// Only frames that passed the quality gate are ever logged. Normal frames are
// sampled at ~1 Hz and labelled in hindsight by the expert driver. "Hard
// cases" are logged at the full 10 Hz around interesting moments and labelled
// from the outcome:
//   path_b       Path B had to intervene  -> the AI should have braked
//   takeover     the safety operator took over -> the human action is the label
//   misdetection the safety monitor saw an object in the path that the AI ignored
//   near_miss    the car passed within 1 m of a person, animal or obstacle
//   collision    (simulation only) the car hit something

import type { Action } from '../../shared/constants';
import type { TickResult } from '../sim/agent';

export interface LogRow {
  vehicle_id: string;
  features: number[];
  label: Action;
  label_source: string;
  hard_case: boolean;
  hard_type: string | null;
  object_class: string;
  occluded: boolean;
  night: boolean;
  weather: string;
  scenario_id: string | null;
  model_version: string;
}

interface Buffered {
  row: LogRow;
  hazard: boolean;
}

export class HardCaseCollector {
  private buffers = new Map<string, Buffered[]>();
  private windows = new Map<string, { until: number; type: string }>();
  private ticks = new Map<string, number>();
  /** Hard-case frames logged per object, so one long encounter cannot flood the dataset. */
  private perActor = new Map<number, number>();

  consume(vid: string, r: TickResult, t: number, modelVersion: string, env: { light: string; weather: string }): LogRow[] {
    if (!r.validationOk) return []; // quarantined / rejected data never reaches the logs
    const out: LogRow[] = [];
    const n = (this.ticks.get(vid) ?? 0) + 1;
    this.ticks.set(vid, n);
    const visibleHazard = !!r.truth && r.truth.detected;
    const base: LogRow = {
      vehicle_id: vid,
      features: r.features,
      label: r.expert,
      label_source: 'expert',
      hard_case: false,
      hard_type: null,
      object_class: visibleHazard ? r.truth!.actor.cls : 'none',
      occluded: !!r.truth?.actor.data.wasOccluded,
      night: env.light === 'night',
      weather: env.weather,
      scenario_id: r.truth?.actor.scenario ?? null,
      model_version: modelVersion,
    };
    const buf = this.buffers.get(vid) ?? [];
    const actorId = r.truth?.actor.id ?? -1;
    const budget = (id: number, max = 30) => {
      const n = this.perActor.get(id) ?? 0;
      if (n >= max) return false;
      this.perActor.set(id, n + 1);
      if (this.perActor.size > 5000) this.perActor.clear();
      return true;
    };
    const flush = (type: string) => {
      for (const b of buf) if (b.hazard && b.row.label !== 'proceed') out.push({ ...b.row, hard_case: true, hard_type: type, label_source: type });
      buf.length = 0;
    };

    const nearMiss = r.worldEvents.some((e) => e.type === 'near_miss');
    const collision = r.worldEvents.some((e) => e.type === 'collision');
    if (r.pathBOnset) {
      flush('path_b');
      this.windows.set(vid, { until: t + 1.5, type: 'path_b' });
    }
    if (nearMiss || collision) {
      flush(collision ? 'collision' : 'near_miss');
      this.windows.set(vid, { until: t + 1.0, type: collision ? 'collision' : 'near_miss' });
    }

    const win = this.windows.get(vid);
    let logged = false;
    if (r.takeover?.override) {
      // Only a real override (the operator braked for a hazard the AI ignored) labels a frame.
      // "Operator watching" a car stuck behind a blockage is not a hazard decision: logging it
      // at 10 Hz as "slow" once flooded the dataset and every retrained candidate failed the gate.
      out.push({ ...base, label: r.takeover.action, label_source: 'takeover', hard_case: true, hard_type: 'takeover' });
      logged = true;
    } else if (win && t <= win.until) {
      // Outcome label: Path B braked, so the AI should have braked - unless hindsight
      // shows there was nothing to react to (then keep the expert label).
      const label: Action = r.pathBActive && r.expert !== 'proceed' ? 'brake' : r.expert;
      if ((visibleHazard || r.pathBActive) && budget(actorId, 40)) {
        out.push({ ...base, label, label_source: win.type, hard_case: true, hard_type: win.type });
        logged = true;
      }
    } else if (visibleHazard && r.expert !== 'proceed' && r.aiAction === 'proceed' && r.featureInput.speedKmh > 4 && budget(actorId, 15)) {
      // Misdetection: the independent sensors saw it (confirmed return) but the AI did not react.
      const seen = r.perception.detections.some((d) => d.actor === r.truth!.actor && (d.lidarPts >= 3 || d.radar >= 0.1));
      if (seen) {
        out.push({ ...base, label_source: 'misdetection', hard_case: true, hard_type: 'misdetection' });
        logged = true;
      }
    }
    if (!logged && n % 10 === 0) out.push(base);

    buf.push({ row: base, hazard: visibleHazard });
    if (buf.length > 25) buf.shift();
    this.buffers.set(vid, buf);
    return out;
  }
}
