// Domain constants shared by the server (simulator, quality gate, AI) and the
// dashboard. Keeping them in one place guarantees that the data-quality rules,
// the simulator and the UI agree on allowed values.

export const APP_NAME = 'AV Fleet Data & AI Monitoring Platform';
export const DISCLAIMER =
  'Educational simulation for an AI system design course. Not a real autonomous driving system.';

/** Operating area (Metro Manila). Events outside it fail the validity rule. */
export const OPERATING_AREA = { latMin: 14.3, latMax: 14.9, lonMin: 120.8, lonMax: 121.3 };

export interface FleetVehicleDef {
  id: string;
  name: string;
  district: string;
  /** South-west corner of this vehicle's copy of the procedural town. */
  anchorLat: number;
  anchorLon: number;
}

/** Fleet registry. Integrity rule: events from any other vehicle_id are investigated. */
export const FLEET: FleetVehicleDef[] = [
  { id: 'V001', name: 'AV-01', district: 'Makati CBD', anchorLat: 14.5512, anchorLon: 121.0165 },
  { id: 'V002', name: 'AV-02', district: 'Quezon City', anchorLat: 14.6455, anchorLon: 121.0420 },
  { id: 'V003', name: 'AV-03', district: 'Manila (Ermita)', anchorLat: 14.5790, anchorLon: 120.9795 },
  { id: 'V004', name: 'AV-04', district: 'Pasig (Ortigas)', anchorLat: 14.5805, anchorLon: 121.0570 },
  { id: 'V005', name: 'AV-05', district: 'Parañaque', anchorLat: 14.4890, anchorLon: 121.0140 },
];
export const FLEET_IDS = FLEET.map((v) => v.id);

export const DECISIONS = ['PROCEED', 'DEGRADED', 'EMERGENCY'] as const;
export type Decision = (typeof DECISIONS)[number];

export const ACTIONS = ['proceed', 'slow', 'brake'] as const;
export type Action = (typeof ACTIONS)[number];

export const LANES = ['Left', 'Center', 'Right'] as const;
export type Lane = (typeof LANES)[number];

export const CAMERA_STATUSES = ['OK', 'Degraded'] as const;
export const LIDAR_STATUSES = ['OK', 'Degraded', 'Dropout'] as const;
export const WEATHERS = ['clear', 'rain', 'fog'] as const;
export type Weather = (typeof WEATHERS)[number];
export const LIGHT_CONDITIONS = ['day', 'night', 'glare'] as const;
export type LightCondition = (typeof LIGHT_CONDITIONS)[number];

/**
 * Object classes. The first 13 are the classes listed in the course brief;
 * pedestrian_elderly and bus are small extensions so elderly pedestrians and
 * buses (named in the 3D-world requirements) have their own class. "none"
 * means the event has no object in range.
 */
export const OBJECT_CLASSES = [
  'pedestrian_adult',
  'pedestrian_child',
  'pedestrian_elderly',
  'dog',
  'cat',
  'cyclist',
  'motorcycle',
  'tricycle',
  'jeepney',
  'bus',
  'car',
  'cone',
  'debris',
  'pothole',
  'barrier',
] as const;
export type ObjectClass = (typeof OBJECT_CLASSES)[number];
export const ALLOWED_OBJECT_CLASSES: string[] = [...OBJECT_CLASSES, 'none'];

/** Classes treated as rare-but-critical for oversampling and the promotion gate. */
export const CRITICAL_CLASSES: ObjectClass[] = ['pedestrian_child', 'dog', 'cat', 'pedestrian_elderly'];
/** Classes whose recall is reported per class on the Model Performance page. */
export const REPORTED_CLASSES: ObjectClass[] = [
  'pedestrian_adult',
  'pedestrian_child',
  'pedestrian_elderly',
  'dog',
  'cat',
  'cyclist',
  'motorcycle',
  'cone',
  'debris',
  'pothole',
  'barrier',
];

export type ClassGroup = 'person' | 'animal' | 'twowheeler' | 'vehicle' | 'static';

export interface ClassProps {
  label: string;
  group: ClassGroup;
  /** Vulnerable road user (people, animals, riders). */
  vru: boolean;
  len: number;
  wid: number;
  height: number;
  /** Effective area seen by the LiDAR (m^2). Small objects return few points. */
  lidarArea: number;
  /** Radar cross-section factor 0..1. Animals and debris give weak returns. */
  rcs: number;
  /** Camera detection probability in ideal conditions at close range. */
  camBase: number;
  /** Distance (m) beyond which the camera detector no longer finds this class. */
  camRange: number;
  /** Typical speed (m/s). */
  speed: number;
  color: string;
}

