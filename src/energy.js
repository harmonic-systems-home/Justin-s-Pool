// Pump electrical model + the two schedules we compare in the app.
//
// The IntelliFlo's draw follows the affinity ("cube") law: power ∝ RPM³.
// Anchored to the single measured point from the survey — 136 W at 1350 RPM —
// it reproduces the handoff's per-speed estimates within a few percent
// (3000 → ~1.49 kW, 3250 → ~1.9 kW, 3450 → ~2.27 kW), so one measurement is
// enough to cost every speed. Replace ANCHOR_* if a clamp meter says otherwise.

const ANCHOR_RPM = 1350;
const ANCHOR_W = 136;

export const wattsAtRpm = (rpm) => ANCHOR_W * (rpm / ANCHOR_RPM) ** 3;

// (Schedules now live in config.js as the single source of truth — the physics
// helpers below operate on whatever bands a caller passes in.)

// Watts at an RPM. A MEASURED point in pump.wattsByRpm wins (Commissioning test
// 3 — measured overrides estimate everywhere); otherwise the affinity law,
// anchored to the measured 1350-RPM point (or a config-supplied anchor).
export function wattsAt(rpm, pump) {
  const t = pump?.wattsByRpm;
  if (t && t[rpm] != null && t[rpm] !== "") return +t[rpm];
  const aR = pump?.anchorRpm ?? ANCHOR_RPM, aW = pump?.anchorWatts ?? ANCHOR_W;
  return aW * (rpm / aR) ** 3;
}

// kWh/day and flat-rate $/day for a single speed band, and the schedule total.
export const bandKWh = (b, pump) => (wattsAt(b.rpm, pump) / 1000) * b.hours;
export const bandCost = (b, rate, pump) => bandKWh(b, pump) * rate;

export const kWhPerDay = (schedule, pump) =>
  schedule.reduce((t, s) => t + bandKWh(s, pump), 0);

// Flow at an RPM. `flow` is either the pump config or a bare GPM-per-RPM number.
// With the pump config, MEASURED flow (pump.gphByRpm, from the pad flow meter's
// Records) wins: an exact speed uses its reading, a speed between two readings
// is interpolated, and one outside them scales ∝ RPM from the nearest reading.
// With no readings it falls back to flow ∝ RPM (pump.gpmPerRpm, default 0.02,
// back-solved from the handoff's ~62k gal/day; the meter showed that ~3× high).
function measuredGpm(rpm, gphByRpm) {
  const pts = Object.entries(gphByRpm || {})
    .map(([r, g]) => [+r, +g / 60]).filter(([r, g]) => r > 0 && g > 0).sort((a, b) => a[0] - b[0]);
  if (!pts.length) return null;
  const hit = pts.find(([r]) => r === rpm);
  if (hit) return hit[1];
  if (rpm < pts[0][0]) return pts[0][1] * rpm / pts[0][0];
  const last = pts[pts.length - 1];
  if (rpm > last[0]) return last[1] * rpm / last[0];
  const i = pts.findIndex(([r]) => r > rpm);
  const [r0, g0] = pts[i - 1], [r1, g1] = pts[i];
  return g0 + (g1 - g0) * (rpm - r0) / (r1 - r0);
}
export const flowIsMeasured = (pump) => measuredGpm(1, pump?.gphByRpm) != null;
export function gpmAtRpm(rpm, flow = 0.02) {
  if (typeof flow === "number") return rpm * flow;
  return measuredGpm(rpm, flow?.gphByRpm) ?? rpm * (flow?.gpmPerRpm ?? 0.02);
}

// Gallons moved per day by a schedule, and turnovers against a volume.
export const galPerDay = (schedule, flow = 0.02) =>
  schedule.reduce((t, s) => t + gpmAtRpm(s.rpm, flow) * 60 * s.hours, 0);
export const turnovers = (schedule, gal, flow = 0.02) =>
  gal > 0 ? galPerDay(schedule, flow) / gal : 0;
export const galPerKWh = (schedule, flow = 0.02) => {
  const k = kWhPerDay(schedule, typeof flow === "number" ? undefined : flow);
  return k > 0 ? galPerDay(schedule, flow) / k : 0;
};

// Flat blended $/kWh, editable in the UI. Back-solved from the handoff's own
// figures (~21 kWh/day ≈ $105/mo). The proposed profile is entirely off-peak, so
// its true rate is lower than this blend — a flat rate therefore UNDERstates the
// saving, which is the conservative direction to be wrong in.
export const DEFAULT_RATE = 0.163;

export const dollarsPerMonth = (schedule, rate) => kWhPerDay(schedule) * rate * 30;
