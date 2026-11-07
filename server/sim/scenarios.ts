// Scripted encounters. The same catalogue is used for (1) live demo scenarios
// started from the dashboard and (2) the fixed held-out evaluation suite that
// every candidate model is tested on (seeds 900001+, ids "holdout:...").

import type { LightCondition, Weather } from '../../shared/constants';
import type { Zone } from '../../shared/town';

export interface ScenarioDef {
  id: string;
  label: string;
  description: string;
  zone: Zone;
  light?: LightCondition;
  weather?: Weather;
  encounter: string;
  distance?: number;
  roadworks?: boolean;
  critical: string;
}

export const SCENARIOS: ScenarioDef[] = [
  { id: 'child_behind_jeepney', label: 'Child runs out from behind a parked jeepney', description: 'School zone at night in the rain. A child hidden behind a parked jeepney runs into the road.', zone: 'school', light: 'night', weather: 'rain', encounter: 'child_behind_jeepney', distance: 60, critical: 'pedestrian_child' },
  { id: 'child_behind_car', label: 'Child runs out from between parked cars', description: 'Residential street, daytime. A child appears from behind a parked car.', zone: 'residential', light: 'day', weather: 'clear', encounter: 'child_behind_car', distance: 65, critical: 'pedestrian_child' },
  { id: 'dog_night_rain', label: 'Dog crosses at night in rain', description: 'A dog crosses the street at night in the rain: weak radar return, few LiDAR points, camera misses it.', zone: 'residential', light: 'night', weather: 'rain', encounter: 'dog', distance: 60, critical: 'dog' },
  { id: 'cat_darts', label: 'Cat darts across', description: 'A cat darts across the road: tiny object, very few LiDAR points.', zone: 'residential', light: 'day', weather: 'clear', encounter: 'cat', distance: 50, critical: 'cat' },
  { id: 'elderly_crossing', label: 'Elderly pedestrian crossing slowly', description: 'An elderly pedestrian crosses the market street slowly outside a crosswalk.', zone: 'market', light: 'day', weather: 'clear', encounter: 'elderly', distance: 60, critical: 'pedestrian_elderly' },
  { id: 'adult_jaywalk_glare', label: 'Adult jaywalks into sun glare', description: 'An adult jaywalks across the arterial road while the camera is blinded by glare.', zone: 'arterial', light: 'glare', weather: 'clear', encounter: 'jaywalk', distance: 70, critical: 'pedestrian_adult' },
  { id: 'debris_highway', label: 'Debris on the highway', description: 'Fallen debris in the lane on the highway section at 80 km/h.', zone: 'highway', light: 'day', weather: 'clear', encounter: 'debris', distance: 100, critical: 'debris' },
  { id: 'debris_highway_rain', label: 'Debris on the highway in rain', description: 'Debris on the highway in heavy rain (LiDAR attenuated, wet road).', zone: 'highway', light: 'day', weather: 'rain', encounter: 'debris', distance: 100, critical: 'debris' },
  { id: 'cones_after_map_update', label: 'Cones after a map update', description: 'Roadworks with cones and a barrier that appeared in the latest HD map update.', zone: 'residential', light: 'day', weather: 'clear', encounter: 'roadworks', roadworks: true, critical: 'cone' },
  { id: 'double_parked_jeepney', label: 'Double-parked jeepney (market)', description: 'A jeepney double-parks on the market street, blocking the lane.', zone: 'market', light: 'day', weather: 'clear', encounter: 'double_parked', distance: 55, critical: 'jeepney' },
  { id: 'cyclist_night', label: 'Cyclist ahead at night', description: 'A cyclist rides near the kerb at night on the arterial road.', zone: 'arterial', light: 'night', weather: 'clear', encounter: 'cyclist', distance: 70, critical: 'cyclist' },
  { id: 'pothole_rain', label: 'Pothole in the rain', description: 'A pothole in the lane, hard to see on a wet road.', zone: 'residential', light: 'day', weather: 'rain', encounter: 'pothole', distance: 60, critical: 'pothole' },
  { id: 'stray_dog_fog', label: 'Stray dog at night in fog', description: 'A stray dog roams onto the road at night in fog.', zone: 'residential', light: 'night', weather: 'fog', encounter: 'dog', distance: 55, critical: 'dog' },
];

export const HOLDOUT_SUITE_SEEDS = [900001, 900002];

export function scenarioById(id: string): ScenarioDef | undefined {
  return SCENARIOS.find((s) => s.id === id);
}