export const CLASS_PROPS: Record<ObjectClass, ClassProps> = {
  pedestrian_adult: { label: 'Adult pedestrian', group: 'person', vru: true, len: 0.5, wid: 0.5, height: 1.7, lidarArea: 0.8, rcs: 0.25, camBase: 0.97, camRange: 75, speed: 1.3, color: '#2563eb' },
  pedestrian_child: { label: 'Child', group: 'person', vru: true, len: 0.4, wid: 0.4, height: 1.1, lidarArea: 0.42, rcs: 0.12, camBase: 0.92, camRange: 55, speed: 1.8, color: '#f59e0b' },
  pedestrian_elderly: { label: 'Elderly pedestrian', group: 'person', vru: true, len: 0.5, wid: 0.5, height: 1.6, lidarArea: 0.75, rcs: 0.22, camBase: 0.95, camRange: 70, speed: 0.7, color: '#7c3aed' },
  dog: { label: 'Dog', group: 'animal', vru: true, len: 0.9, wid: 0.35, height: 0.6, lidarArea: 0.32, rcs: 0.06, camBase: 0.85, camRange: 40, speed: 2.5, color: '#92400e' },
  cat: { label: 'Cat', group: 'animal', vru: true, len: 0.5, wid: 0.2, height: 0.3, lidarArea: 0.1, rcs: 0.02, camBase: 0.75, camRange: 25, speed: 3.0, color: '#57534e' },
  cyclist: { label: 'Cyclist', group: 'twowheeler', vru: true, len: 1.8, wid: 0.6, height: 1.7, lidarArea: 1.0, rcs: 0.35, camBase: 0.95, camRange: 80, speed: 4.5, color: '#16a34a' },
  motorcycle: { label: 'Motorcycle', group: 'twowheeler', vru: true, len: 2.0, wid: 0.8, height: 1.4, lidarArea: 1.1, rcs: 0.5, camBase: 0.96, camRange: 100, speed: 11, color: '#dc2626' },
  tricycle: { label: 'Tricycle', group: 'vehicle', vru: false, len: 2.6, wid: 1.4, height: 1.6, lidarArea: 2.2, rcs: 0.7, camBase: 0.97, camRange: 100, speed: 7, color: '#0891b2' },
  jeepney: { label: 'Jeepney', group: 'vehicle', vru: false, len: 6.5, wid: 2.0, height: 2.6, lidarArea: 5.2, rcs: 1.0, camBase: 0.99, camRange: 140, speed: 9, color: '#ca8a04' },
  bus: { label: 'Bus', group: 'vehicle', vru: false, len: 11, wid: 2.5, height: 3.2, lidarArea: 8, rcs: 1.0, camBase: 0.99, camRange: 150, speed: 9, color: '#1d4ed8' },
  car: { label: 'Car', group: 'vehicle', vru: false, len: 4.4, wid: 1.8, height: 1.5, lidarArea: 2.7, rcs: 0.9, camBase: 0.99, camRange: 130, speed: 11, color: '#64748b' },
  cone: { label: 'Traffic cone', group: 'static', vru: false, len: 0.4, wid: 0.4, height: 0.7, lidarArea: 0.2, rcs: 0.05, camBase: 0.85, camRange: 50, speed: 0, color: '#f97316' },
  debris: { label: 'Fallen debris', group: 'static', vru: false, len: 0.7, wid: 0.6, height: 0.25, lidarArea: 0.15, rcs: 0.15, camBase: 0.6, camRange: 35, speed: 0, color: '#78716c' },
  pothole: { label: 'Pothole', group: 'static', vru: false, len: 0.9, wid: 0.9, height: 0.05, lidarArea: 0.12, rcs: 0.0, camBase: 0.55, camRange: 30, speed: 0, color: '#1c1917' },
  barrier: { label: 'Construction barrier', group: 'static', vru: false, len: 0.5, wid: 2.0, height: 1.0, lidarArea: 2.0, rcs: 0.4, camBase: 0.95, camRange: 70, speed: 0, color: '#facc15' },
};

export const QUALITY_DIMENSIONS = [
  'completeness',
  'validity',
  'consistency',
  'uniqueness',
  'integrity',
  'timeliness',
  'accuracy',
] as const;
export type QualityDimension = (typeof QUALITY_DIMENSIONS)[number];

/** Each failed record gets exactly one action; the most severe failure wins. */
export const QUALITY_ACTIONS = ['correct', 'investigate', 'quarantine', 'reject'] as const;
export type QualityAction = (typeof QUALITY_ACTIONS)[number];
export const ACTION_SEVERITY: Record<QualityAction, number> = { correct: 1, investigate: 2, quarantine: 3, reject: 4 };

/** pass = clean; corrected = auto-fixed and clean; the rest never reach the model or training data. */
export type QualityStatus = 'pass' | 'corrected' | 'investigate' | 'quarantine' | 'reject';

