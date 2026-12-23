import React, { useEffect, useState } from "react";
import { C, mono, cond, Card } from "./ui.jsx";
import { DEFAULT_WORKER_URL } from "./sync.js";

// Live readings from the pad flow meter (pool-flow ESPHome node → Worker /flow).
// Three jobs:
//   1. Live flow + last 24 h — is the pump running, and how hard.
//   2. Schedule check — the Worker compares recent flow with schedules.active, so
//      a pump clock reset by a power outage (runs at the wrong time: cost + noise)
//      or a stopped pump shows up here without anyone visiting the pad.
//   3. Filter trend — daily median flow at the turnover speed vs the clean-filter
//      baseline. Flow at a fixed RPM falls as the cartridge loads.
// Plus the flowRecords written by the node's Record button.

const CLEAN_AT = 0.85; // suggest cleaning when flow is below 85% of the clean baseline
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
            <span style={{ font: mono(11), color: latest.q != null && latest.q < 60 ? C.warn : C.faint }}>signal {latest.q ?? "—"}</span>
            {latest.err ? <span style={{ font: mono(11), color: C.warn }}>meter error 0x{latest.err.toString(16)}</span> : null}
            {stale && <span style={{ font: mono(11), color: C.warn }}>stale — pad node not reporting</span>}
          </div>
          <Spark points={data.history || []} />
          <div style={{ font: mono(10), color: C.faint }}>last 24 h</div>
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

      {records.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ font: mono(11.5), color: C.ink, fontWeight: 600 }}>Recorded measurements</div>
          <table style={{ borderCollapse: "collapse", width: "100%", font: mono(11), color: C.ink }}>
            <tbody>
              {records.map((r) => (
                <tr key={r.id} style={{ borderBottom: `1px solid ${C.pad}` }}>
                  <td style={{ padding: "3px 6px", color: C.faint }}>{fmtTime(Date.parse(r.date))}</td>
                  <td style={{ padding: "3px 6px" }}>{r.rpm ? `${r.rpm} RPM` : "—"}</td>
                  <td style={{ padding: "3px 6px", fontWeight: 600 }}>{r.gpm} GPM</td>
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
