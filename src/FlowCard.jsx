import React, { useEffect, useState } from "react";
import { C, mono, cond, Card } from "./ui.jsx";
import { DEFAULT_WORKER_URL } from "./sync.js";
import { poolGal } from "./config.js";
import { SWEEP } from "./sweep.js";

// Live readings from the pad flow meter (pool-flow ESPHome node → Worker /flow).
// Three jobs:
//   1. Live flow + last 24 h — is the pump running, and how hard.
//   2. Schedule check — the Worker compares recent flow with schedules.active, so
//      a pump clock reset by a power outage (runs at the wrong time: cost + noise)
//      or a stopped pump shows up here without anyone visiting the pad.
//   3. Filter trend — daily median flow at the turnover speed vs the clean-filter
//      baseline. Flow at a fixed RPM falls as the cartridge loads.
// Plus the flowRecords written by the node's Record button.

const CLEAN_AT = 0.85;
const PRIME_SLOW_S = 40; // priming longer than this is flagged (sealed lid: ~25 s) // suggest cleaning when flow is below 85% of the clean baseline
const ago = (ts) => {
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const fmtTime = (ts) => new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Spark({ points, height = 56, zoom = false }) {
  if (!points.length) return null;
  const w = 600, xs = points.map((p) => p.ts), ys = points.map((p) => p.gpm);
  const x0 = Math.min(...xs), x1 = Math.max(...xs) || x0 + 1;
  // zoom: fit the y range to the data (trend lines); else 0-based (live flow).
  const y0 = zoom ? Math.min(...ys) * 0.95 : 0, y1 = zoom ? Math.max(...ys) * 1.02 : Math.max(10, ...ys) * 1.1;
  const y = (g) => height - ((g - y0) / (y1 - y0 || 1)) * height;
  const d = points.map((p, i) => `${i ? "L" : "M"}${(((p.ts - x0) / (x1 - x0 || 1)) * w).toFixed(1)},${y(p.gpm).toFixed(1)}`).join("");
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" style={{ width: "100%", height, display: "block" }}>
      <path d={d} fill="none" stroke={C.flow} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// Last 24 h of flow against the schedule. Shaded bands = when the pump's
// schedule should be running (pump clock corrected by clocks.intelliflo.offsetMin),
// dashed line in each band = the flow expected at that speed (from gphByRpm).
// Outside the bands the pump should be off. Gaps > 10 min = node offline.
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(":").map(Number); return h * 60 + m; };
const hourLabel = (d) => { const h = d.getHours(); return h === 0 ? "12a" : h === 12 ? "12p" : h < 12 ? `${h}a` : `${h - 12}p`; };

function scheduleBands(bands, offsetMin, t0, t1) {
  const out = [];
  const mid = new Date(t0); mid.setHours(0, 0, 0, 0);
  for (let day = -1; day <= 1; day++) {
    const base = new Date(mid); base.setDate(base.getDate() + day);
    for (const b of bands) {
      const s = toMin(b.start) - offsetMin, e = toMin(b.end) - offsetMin;
      const dur = ((e - s) % 1440 + 1440) % 1440;
      const start = base.getTime() + s * 60000, end = start + dur * 60000;
      if (end > t0 && start < t1) out.push({ ...b, from: Math.max(start, t0), to: Math.min(end, t1) });
    }
  }
  return out;
}

// Pump Watts (the pump's own report, when the pad is reading it) share the chart
// on a right-hand axis. Its scale is chosen so the GPM gridlines land on round
// Watts too, so the two axes need no extra lines.
const W_COLOR = C.stall;
const niceStep = (v) => [25, 50, 100, 200, 250, 500, 1000].find((s) => s >= v) || Math.ceil(v / 1000) * 1000;

function DayChart({ points, bands, offsetMin, gphByRpm }) {
  const W = 420, H = 170, L = 24, T = 16, B = 18;
  const t1 = Date.now(), t0 = t1 - 24 * 3600 * 1000;
  const pts = points.filter((p) => p.ts >= t0);
  const expected = (rpm) => (gphByRpm?.[rpm] ? gphByRpm[rpm] / 60 : null);
  const yMax = Math.max(20, ...pts.map((p) => p.gpm), ...bands.map((b) => expected(b.rpm) || 0)) * 1.1;
  const wPts = pts.filter((p) => p.w != null);
  const hasW = wPts.length > 0;
  const R = hasW ? 30 : 6;
  const x = (ts) => L + ((ts - t0) / (t1 - t0)) * (W - L - R);
  const y = (g) => T + (1 - g / yMax) * (H - T - B);
  let d = "";
  pts.forEach((p, i) => { d += `${i && p.ts - pts[i - 1].ts < 10 * 60000 ? "L" : "M"}${x(p.ts).toFixed(1)},${y(p.gpm).toFixed(1)}`; });
  const sb = scheduleBands(bands, offsetMin, t0, t1);
  const ticks = [];
  const first = new Date(t0); first.setMinutes(0, 0, 0); first.setHours(first.getHours() + 1);
  for (let t = first.getTime(); t < t1; t += 3600000) if (new Date(t).getHours() % 3 === 0) ticks.push(t);
  const step = yMax > 50 ? 20 : 10;
  const yTicks = []; for (let g = 0; g < yMax; g += step) yTicks.push(g);
  // Watts per GPM gridline, so the highest reading fits under the top of the chart.
  const wStep = hasW ? niceStep((Math.max(...wPts.map((p) => p.w)) * 1.05) / (yMax / step)) : 0;
  const yw = (w) => y((w / wStep) * step);
  let dw = "";
  wPts.forEach((p, i) => { dw += `${i && p.ts - wPts[i - 1].ts < 10 * 60000 ? "L" : "M"}${x(p.ts).toFixed(1)},${yw(p.w).toFixed(1)}`; });
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxWidth: 640, height: "auto", display: "block", marginTop: 6 }} role="img" aria-label="Flow over the last 24 hours with the pump schedule">
      {sb.map((b, i) => (
        <g key={i}>
          <rect x={x(b.from)} y={T} width={x(b.to) - x(b.from)} height={H - T - B} fill={C.flow} opacity="0.09" />
          {expected(b.rpm) != null && <line x1={x(b.from)} x2={x(b.to)} y1={y(expected(b.rpm))} y2={y(expected(b.rpm))} stroke={C.ink} strokeDasharray="4 3" strokeWidth="1" opacity="0.5" />}
          {x(b.to) - x(b.from) > 70 && <text x={x(b.from) + 3} y={T - 4} style={{ font: mono(9.5) }} fill={C.faint}>{b.label} {b.rpm}</text>}
        </g>
      ))}
      {yTicks.map((g) => (
        <g key={g}>
          <line x1={L} x2={W - R} y1={y(g)} y2={y(g)} stroke={C.pipe} strokeWidth="0.6" />
          <text x={L - 4} y={y(g) + 3} textAnchor="end" style={{ font: mono(9.5) }} fill={C.faint}>{g}</text>
          {hasW && <text x={W - R + 4} y={y(g) + 3} textAnchor="start" style={{ font: mono(9.5) }} fill={W_COLOR}>{(g / step) * wStep}</text>}
        </g>
      ))}
      {ticks.map((t) => (
        <g key={t}>
          <line x1={x(t)} x2={x(t)} y1={T} y2={H - B} stroke={C.pipe} strokeWidth="0.6" />
          {x(t) < W - R - 26 && <text x={x(t)} y={H - 5} textAnchor="middle" style={{ font: mono(9.5) }} fill={C.faint}>{hourLabel(new Date(t))}</text>}
        </g>
      ))}
      {hasW && <path d={dw} fill="none" stroke={W_COLOR} strokeWidth="1.3" strokeLinejoin="round" opacity="0.85" />}
      <path d={d} fill="none" stroke={C.flow} strokeWidth="2.2" strokeLinejoin="round" />
      {hasW && <text x={W - R + 4} y={T - 4} textAnchor="start" style={{ font: mono(9.5) }} fill={W_COLOR}>W</text>}
      <text x={W - R} y={H - 5} textAnchor="end" style={{ font: mono(9.5) }} fill={C.faint}>now</text>
    </svg>
  );
}