/**
 * Permission registry (like Django's auth permissions). Users get permissions through their
 * groups and through permissions given to them directly; superusers have all of them.
 * Viewing the dashboards only needs an active account; permissions gate the actions.
 */
export const PERMISSIONS = {
  'alerts.ack': { app: 'Alerts', label: 'Acknowledge and resolve alerts' },
  'alerts.rules': { app: 'Alerts', label: 'Edit alert rules and thresholds' },
  'quarantine.decide': { app: 'Data quality', label: 'Decide on quarantined records' },
  'csv.import': { app: 'Data quality', label: 'Import CSV data' },
  train: { app: 'Models', label: 'Start training runs' },
  'models.approve': { app: 'Models', label: 'Approve model candidates (Safety Reviewer)' },
  deploy: { app: 'Models', label: 'Deploy OTA updates and roll back' },
  'settings.edit': { app: 'Platform', label: 'Edit platform settings' },
  bundle: { app: 'Platform', label: 'Export and import bundles' },
  faults: { app: 'Demo control', label: 'Inject faults' },
  scenarios: { app: 'Demo control', label: 'Run scenarios' },
  /** Send a vehicle somewhere: parking, pickup / drop-off trips. */
  dispatch: { app: 'Demo control', label: 'Dispatch vehicles (parking, trips)' },
  'auth.view_user': { app: 'Accounts', label: 'View users' },
  'auth.add_user': { app: 'Accounts', label: 'Add users and send invites' },
  'auth.change_user': { app: 'Accounts', label: 'Change users (details, groups, passwords, sessions)' },
  'auth.delete_user': { app: 'Accounts', label: 'Delete users' },
  'auth.view_group': { app: 'Accounts', label: 'View groups' },
  'auth.add_group': { app: 'Accounts', label: 'Add groups' },
  'auth.change_group': { app: 'Accounts', label: 'Change groups and their permissions' },
  'auth.delete_group': { app: 'Accounts', label: 'Delete groups' },
  // Changing the SMTP server or the site URL is superuser-only: whoever controls them can
  // receive (or redirect) password reset links, including a superuser's.
  'auth.manage_email': { app: 'Accounts', label: 'View email settings and the email log, send test emails' },
} as const satisfies Record<string, { app: string; label: string }>;
export type Permission = keyof typeof PERMISSIONS;
export const PERMISSION_CODES = Object.keys(PERMISSIONS) as Permission[];

export function isPermission(p: unknown): p is Permission {
  return typeof p === 'string' && Object.prototype.hasOwnProperty.call(PERMISSIONS, p);
}

/** Does this user have the permission? Superusers have every permission. */
export function hasPerm(user: { isSuperuser: boolean; perms: readonly string[] } | null | undefined, perm: Permission): boolean {
  return !!user && (user.isSuperuser || user.perms.includes(perm));
}

/** Groups created by the first-time setup (the platform's three demo roles + account admins). */
export const DEFAULT_GROUPS: { name: string; description: string; perms: Permission[] }[] = [
  { name: 'Operator', description: 'Monitor the live fleet, handle alerts, run scenarios and faults, dispatch vehicles.', perms: ['alerts.ack', 'alerts.rules', 'faults', 'scenarios', 'dispatch'] },
  { name: 'Data Steward', description: 'Decide on quarantined records and import CSV data.', perms: ['quarantine.decide', 'csv.import', 'faults', 'scenarios'] },
  {
    name: 'ML Engineer / Safety Reviewer',
    description: 'Retrain, approve candidates as the named reviewer, deploy OTA, edit settings.',
    perms: ['alerts.ack', 'alerts.rules', 'csv.import', 'train', 'models.approve', 'deploy', 'settings.edit', 'bundle', 'faults', 'scenarios', 'dispatch'],
  },
  {
    name: 'Account Administrator',
    description: 'Manage users and groups, view the email log (cannot create superusers, change SMTP, or change accounts that have more permissions).',
    perms: ['auth.view_user', 'auth.add_user', 'auth.change_user', 'auth.delete_user', 'auth.view_group', 'auth.add_group', 'auth.change_group', 'auth.delete_group', 'auth.manage_email'],
  },
];

/** Optional demo accounts the first-time setup can create (one per demo role). */
export const DEMO_ACCOUNTS: { username: string; firstName: string; lastName: string; group: string }[] = [
  { username: 'operator', firstName: 'Olivia', lastName: 'Reyes', group: 'Operator' },
  { username: 'steward', firstName: 'Dana', lastName: 'Santos', group: 'Data Steward' },
  { username: 'reviewer', firstName: 'Sam', lastName: 'Cruz', group: 'ML Engineer / Safety Reviewer' },
];

/** Live event IDs look like V001-0000123 (vehicle + per-vehicle sequence). */
export function liveEventId(vehicleId: string, seq: number): string {
  return `${vehicleId}-${String(seq).padStart(7, '0')}`;
}
