// CSV import + data-quality profile report. Every row goes through the same
// quality gate as live data. Re-importing replaces the previous CSV import.

import { FLEET_IDS, QUALITY_DIMENSIONS } from '../../shared/constants';
import { audit, type Actor } from '../audit';
import { db, parseJson } from '../db';
import { broadcast } from '../hub';
import { findIdGaps, QualityGate, type GateFailure } from './gate';
import { addQuarantine, persistGated, storeFailures } from './store';

export function parseCsv(text: string): { header: string[]; rows: Record<string, string>[] } {
  const lines: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) lines.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) lines.push(row);
  }
  const header = (lines.shift() ?? []).map((h) => h.trim());
  const rows = lines.map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ''])));
  return { header, rows };
}

export interface ProfileReport {
  filename: string;
  importedAt: number;
  importedBy: string;
  rows: number;
  columns: { name: string; blanks: number; distinct: number; min: number | null; max: number | null; mean: number | null; invalid: number; examples: string[] }[];
  summary: { total: number; uniqueIds: number; pass: number; corrected: number; quarantine: number; investigate: number; reject: number; duplicates: number; gaps: number; cleanForTraining: number; passRate: number };
  byDimension: Record<string, number>;
  issues: { event_id: string; vehicle_id: string; field: string; value: string; dimension: string; rule: string; action: string; recordAction: string; reason: string; recommendation: string }[];
  recommendations: string[];
}

const NUMERIC = new Set(['gps_latitude', 'gps_longitude', 'speed_kmh', 'radar_distance_m', 'brake_event']);

export function importCsv(text: string, filename: string, actor: Actor): ProfileReport {
  const { header, rows } = parseCsv(text);
  const now = Date.now();
  const tx = db.transaction(() => {
    // Re-import replaces the previous CSV import (live data is untouched).
    db.prepare("DELETE FROM quality_results WHERE source = 'csv'").run();
    db.prepare("DELETE FROM quarantine WHERE source = 'csv'").run();
    db.prepare("DELETE FROM events WHERE source = 'csv'").run();
    const gate = new QualityGate(new Set(FLEET_IDS));
    const issues: ProfileReport['issues'] = [];
    const statusCount = { pass: 0, corrected: 0, quarantine: 0, investigate: 0, reject: 0 };
    const byDimension: Record<string, number> = Object.fromEntries(QUALITY_DIMENSIONS.map((d) => [d, 0]));
    let duplicates = 0;
    for (const raw of rows) {
      const outcome = gate.check(raw, { mode: 'csv', receivedAt: now, latencyBudgetMs: 100, clockSkewBudgetMs: 50 });
      persistGated(raw, outcome, 'csv', now);
      statusCount[outcome.status]++;
      for (const f of new Set(outcome.failures.map((x) => x.dimension))) byDimension[f]++;
      if (outcome.failures.some((f) => f.rule === 'duplicate_event_id')) duplicates++;
      for (const f of outcome.failures) issues.push(toIssue(raw, f, outcome.action ?? f.action));
    }
    // Gaps in the ID sequence (e.g. AV0072 missing)
    const gaps = findIdGaps(rows.map((r) => r.event_id ?? ''));
    for (const g of gaps) {
      const raw = { event_id: g.missing, vehicle_id: '' };
      const f: GateFailure = { rule: 'id_sequence_gap', dimension: 'uniqueness', action: 'investigate', reason: `Missing event ${g.missing}: gap in the ID sequence between ${g.before} and ${g.after}`, recommendation: 'Ask the vehicle team whether this event was lost in transfer or never recorded.' };
      storeFailures(null, raw, [f], 'investigate', 'csv', now);
      addQuarantine(null, raw, 'investigate', [f.reason], null, 'csv', now);
      byDimension.uniqueness++;
      issues.push(toIssue(raw, f, 'investigate'));
    }
    const columns = header.map((name) => {
      const vals = rows.map((r) => r[name] ?? '');
      const blanks = vals.filter((v) => v.trim() === '').length;
      const nums = NUMERIC.has(name) ? vals.filter((v) => v.trim() !== '').map(Number) : [];
      const finite = nums.filter((n) => Number.isFinite(n));
      return {
        name,
        blanks,
        distinct: new Set(vals).size,
        min: finite.length ? Math.min(...finite) : null,
        max: finite.length ? Math.max(...finite) : null,
        mean: finite.length ? Math.round((finite.reduce((s, n) => s + n, 0) / finite.length) * 100) / 100 : null,
        invalid: issues.filter((i) => i.field === name).length,
        examples: [...new Set(vals)].slice(0, 4),
      };
    });
    const clean = statusCount.pass + statusCount.corrected;
    const report: ProfileReport = {
      filename,
      importedAt: now,
      importedBy: actor.name,
      rows: rows.length,
      columns,
      summary: {
        total: rows.length,
        uniqueIds: new Set(rows.map((r) => r.event_id)).size,
        ...statusCount,
        duplicates,
        gaps: gaps.length,
        cleanForTraining: clean,
        passRate: rows.length ? Math.round((clean / rows.length) * 1000) / 10 : 0,
      },
      byDimension,
      issues,
      recommendations: [
        'Reject physically impossible values (latitude 98.5, speed -20 or 280 km/h, negative radar distance); never "fix" them by guessing.',
        'Recover blank fields and the free-text timestamp ("yesterday afternoon") from the raw vehicle logs before the rows can be used.',
        'Normalise label spellings at the source ("centre" -> "Center") and agree a fixed vocabulary for camera_status ("Working" is not allowed).',
        'Investigate vehicle V999: it is not in the fleet registry (typo or unregistered vehicle).',
        'Keep the first copy of duplicated event AV0071 and find out why AV0072 is missing.',
        'Send the close-object/no-brake rows to human review: they are either near misses (valuable hard cases) or wrong brake labels.',
        'Only rows that pass or are auto-corrected are used for training; everything else stays in quarantine until a Data Steward decides.',
      ],
    };
    db.prepare('INSERT INTO csv_imports (filename, imported_at, imported_by, report) VALUES (?, ?, ?, ?)').run(filename, now, actor.name, JSON.stringify(report));
    return report;
  });
  const report = tx();
  audit(actor, 'csv.import', filename, { rows: report.rows, clean: report.summary.cleanForTraining, issues: report.issues.length });
  broadcast('csv-report', report);
  return report;
}

function toIssue(raw: Record<string, any>, f: GateFailure, recordAction: string): ProfileReport['issues'][number] {
  return {
    event_id: String(raw.event_id ?? ''),
    vehicle_id: String(raw.vehicle_id ?? ''),
    field: f.field ?? (f.dimension === 'accuracy' ? 'radar_distance_m / speed_kmh / brake_event' : ''),
    value: f.value === undefined ? '' : String(f.value),
    dimension: f.dimension,
    rule: f.rule,
    action: f.action,
    recordAction,
    reason: f.reason,
    recommendation: f.recommendation ?? '',
  };
}

export function latestReport(): ProfileReport | null {
  const row = db.prepare('SELECT report FROM csv_imports ORDER BY id DESC LIMIT 1').get() as { report: string } | undefined;
  return row ? parseJson<ProfileReport | null>(row.report, null) : null;
}
