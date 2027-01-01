// Cloudflare Worker — data proxy for Justin's Pool.
//
// Holds the fine-grained GitHub PAT (Contents-only, PRIVATE data repo) as a
// secret so the public app never sees it. The app calls GET/PUT `/data`.
//
// THREE ROLES, scoped here at the Worker (branch on which passphrase authenticated):
//   FAMILY     (FAMILY_PASSPHRASE, or legacy POOL_PASSPHRASE) — full: writes the
//              whole document, reads sensitive fields.
//   CONTRACTOR (CONTRACTOR_PASSPHRASE) — writes ONLY the `visitLog` namespace
//              (read-modify-write, can't touch anything else) and reads PUBLIC
//              only: the sensitive `private` bucket is stripped from its reads,
//              so the pool guy can log work without ever seeing the fee.
//   PUBLIC     (no/invalid passphrase) — READ ONLY, and gets the same redacted
//              view as the contractor (the `private` bucket stripped). This is
//              what makes the page a public, config-free demo: any visitor GETs
//              the current data minus the two private fields. Writes are refused.
//
// FLOW METER (pool-flow ESPHome node at the pad, authed by X-Device-Key = DEVICE_KEY):
//   POST /flow         {gpm, quality, err, up, [rpm, w, perr, pclk], [st]} -> latest + rolling
//                      24 h history in KV. rpm/w/perr/pclk = the pump's own report
//                      (RPM, Watts, error, clock "HH:MM"), present when it answers.
//                      st = the last timed pump start {ago s, prime s, flow s, wmin,
//                      wmax, rpm}; kept once per start in state.starts (about a month).
//                      (FLOW binding, one key). Free-tier KV allows ~1000 writes/day
//                      per account and the node posts every 120 s (720/day), so a post
//                      is only saved when the flow moved >= SAVE_DELTA_GPM from the
//                      last saved point, the error code or signal state changed, the
//                      node rebooted, or HEARTBEAT_MS passed (pump off = a run of
//                      exact zeros). ~150-300 writes/day instead of ~800.
//   GET  /flow         public: { latest, history[] } for the site's live Flow card.
//                      Flow numbers aren't sensitive; nothing private is in KV.
//   GET  /flow/now     public: the latest saved point only, flat and small, for the
//                      indoor display when it can't hear the pad on the local
//                      Wi-Fi: { age s, gpm, q, err, rpm, w, pclk }. Points are saved
//                      on change or every HEARTBEAT_MS, so age runs up to ~6 min.
//   SCHEDULE CHECK (cron, every 15 min): reads schedules.active + the IntelliFlo
//                      clock offset from results.json and compares the last 15 min
//                      of flow with what the schedule says should be running —
//                      catches a pump clock reset by a power outage (runs at the
//                      wrong time: cost + noise) or a pump left stopped. Result is
//                      stored as `check` and returned by GET /flow. A pool-flow
//                      reboot (uptime went backwards) is recorded as `lastBoot`:
//                      the node shares the pad's power, so it marks outages.
//   FILTER TREND (same cron, once per local day): median flow per scheduled speed
//                      for the previous day, appended to KV `daily` (kept ~2 years).
//                      At a fixed RPM, flow falls as the cartridge loads, so the site
//                      plots each speed's daily median against the clean-filter
//                      baseline. Only points where the flow matched the scheduled
//                      speed count, so spa/waterfall sessions and anomalies drop out.
//   POST /flow/record  {rpm|null, setup, label, gpm, psi|null, quality, samples} -> read-modify-write
//                      results.json: append to flowRecords; a Normal-setup Record (or one with no
//                      setup, from older firmware) also sets pump.gphByRpm[rpm].
//                      psi = the filter gauge, read by eye and typed in at the pad.
//                      The node has already checked signal quality/errors.
//
// FIRMWARE: GET /fw/<DEVICE_KEY>/<pool-flow|pool-display>/{manifest.json,firmware.bin}
//                      serves the boards' self-update from KV (see firmware() below).
//
// Secrets: GH_TOKEN, FAMILY_PASSPHRASE (or POOL_PASSPHRASE), CONTRACTOR_PASSPHRASE, DEVICE_KEY
// Vars (wrangler.toml): OWNER, REPO, FILE_PATH, ALLOW_ORIGIN   Bindings: FLOW (KV)