// GPM and Watts against RPM from the 12-29 speed sweep, same axes style as the
// day chart (GPM left, Watts right on matching gridlines). Rings = the pump right
// now, so a restriction shows as the ring sitting below the sweep line.
function SweepChart({ now }) {
  const W = 300, H = 170, L = 24, R = 32, T = 16, B = 18;
  const pts = SWEEP.points, rMin = 0, rMax = 3500;
  const yMax = 60, step = 10, wStep = niceStep((Math.max(...pts.map((p) => p.w)) * 1.05) / (yMax / step));
  const x = (r) => L + ((r - rMin) / (rMax - rMin)) * (W - L - R);
  const y = (g) => T + (1 - g / yMax) * (H - T - B);
  const yw = (w) => y((w / wStep) * step);
  const line = (f) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.rpm).toFixed(1)},${f(p).toFixed(1)}`).join("");
  const yTicks = []; for (let g = 0; g < yMax; g += step) yTicks.push(g);
  const live = now && now.rpm > 0;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block", marginTop: 6 }} role="img" aria-label="Flow and power against pump speed, from the 12-29 sweep">
      <text x={L} y={T - 4} style={{ font: mono(9.5) }} fill={C.faint}>Speed sweep 12-29</text>
      {yTicks.map((g) => (
        <g key={g}>
          <line x1={L} x2={W - R} y1={y(g)} y2={y(g)} stroke={C.pipe} strokeWidth="0.6" />
          <text x={L - 4} y={y(g) + 3} textAnchor="end" style={{ font: mono(9.5) }} fill={C.faint}>{g}</text>
          <text x={W - R + 4} y={y(g) + 3} textAnchor="start" style={{ font: mono(9.5) }} fill={W_COLOR}>{(g / step) * wStep}</text>
        </g>
      ))}
      {[1000, 2000, 3000].map((r) => (
        <g key={r}>
          <line x1={x(r)} x2={x(r)} y1={T} y2={H - B} stroke={C.pipe} strokeWidth="0.6" />
          <text x={x(r)} y={H - 5} textAnchor="middle" style={{ font: mono(9.5) }} fill={C.faint}>{r}</text>
        </g>
      ))}
      <text x={W - R} y={H - 5} textAnchor="end" style={{ font: mono(9.5) }} fill={C.faint}>RPM</text>
      <text x={W - R + 4} y={T - 4} textAnchor="start" style={{ font: mono(9.5) }} fill={W_COLOR}>W</text>
      <path d={line((p) => yw(p.w))} fill="none" stroke={W_COLOR} strokeWidth="1.3" opacity="0.85" />
      <path d={line((p) => y(p.gpm))} fill="none" stroke={C.flow} strokeWidth="2.2" strokeLinejoin="round" />
      {pts.map((p) => <circle key={p.rpm} cx={x(p.rpm)} cy={y(p.gpm)} r="1.8" fill={C.flow} />)}
      {live && <circle cx={x(now.rpm)} cy={y(now.gpm)} r="4.5" fill="none" stroke={C.flow} strokeWidth="1.6" />}
      {live && now.w != null && <circle cx={x(now.rpm)} cy={yw(now.w)} r="4.5" fill="none" stroke={W_COLOR} strokeWidth="1.6" />}
      {live && <text x={x(now.rpm) + 7} y={y(now.gpm) + 12} textAnchor="start" style={{ font: mono(9.5) }} fill={C.ink}>now</text>}
    </svg>
  );
}

// Gallons pumped in the last 24 h from the flow history. The Worker saves a point
// only when flow changes (or every ~6 min), so each reading holds until the next;
// a gap over 10 min (node offline) counts no more than 10 min. null when the
// history covers under 20 h, e.g. right after a Worker reset.
function gallons24h(points) {
  const t1 = Date.now(), t0 = t1 - 24 * 3600 * 1000;
  const pts = points.filter((p) => p.ts >= t0);
  if (!pts.length || t1 - pts[0].ts < 20 * 3600 * 1000) return null;
  let gal = 0;
  pts.forEach((p, i) => {
    const next = i + 1 < pts.length ? pts[i + 1].ts : t1;
    gal += p.gpm * Math.min(next - p.ts, 10 * 60000) / 60000;
  });
  return gal;
}

// Clean-filter baseline: median of the first 3 daily readings on/after the last
// cleaning date; with no date recorded, the best day in the series.
function filterTrend(daily, rpm, cleanedOn) {
  const series = daily.map((d) => ({ date: d.date, gpm: d.byRpm?.[rpm]?.gpm })).filter((d) => d.gpm != null);
  if (!series.length) return null;
  const after = cleanedOn ? series.filter((d) => d.date >= cleanedOn) : series;
  const pool = cleanedOn && after.length ? after.slice(0, 3) : series;
  const sorted = pool.map((d) => d.gpm).sort((a, b) => a - b);
  const baseline = cleanedOn && after.length ? sorted[Math.floor(sorted.length / 2)] : sorted[sorted.length - 1];
  const latest = series[series.length - 1];
  return { series, baseline, latest, pct: latest.gpm / baseline };
}

export default function FlowCard({ config, workerUrl = DEFAULT_WORKER_URL }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`${workerUrl.replace(/\/+$/, "")}/flow`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => { if (alive) { setData(d); setErr(""); } })
        .catch((e) => alive && setErr(String(e.message || e)));
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
  }, [workerUrl]);

  const records = (config.flowRecords || []).slice(-8).reverse();
  const latest = data?.latest;
  const stale = latest && Date.now() - latest.ts > 10 * 60 * 1000;
  const check = data?.check;
  const turnoverRpm = Math.max(0, ...(config.schedules?.active || []).map((b) => b.rpm || 0)) || 2600;
  const trend = filterTrend(data?.daily || [], turnoverRpm, config.maintenance?.filterLastCleaned);
  // Latest gauge reading typed in with a Record at the 3030 reference condition,
  // against the clean baseline on Maintenance (clean at +8–10 psi).
  const psiRec = [...(config.flowRecords || [])].reverse().find((r) => r.psi != null && r.rpm === 3030 && (!r.setup || r.setup.startsWith("Normal")));
  const cleanPsi = parseFloat(config.maintenance?.filterCleanPSI);
  const gal24 = gallons24h(data?.history || []);
  const vol = poolGal(config);
  const turns = gal24 != null && vol > 0 ? gal24 / vol : null;
  const checkColor = { ok: C.ok, warn: C.stall, alert: C.warn, stale: C.faint, unknown: C.faint }[check?.status] || C.faint;

  return (
    <Card title="Pad flow meter — live" right={<span style={{ font: mono(10), color: C.faint }}>{latest ? `updated ${ago(latest.ts)}` : err ? "offline" : "loading…"}</span>}>
      {!latest ? (
        <div style={{ font: mono(11.5), color: C.faint }}>
          {err ? `No live data (${err}).` : "Waiting for the pad node."} Readings arrive every 2 minutes once pool-flow is online.
        </div>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "baseline", gap: 14, flexWrap: "wrap" }}>
            <span style={{ font: cond(44), color: stale ? C.faint : latest.gpm < 5 ? C.faint : C.flow }}>{latest.gpm.toFixed(0)}</span>
            <span style={{ font: mono(12), color: C.faint }}>GPM{latest.gpm < 5 ? " (pump off)" : ` · ${Math.round(latest.gpm * 60)} gph`}</span>
            {latest.rpm > 0 && (
              <span style={{ font: mono(12), color: C.ink }}>
                {latest.rpm} RPM{latest.w != null && <> · <b style={{ color: W_COLOR }}>{latest.w} W</b></>}
              </span>
            )}
            {turns != null && (
              <span style={{ font: mono(12), color: C.ink }} title={`${Math.round(gal24).toLocaleString()} gal pumped in the last 24 h ÷ ${vol.toLocaleString()} gal pool (estimated volume)`}>
                {turns.toFixed(1)} turnovers/day
              </span>
            )}
            <span style={{ font: mono(11), color: latest.q != null && latest.q < 60 ? C.warn : C.faint }}>signal {latest.q ?? "—"}</span>
            {latest.err ? <span style={{ font: mono(11), color: C.warn }}>meter error 0x{latest.err.toString(16)}</span> : null}
            {stale && <span style={{ font: mono(11), color: C.warn }}>stale — pad node not reporting</span>}
          </div>
          <div style={{ display: "flex", gap: 18, flexWrap: "wrap", alignItems: "flex-start" }}>
            <div style={{ flex: "1.4 1 420px", maxWidth: 640 }}>
              <DayChart points={data.history || []} bands={config.schedules?.active || []}
                offsetMin={config.clocks?.intelliflo?.offsetMin || 0} gphByRpm={config.pump?.gphByRpm} />
            </div>
            <div style={{ flex: "1 1 300px", maxWidth: 457 }}>
              <SweepChart now={stale ? null : latest} />
            </div>
          </div>
          <div style={{ font: mono(10), color: C.faint, lineHeight: 1.5 }}>
            Last 24 h: <span style={{ color: C.flow }}>GPM</span> (left){(data.history || []).some((p) => p.w != null) && <>, <span style={{ color: W_COLOR }}>pump Watts</span> (right, the pump's own reading)</>}. Shaded = scheduled run (dashed = expected flow at that speed); unshaded = pump should be off. Flow in the wrong place = pump clock off.
            {" "}Right: flow and power at each speed in the 12-29 sweep (normal valves); rings = right now. A ring below the line = less flow or power than the sweep at that speed.
          </div>
        </>
      )}

      {check && (
        <div style={{ marginTop: 10, padding: "8px 10px", borderLeft: `3px solid ${checkColor}`, background: C.pad, font: mono(11.5), color: C.ink, lineHeight: 1.5 }}>
          <b style={{ color: checkColor }}>Schedule check: {check.status.toUpperCase()}</b> — {check.msg}
          {check.since ? <span style={{ color: C.faint }}> (since {fmtTime(check.since)})</span> : null}
          {check.example && check.status !== "ok" ? (
            <div style={{ color: C.faint }}>e.g. {fmtTime(check.example.ts)}: {check.example.gpm} GPM, schedule expected {check.example.expected === "off" ? "off" : `${check.example.expected} RPM`}</div>
          ) : null}
        </div>
      )}
      {data?.lastBoot && (
        <div style={{ font: mono(10.5), color: C.faint, marginTop: 6 }}>
          Pad node last restarted {fmtTime(data.lastBoot.ts)} — if that was a power outage, the pump clock may have reset (the schedule check above will show it).
        </div>
      )}

      <div style={{ marginTop: 12, font: mono(11.5), color: C.ink, lineHeight: 1.5 }}>
        <b>Filter trend</b> <span style={{ color: C.faint }}>(daily median flow at {turnoverRpm} RPM)</span>
        {!trend ? (
          <div style={{ color: C.faint }}>Builds up after the first full day of readings. Record the cleaning date on Maintenance so the baseline resets.</div>
        ) : (
          <div>
            Now <b>{trend.latest.gpm} GPM</b> vs clean baseline {trend.baseline} GPM ={" "}
            <b style={{ color: trend.pct < CLEAN_AT ? C.warn : C.ok }}>{Math.round(trend.pct * 100)}%</b>
            {trend.pct < CLEAN_AT ? " — time to clean the cartridge." : " — filter OK."}
            <span style={{ color: C.faint }}> Clean at ≤{Math.round(CLEAN_AT * 100)}%. If flow is still low right after a cleaning, the cartridge is due for replacement.</span>
            <Spark points={trend.series.map((d) => ({ ts: Date.parse(d.date), gpm: d.gpm }))} height={40} zoom />
          </div>
        )}
      </div>

      {psiRec && (
        <div style={{ marginTop: 6, font: mono(11.5), color: C.ink, lineHeight: 1.5 }}>
          Filter gauge: <b>{psiRec.psi} psi</b> @ 3030 on {fmtTime(Date.parse(psiRec.date))}
          {Number.isFinite(cleanPsi) ? (
            <> — clean baseline {cleanPsi} psi, <b style={{ color: psiRec.psi - cleanPsi >= 8 ? C.warn : C.ok }}>+{(psiRec.psi - cleanPsi).toFixed(1)}</b>
              {psiRec.psi - cleanPsi >= 8 ? " — time to clean." : " (clean at +8–10)."}</>
          ) : <span style={{ color: C.faint }}> — enter the clean-baseline PSI on Maintenance to compare.</span>}
        </div>
      )}

      {data?.starts?.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ font: mono(11.5), color: C.ink, fontWeight: 600 }}>Pump starts <span style={{ color: C.faint, fontWeight: 500 }}>— priming at 3450 RPM until the pump senses water. About 25 s when the lid is sealed (12-29); longer, or creeping up day to day, = air getting in on the suction side.</span></div>
          <table style={{ borderCollapse: "collapse", width: "100%", font: mono(11), color: C.ink }}>
            <tbody>
              {[...data.starts].reverse().slice(0, 10).map((s) => (
                <tr key={s.ts} style={{ borderBottom: `1px solid ${C.pad}` }}>
                  <td style={{ padding: "3px 6px", color: C.faint }}>{fmtTime(s.ts)}</td>
                  <td style={{ padding: "3px 6px" }}>{s.rpm ? `${s.rpm} RPM run` : ""}</td>
                  <td style={{ padding: "3px 6px", fontWeight: 600, color: s.prime > PRIME_SLOW_S ? C.warn : C.ink }}>
                    {s.prime > 0 ? `primed ${s.prime} s` : s.prime < 0 ? "ran at 3450 (no prime)" : "no prime"}
                  </td>
                  <td style={{ padding: "3px 6px" }}>{s.flow >= 0 ? `flow after ${s.flow} s` : "no flow seen"}</td>
                  <td style={{ padding: "3px 6px", color: C.faint }}>{s.prime > 0 && s.wmax ? `${s.wmin}–${s.wmax} W priming` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {records.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ font: mono(11.5), color: C.ink, fontWeight: 600 }}>Recorded measurements</div>
          <table style={{ borderCollapse: "collapse", width: "100%", font: mono(11), color: C.ink }}>
            <tbody>
              {records.map((r) => (
                <tr key={r.id} style={{ borderBottom: `1px solid ${C.pad}` }}>
                  <td style={{ padding: "3px 6px", color: C.faint }}>{fmtTime(Date.parse(r.date))}</td>
                  <td style={{ padding: "3px 6px" }}>{r.rpm ? `${r.rpm} RPM` : "—"}</td>
                  <td style={{ padding: "3px 6px" }}>{r.setup ? r.setup.split(":")[0] : ""}</td>
                  <td style={{ padding: "3px 6px", fontWeight: 600 }}>{r.gpm} GPM</td>
                  <td style={{ padding: "3px 6px" }}>{r.psi != null ? `${r.psi} psi` : ""}</td>
                  <td style={{ padding: "3px 6px", color: C.faint }}>{r.label}</td>
                  <td style={{ padding: "3px 6px", color: C.faint }}>q{r.quality}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
