// Export / import of a JSON bundle: model weights + registry, settings and the
// HD map versions. Lets a class move a trained fleet between machines.

import { db } from './db';
import { broadcast } from './hub';
import { listModels } from './registry';
import { getSettings, replaceSettings } from './settings';
import { exportMapState, restoreMapState } from './sim/mapService';

export function exportBundle() {
  const models = db.prepare('SELECT version, created_at, status, stage, training_run_id, parent_version, train_size, sha256, weights, feature_stats, approved_by, approved_at, deployed_at, eval, gate, lineage, shadow, canary, notes FROM models ORDER BY id').all() as any[];
  return {
    format: 'av-fleet-platform-bundle',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: getSettings(),
    models,
    maps: exportMapState(),
  };
}

export function importBundle(b: any): { models: number; settings: boolean; maps: boolean } {
  if (!b || b.format !== 'av-fleet-platform-bundle') throw new Error('Not an AV platform bundle file.');
  let n = 0;
  const upsert = db.prepare(`INSERT INTO models (version, created_at, status, stage, training_run_id, parent_version, train_size, sha256, weights, feature_stats, approved_by, approved_at, deployed_at, eval, gate, lineage, shadow, canary, notes)
    VALUES (@version, @created_at, @status, @stage, @training_run_id, @parent_version, @train_size, @sha256, @weights, @feature_stats, @approved_by, @approved_at, @deployed_at, @eval, @gate, @lineage, @shadow, @canary, @notes)
    ON CONFLICT(version) DO UPDATE SET status = excluded.status, weights = excluded.weights, sha256 = excluded.sha256, eval = excluded.eval, gate = excluded.gate, lineage = excluded.lineage, approved_by = excluded.approved_by, approved_at = excluded.approved_at, deployed_at = excluded.deployed_at, notes = excluded.notes`);
  db.transaction(() => {
    for (const m of b.models ?? []) {
      upsert.run({ stage: null, training_run_id: null, parent_version: null, feature_stats: null, approved_by: null, approved_at: null, deployed_at: null, eval: null, gate: null, lineage: null, shadow: null, canary: null, notes: null, ...m });
      n++;
    }
  })();
  if (b.settings) replaceSettings(b.settings);
  if (b.maps) restoreMapState(b.maps);
  broadcast('models', listModels());
  return { models: n, settings: !!b.settings, maps: !!b.maps };
}