const b64encode = (str) => btoa(unescape(encodeURIComponent(str)));
const b64decode = (b64) => decodeURIComponent(escape(atob(b64)));

// ALLOW_ORIGIN may be a comma-separated allow-list (e.g. the github.io Pages site
// AND a Cloudflare Pages URL). CORS can only echo ONE origin, so we match the
// request's Origin against the list and echo it back; Vary:Origin keeps caches
// honest. Falls back to the first listed origin (or * if unset).
function cors(env, request) {
  const list = (env.ALLOW_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request?.headers.get("Origin") || "";
  const allow = list.includes(origin) ? origin : (list[0] || "*");
  return {
    "Access-Control-Allow-Origin": allow,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Pool-Auth",
    "Access-Control-Max-Age": "86400",
  };
}
const json = (body, status, env, request) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(env, request) } });

const gh = (env, path, init = {}) =>
  fetch(`https://api.github.com/repos/${env.OWNER}/${env.REPO}/contents/${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "justins-pool-worker",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.headers || {}),
    },
  });

// Which role does this passphrase grant? null = unauthorized.
function roleFor(pass, env) {
  const family = env.FAMILY_PASSPHRASE || env.POOL_PASSPHRASE;
  if (family && pass === family) return "family";
  if (env.CONTRACTOR_PASSPHRASE && pass === env.CONTRACTOR_PASSPHRASE) return "contractor";
  return null;
}

// Contractors never receive the sensitive bucket (redaction by absence).
const publicView = (doc) => {
  if (doc && typeof doc === "object" && "private" in doc) {
    const { private: _omit, ...rest } = doc;
    return rest;
  }
  return doc;
};

async function readDoc(env, path) {
  const res = await gh(env, path);
  if (res.status === 404) return { doc: null, sha: null };
  if (!res.ok) throw new Error(`github ${res.status}`);
  const data = await res.json();
  return { doc: JSON.parse(b64decode(data.content)), sha: data.sha };
}

// ── flow meter ──────────────────────────────────────────────────────────────
const HISTORY_MS = 24 * 3600 * 1000;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const deviceOk = (request, env) => !!env.DEVICE_KEY && request.headers.get("X-Device-Key") === env.DEVICE_KEY;

const SAVE_DELTA_GPM = 0.5;          // steady flow wanders ±0.2
const HEARTBEAT_MS = 5.5 * 60 * 1000; // posts are 120 s apart with jitter: saves every 3rd (6 min)
const LOW_Q = 60;
const STARTS_KEPT = 60;              // pump starts (two a day) = about a month                    // signal quality below this = poor coupling

export function worthSaving(p, last) {
  if (!last) return true;
  if (p.ts - last.ts >= HEARTBEAT_MS) return true;
  if (Math.abs(p.gpm - last.gpm) >= SAVE_DELTA_GPM) return true;
  if ((p.err ?? 0) !== (last.err ?? 0)) return true;
  if ((p.rpm ?? null) !== (last.rpm ?? null) && Math.abs((p.rpm ?? 0) - (last.rpm ?? 0)) >= 20) return true;
  if ((p.perr ?? 0) !== (last.perr ?? 0)) return true;
  if ((p.q != null && p.q < LOW_Q) !== (last.q != null && last.q < LOW_Q)) return true;
  return false;
}

async function flowPost(request, env) {
  if (!deviceOk(request, env)) return json({ error: "unauthorized" }, 401, env, request);
  if (!env.FLOW) return json({ error: "FLOW KV binding missing" }, 500, env, request);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad body" }, 400, env, request); }
  const gpm = num(b.gpm);
  if (gpm == null) return json({ error: "gpm required" }, 400, env, request);
  const ts = Date.now();
  const point = { ts, gpm: Math.round(gpm * 10) / 10, q: num(b.quality), err: num(b.err) };
  // The pump's own report over RS-485 (pad board reads it on the shared bus), when answering.
  const rpm = num(b.rpm);
  if (rpm != null) {
    point.rpm = Math.round(rpm);
    if (num(b.w) != null) point.w = Math.round(num(b.w));
    if (num(b.perr) != null) point.perr = num(b.perr);
    if (typeof b.pclk === "string" && /^\d\d:\d\d$/.test(b.pclk)) point.pclk = b.pclk;
  }
  const up = num(b.up);
  const state = (await env.FLOW.get("state", "json")) || { history: [] };
  // Uptime went backwards (or first contact) → the node restarted: likely a pad
  // power outage, which also resets the pump clock. Record when it came back.
  let lastBoot = state.lastBoot || null;
  const prevUp = state.up;
  const booted = up != null && (prevUp == null || up < prevUp);
  if (booted) lastBoot = { ts: ts - up * 1000, detected: ts };
  // st = the pad's last timed pump start (sent for 30 min after it): priming
  // seconds, seconds to flow, Watts while priming, run RPM. Kept once per start,
  // matched by its start time, last STARTS_KEPT of them.
  let starts = state.starts || [];
  let newStart = false;
  const st = b.st && typeof b.st === "object" ? b.st : null;
  if (st && num(st.ago) != null && num(st.ago) >= 0) {
    const sts = Math.round(ts - num(st.ago) * 1000);
    if (!starts.some((s) => Math.abs(s.ts - sts) < 90 * 1000)) {
      const int = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
      starts = [...starts, { ts: sts, prime: int(st.prime), flow: int(st.flow), wmin: int(st.wmin), wmax: int(st.wmax), rpm: int(st.rpm) }].slice(-STARTS_KEPT);
      newStart = true;
    }
  }
  if (!booted && !newStart && !worthSaving(point, state.latest)) return json({ ok: true, saved: false }, 200, env, request);
  const history = (state.history || []).filter((p) => p.ts > ts - HISTORY_MS);
  history.push(point);
  await env.FLOW.put("state", JSON.stringify({ ...state, latest: point, history, up, lastBoot, starts }));
  return json({ ok: true, saved: true }, 200, env, request);
}

async function flowNow(request, env) {
  const state = env.FLOW ? await env.FLOW.get("state", "json") : null;
  const p = state?.latest;
  if (!p) return json({ age: null }, 200, env, request);
  const { ts, ...rest } = p;
  return json({ age: Math.max(0, Math.round((Date.now() - ts) / 1000)), ...rest }, 200, env, request);
}

async function flowGet(request, env) {
  if (!env.FLOW) return json({ latest: null, history: [], daily: [] }, 200, env, request);
  const [state, daily] = await Promise.all([env.FLOW.get("state", "json"), env.FLOW.get("daily", "json")]);
  return json({ ...(state || { latest: null, history: [] }), daily: daily || [] }, 200, env, request);
}

// ── schedule check ──
const TZ = "America/Los_Angeles";
const OFF_GPM = 5;          // below this = pump off
const EDGE_MIN = 10;        // ignore points this close to a band start/end (clock jitter, ramp)
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(":").map(Number); return h * 60 + m; };
function localMinutes(ts) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ts));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  return g("hour") * 60 + g("minute");
}
const inBand = (m, s, e) => (s <= e ? m >= s && m < e : m >= s || m < e);
const distToEdge = (m, s, e) => Math.min(...[s, e].map((x) => Math.min(Math.abs(m - x), 1440 - Math.abs(m - x))));

// What the schedule says at local minute m (real time): { rpm } or null (off), or "edge".
function expectedAt(m, bands, offsetMin) {
  for (const b of bands) {
    // offsetMin = clock − real, so a band fires at real = clock − offset.
    const s = (toMin(b.start) - offsetMin + 1440) % 1440, e = (toMin(b.end) - offsetMin + 1440) % 1440;
    if (distToEdge(m, s, e) < EDGE_MIN) return "edge";
    if (inBand(m, s, e)) return { rpm: b.rpm, label: b.label };
  }
  return null;
}

// Nearest measured speed for a flow, if the GPH table has ≥2 speeds; else null.
function nearestRpm(gpm, gphByRpm) {
  const pts = Object.entries(gphByRpm || {}).map(([r, gph]) => [Number(r), gph / 60]).filter(([, g]) => g > 0);
  if (pts.length < 2) return null;
  return pts.reduce((best, p) => (Math.abs(p[1] - gpm) < Math.abs(best[1] - gpm) ? p : best))[0];
}

export function evaluateSchedule(points, doc) {
  const bands = doc?.schedules?.active || [];
  const offsetMin = doc?.clocks?.intelliflo?.offsetMin || 0;
  const gphByRpm = doc?.pump?.gphByRpm || {};
  const issues = { offSchedule: 0, missing: 0, wrongSpeed: 0, checked: 0 };
  let example = null;
  for (const p of points) {
    const exp = expectedAt(localMinutes(p.ts), bands, offsetMin);
    if (exp === "edge") continue;
    issues.checked++;
    const running = p.gpm >= OFF_GPM;
    if (!exp && running) { issues.offSchedule++; example = example || { ts: p.ts, gpm: p.gpm, expected: "off" }; }
    else if (exp && !running) { issues.missing++; example = example || { ts: p.ts, gpm: p.gpm, expected: exp.rpm }; }
    else if (exp && running) {
      // Only judge speed when the scheduled speed has its own measured GPH;
      // otherwise the nearest measured speed is a guess (2600 read as 3030).
      const seen = gphByRpm[exp.rpm] ? nearestRpm(p.gpm, gphByRpm) : null;
      if (seen != null && seen !== exp.rpm) { issues.wrongSpeed++; example = example || { ts: p.ts, gpm: p.gpm, expected: exp.rpm, seen }; }
    }
  }
  // Two or more disagreeing points in the window = a real finding, not a blip.
  let status = "ok", msg = "flow matches the schedule";
  if (issues.checked === 0) { status = "unknown"; msg = "no readings to check (or only near schedule edges)"; }
  else if (issues.offSchedule >= 2) { status = "alert"; msg = "pump running outside its schedule — pump clock reset by an outage? (or a manual/heat run)"; }
  else if (issues.missing >= 2) { status = "alert"; msg = "pump NOT running during a scheduled run — stopped, or clock reset?"; }
  else if (issues.wrongSpeed >= 2) { status = "warn"; msg = "pump running at a different speed than scheduled"; }
  return { status, msg, ...issues, example };
}

const localDate = (ts) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(ts)); // YYYY-MM-DD
const median = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };

export function dailySummary(points, date, doc) {
  const bands = doc?.schedules?.active || [];
  const offsetMin = doc?.clocks?.intelliflo?.offsetMin || 0;
  const gphByRpm = doc?.pump?.gphByRpm || {};
  const buckets = {};
  for (const p of points) {
    if (localDate(p.ts) !== date || p.gpm < OFF_GPM) continue;
    const exp = expectedAt(localMinutes(p.ts), bands, offsetMin);
    if (!exp || exp === "edge") continue;
    const seen = gphByRpm[exp.rpm] ? nearestRpm(p.gpm, gphByRpm) : null; // unmeasured speed: can't judge
    if (seen != null && seen !== exp.rpm) continue; // wrong speed / valve session
    (buckets[exp.rpm] = buckets[exp.rpm] || []).push(p.gpm);
  }
  const byRpm = {};
  for (const [rpm, g] of Object.entries(buckets)) if (g.length >= 5) byRpm[rpm] = { gpm: Math.round(median(g) * 10) / 10, n: g.length };
  return { date, byRpm };
}

async function dailyRollup(env, state, now) {
  const today = localDate(now);
  if (state.dailyThrough === today) return state;
  const yesterday = localDate(now - 12 * 3600 * 1000 - (localMinutes(now) * 60 * 1000)); // a moment in yesterday
  const { doc } = await readDoc(env, env.FILE_PATH || "results.json");
  const summary = dailySummary(state.history || [], yesterday, doc);
  if (Object.keys(summary.byRpm).length) {
    const daily = ((await env.FLOW.get("daily", "json")) || []).filter((d) => d.date !== yesterday);
    daily.push(summary);
    await env.FLOW.put("daily", JSON.stringify(daily.slice(-730)));
  }
  return { ...state, dailyThrough: today };
}

async function scheduleCheck(env) {
  if (!env.FLOW) return;
  let state = (await env.FLOW.get("state", "json")) || {};
  const now = Date.now();
  const before = state.dailyThrough;
  state = await dailyRollup(env, state, now);
  const rolled = state.dailyThrough !== before;
  const recent = (state.history || []).filter((p) => p.ts > now - 16 * 60 * 1000);
  let check;
  if (!recent.length) {
    check = { status: "stale", msg: "no readings from the pad in 15 min — node offline or Wi-Fi down", checked: 0 };
  } else {
    const { doc } = await readDoc(env, env.FILE_PATH || "results.json");
    check = evaluateSchedule(recent, doc);
  }
  check.at = now;
  const prev = state.check || {};
  // Write only when the verdict changes (keeps KV writes inside the free tier);
  // `since` says how long the current verdict has held.
  if (prev.status === check.status && prev.msg === check.msg) {
    if (rolled) await env.FLOW.put("state", JSON.stringify(state));
    return;
  }
  check.since = now;
  await env.FLOW.put("state", JSON.stringify({ ...state, check }));
}

// ── firmware for the pad boards' self-update ──
// GET /fw/<DEVICE_KEY>/<device>/manifest.json and …/firmware.bin, from KV keys
// fw:<device>:manifest and fw:<device>:bin, which pool-pad-controller's
// tools/release.sh writes with wrangler. The key is in the path because ESPHome's
// update check can't send headers; the firmware holds the Wi-Fi password, so it
// is never served without it.
const FW_DEVICES = new Set(["pool-flow", "pool-display"]);
async function firmware(env, key, device, file) {
  if (!env.DEVICE_KEY || key !== env.DEVICE_KEY || !FW_DEVICES.has(device) || !env.FLOW) return new Response("not found", { status: 404 });
  if (file === "manifest.json") {
    const m = await env.FLOW.get(`fw:${device}:manifest`);
    return m ? new Response(m, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }) : new Response("no release", { status: 404 });
  }
  const bin = await env.FLOW.get(`fw:${device}:bin`, "arrayBuffer");
  return bin ? new Response(bin, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } }) : new Response("no release", { status: 404 });
}

// The reference valve setup (pad POOL, deck SPLIT). Records from older firmware carry no setup.
const isNormalSetup = (setup) => !setup || setup.startsWith("Normal");

async function flowRecord(request, env, path) {
  if (!deviceOk(request, env)) return json({ error: "unauthorized" }, 401, env, request);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad body" }, 400, env, request); }
  const gpm = num(b.gpm);
  if (gpm == null || gpm < 0) return json({ error: "gpm required" }, 400, env, request);
  const rpm = Number.isInteger(b.rpm) ? b.rpm : null;
  const now = new Date();
  const rec = {
    id: `flow-${now.getTime()}`,
    date: now.toISOString(),
    rpm,
    setup: String(b.setup || "").slice(0, 40),
    label: String(b.label || "").slice(0, 60),
    gpm: Math.round(gpm * 10) / 10,
    gph: Math.round(gpm * 60),
    psi: num(b.psi) != null && b.psi > 0 ? Math.round(b.psi * 10) / 10 : null,
    quality: num(b.quality),
    samples: num(b.samples),
    by: "pool-flow",
  };
  // Read-modify-write with one retry on a stale sha (an app save landed between).
  for (let attempt = 0; attempt < 2; attempt++) {
    const { doc, sha } = await readDoc(env, path);
    const d = doc || {};
    d.flowRecords = [...(d.flowRecords || []), rec];
    if (rpm != null && isNormalSetup(rec.setup)) {
      d.pump = d.pump || {};
      d.pump.gphByRpm = { ...(d.pump.gphByRpm || {}), [rpm]: rec.gph };
      d.pump.gphProv = { status: "measured", date: rec.date.slice(0, 10), note: "pad flow meter, 30 s average (pool-flow Record)" };
    }
    const what = (rpm != null ? `${rpm} RPM` : (rec.label || "valve test")) + (rec.setup ? `, ${rec.setup.split(":")[0]}` : "");
    const psiTxt = rec.psi != null ? `, ${rec.psi} psi` : "";
    const put = { message: `Flow record: ${what} → ${rec.gpm} GPM${psiTxt} (by pool-flow)`, content: b64encode(JSON.stringify(d, null, 2)) };
    if (sha) put.sha = sha;
    const res = await gh(env, path, { method: "PUT", body: JSON.stringify(put) });
    if (res.ok) return json({ ok: true, record: rec }, 200, env, request);
    if (res.status !== 409 && res.status !== 422) return json({ error: "github", status: res.status }, 502, env, request);
  }
  return json({ error: "conflict" }, 409, env, request);
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(scheduleCheck(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env, request) });
    const fw = url.pathname.match(/^\/fw\/([^/]+)\/([^/]+)\/(manifest\.json|firmware\.bin)$/);
    if (fw && request.method === "GET") return await firmware(env, fw[1], fw[2], fw[3]);
    if (url.pathname === "/flow" || url.pathname === "/flow/record" || url.pathname === "/flow/now") {
      try {
        if (url.pathname === "/flow" && request.method === "GET") return await flowGet(request, env);
        if (url.pathname === "/flow/now" && request.method === "GET") return await flowNow(request, env);
        if (url.pathname === "/flow" && request.method === "POST") return await flowPost(request, env);
        if (url.pathname === "/flow/record" && request.method === "POST") return await flowRecord(request, env, env.FILE_PATH || "results.json");
        return json({ error: "method" }, 405, env, request);
      } catch (e) {
        return json({ error: String(e.message || e) }, 502, env, request);
      }
    }
    if (url.pathname !== "/data") return json({ error: "not found" }, 404, env, request);

    const role = roleFor(request.headers.get("X-Pool-Auth") || "", env); // "family" | "contractor" | null

    const path = env.FILE_PATH || "results.json";

    try {
      if (request.method === "GET") {
        // Only FAMILY sees the private bucket. Contractor AND anonymous public get
        // the redacted view — so an unauthenticated visitor reads the current data
        // minus the sensitive fields.
        const { doc, sha } = await readDoc(env, path);
        const out = role === "family" ? doc : publicView(doc);
        return json({ json: out, sha, role: role || "public" }, 200, env, request);
      }

      if (request.method === "PUT") {
        if (!role) return json({ error: "unauthorized" }, 401, env, request); // writing still needs a password
        let body;
        try { body = await request.json(); } catch { return json({ error: "bad body" }, 400, env, request); }

        if (role === "contractor") {
          // Read-modify-write ONLY the visitLog namespace. Nothing the contractor
          // sends can alter (or reveal) any other field, including `private`.
          const { doc, sha } = await readDoc(env, path);
          const merged = { ...(doc || {}), visitLog: (body.json && body.json.visitLog) || (doc && doc.visitLog) || [] };
          const put = { message: `Update visit log (by ${body.by || "contractor"})`, content: b64encode(JSON.stringify(merged, null, 2)) };
          if (sha) put.sha = sha;
          const res = await gh(env, path, { method: "PUT", body: JSON.stringify(put) });
          if (res.status === 409 || res.status === 422) return json({ error: "conflict" }, 409, env, request);
          if (!res.ok) return json({ error: "github", status: res.status }, 502, env, request);
          return json({ sha: (await res.json()).content.sha, role }, 200, env, request);
        }

        // family: full write, sha-guarded (client resolves 409).
        const put = {
          message: `Update results${body.by ? ` (by ${body.by})` : ""}`,
          content: b64encode(JSON.stringify(body.json, null, 2)),
        };
        if (body.sha) put.sha = body.sha;
        const res = await gh(env, path, { method: "PUT", body: JSON.stringify(put) });
        if (res.status === 409 || res.status === 422) return json({ error: "conflict" }, 409, env, request);
        if (!res.ok) return json({ error: "github", status: res.status }, 502, env, request);
        return json({ sha: (await res.json()).content.sha, role }, 200, env, request);
      }
    } catch (e) {
      return json({ error: String(e.message || e) }, 502, env, request);
    }

    return json({ error: "method" }, 405, env, request);
  },
};
