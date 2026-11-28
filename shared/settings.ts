// Configurable thresholds. Stored in SQLite and editable on the Settings page.

export interface AlertRuleSettings {
  emergency: boolean;
  pathB: boolean;
  collision: boolean;
  qualityPassRate: boolean;
  cameraDegraded: boolean;
  drift: boolean;
  vehicleOffline: boolean;
  otaFailure: boolean;
  tamperedPackage: boolean;
  mapDelayed: boolean;
  canary: boolean;
  unknownVehicle: boolean;
}

export interface Settings {
  /** Safe-to-proceed: minimum AI confidence. */
  confidenceThreshold: number;
  /** Independent Safety Monitor (Path B): brake if TTC below this (s). */
  pathBTtcS: number;
  /** "Low collision risk" means TTC above this (s). */
  lowRiskTtcS: number;
  /** Timeliness: maximum sensor latency for live events (ms). */
  latencyBudgetMs: number;
  /** Timeliness: maximum clock skew between sensors (ms). */
  clockSkewBudgetMs: number;
  /** Sensor health: GPS drift above this (m) is not healthy. */
  gpsDriftLimitM: number;
  /** Speed cap used for the minimal-risk manoeuvre in DEGRADED mode (km/h). */
  degradedSpeedKmh: number;
  driftThreshold: number;
  qualityPassRateMin: number;
  cameraDegradedMaxPct: number;
  offlineAfterS: number;
  alertRules: AlertRuleSettings;
  /** OTA: wait this long after each stage and check for new safety alerts. */
  otaSoakSeconds: number;
  otaAutoRollback: boolean;
  autoDeployMaps: boolean;
  /** Evaluation gate tolerance for rate metrics (e.g. 0.01 = 1 percentage point). */
  gateTolerance: number;
  selfTraining: {
    enabled: boolean;
    hardCaseTrigger: number;
    driftTrigger: boolean;
    recallTrigger: boolean;
    recallTarget: number;
    pathBRateTrigger: boolean;
    scheduleMinutes: number;
    minMinutesBetweenRuns: number;
    epochs: number;
    oversampleFactor: number;
    shadowSeconds: number;
    canarySeconds: number;
    canaryVehicle: string;
  };
  scenario: {
    difficulty: number;
    randomEncounters: boolean;
    fixedSeed: number | null;
  };
  driving: {
    /**
     * Code assist driving: the rule-based driver (the same "instructor" that labels the
     * AI driver's training data) steers and works the pedals of the live fleet, on the road
     * and in parking lots. The AI perception network still decides proceed / slow / brake,
     * and Path B still overrides. Off = the AI driver network drives everything.
     */
    codeAssist: boolean;
  };
  parking: {
    /** Fleet cars occasionally drive to a parking lot and park with the deployed parking skill. */
    autoPark: boolean;
    dwellSeconds: number;
    intervalMinutes: number;
  };
  environment: {
    light: 'auto' | 'day' | 'night' | 'glare';
    weather: 'auto' | 'clear' | 'rain' | 'fog';
    /** Real minutes for one simulated day when light = auto. */
    dayLengthMinutes: number;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  confidenceThreshold: 0.7,
  pathBTtcS: 2.0,
  lowRiskTtcS: 4.0,
  latencyBudgetMs: 100,
  clockSkewBudgetMs: 50,
  gpsDriftLimitM: 3,
  degradedSpeedKmh: 15,
  driftThreshold: 0.4,
  qualityPassRateMin: 95,
  cameraDegradedMaxPct: 30,
  offlineAfterS: 5,
  alertRules: {
    emergency: true,
    pathB: true,
    collision: true,
    qualityPassRate: true,
    cameraDegraded: true,
    drift: true,
    vehicleOffline: true,
    otaFailure: true,
    tamperedPackage: true,
    mapDelayed: true,
    canary: true,
    unknownVehicle: true,
  },
  otaSoakSeconds: 15,
  otaAutoRollback: true,
  autoDeployMaps: true,
  gateTolerance: 0.02,
  selfTraining: {
    enabled: true,
    hardCaseTrigger: 500,
    driftTrigger: true,
    recallTrigger: true,
    recallTarget: 0.95,
    pathBRateTrigger: true,
    scheduleMinutes: 30,
    minMinutesBetweenRuns: 4,
    epochs: 8,
    oversampleFactor: 4,
    shadowSeconds: 40,
    canarySeconds: 40,
    canaryVehicle: 'V005',
  },
  scenario: {
    difficulty: 0.5,
    randomEncounters: true,
    fixedSeed: null,
  },
  driving: {
    codeAssist: true,
  },
  parking: {
    autoPark: true,
    dwellSeconds: 30,
    intervalMinutes: 6,
  },
  environment: {
    light: 'auto',
    weather: 'auto',
    dayLengthMinutes: 20,
  },
};

/** Deep-merge saved settings over the defaults so new keys get default values. */
export function mergeSettings(saved: unknown): Settings {
  const out = structuredClone(DEFAULT_SETTINGS) as any;
  const walk = (target: any, src: any) => {
    if (!src || typeof src !== 'object') return;
    for (const k of Object.keys(target)) {
      if (!(k in src)) continue;
      if (target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) walk(target[k], src[k]);
      else target[k] = src[k];
    }
  };
  walk(out, saved);
  return out as Settings;
}
