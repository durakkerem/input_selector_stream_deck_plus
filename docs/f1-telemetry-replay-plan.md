# F1 Live Telemetry Replay Platform — Implementation Plan

A platform that ingests Formula 1 session data from the [OpenF1 API](https://openf1.org) and
replays it as if it were happening live: a synchronized timeline of car telemetry, positions,
timing, race control decisions, weather, and radio — scrubbable, pausable, and replayable at
any speed.

The plan is written from the perspective of an FIA race director: the replay must reconstruct
not just *where the cars were*, but the *operational state of the session* — track status,
flags, interventions, penalties, and procedures — at every instant. A replay that shows a car's
speed trace but doesn't know the track was under Virtual Safety Car at that moment is wrong in
the way that matters most.

> **Note on API facts:** endpoint names, fields, and sampling rates below reflect the OpenF1
> API as of early 2026. The network policy of the environment this plan was written in blocked
> live verification against `openf1.org` — re-confirm the details in §2 against the current
> docs before implementation, especially the real-time/paid-tier and MQTT beta specifics.

---

## 1. Product definition

### 1.1 What "live replay" means here

Three playback modes, all driven by the same engine:

1. **Historical replay** — pick any past session, play it back from any point at 0.25×–60×
   speed, with full scrubbing. This is the MVP and works entirely on OpenF1's free
   historical data.
2. **Time-shifted live** — during a live session, follow along with a configurable delay
   (e.g. 30 s behind real time), with the ability to rewind into the already-ingested buffer
   and jump back to the live edge. This requires OpenF1's real-time (paid) tier.
3. **Incident review** — jump to a race control event (e.g. "SC deployed, lap 31") and get a
   pre-buffered window around it with all cars' telemetry, the relevant marshal sector, and
   the timing context. This is the race-director use case distilled.

### 1.2 Who it's for

- Fans who want a richer second-screen / re-watch experience.
- Analysts/journalists reconstructing incidents and strategy calls.
- Sim racers and engineers studying real telemetry against track position.

### 1.3 Explicit non-goals (v1)

- No video. Telemetry, timing, and audio (team radio) only.
- No predictions/strategy simulation — replay of what happened, not modeling of what could.
- No official FOM live-timing feed integration; OpenF1 is the sole upstream.

---

## 2. The data source: OpenF1 API survey

OpenF1 exposes REST endpoints under `https://api.openf1.org/v1/`, all filterable by
`meeting_key` / `session_key` (and `session_key=latest` during live sessions). Historical data
is free; real-time access (data available with seconds of latency during a session) requires a
paid account/API key. An MQTT-based push feed exists in beta for real-time use.

| Endpoint | Contents | Cadence / notes |
|---|---|---|
| `meetings` | Race weekends (Grand Prix), circuit, country, dates | Static per weekend |
| `sessions` | Practice/Quali/Sprint/Race sessions, start/end times, `session_key` | Static per session |
| `drivers` | Driver number, name, team, team colour, headshot | Static per session |
| `car_data` | Speed, RPM, gear (`n_gear`), throttle, brake, DRS code | ~3.7 Hz per car |
| `location` | X/Y/Z track coordinates per car | ~3.7 Hz per car |
| `position` | Running classification position changes | Event-based |
| `laps` | Lap number, lap time, sector times (`duration_sector_1..3`), mini-sector segment values, speed-trap (`st_speed`, `i1_speed`, `i2_speed`), pit-out flag | Per lap completion |
| `intervals` | Gap to leader and interval to car ahead | ~every 4 s, **race sessions only** |
| `stints` | Tyre compound, tyre age at start, stint lap range | Per stint |
| `pit` | Pit lane entry, pit stop duration | Per stop |
| `race_control` | Flags, SC/VSC, investigations, penalties, track limits deletions, messages — with `category`, `flag`, `scope` (Track/Sector/Driver), `sector`, `driver_number`, `lap_number` | Event-based |
| `team_radio` | Audio clip URLs with driver and timestamp | Event-based |
| `weather` | Air/track temp, humidity, pressure, rainfall flag, wind speed/direction | ~1 per minute |
| `session_result` / `starting_grid` | Final classification, grid | Per session |
| `overtakes` | Overtake events (beta) | Event-based |

### 2.1 Data quirks the design must absorb (learned the hard way by everyone who uses this API)

- **Every record carries a `date` (UTC ISO timestamp).** This is the universal sync key —
  the whole platform is built around merging streams on it.
- **Sampling is ~3.7 Hz and timestamps across cars are not aligned.** Two cars' `location`
  samples are offset by arbitrary sub-second amounts. The replay engine must interpolate;
  it cannot zip streams index-by-index.
- **DRS is an encoded integer** in `car_data.drs` (e.g. 0/1 off, 8 eligible, 10/12/14 on).
  Needs a decode table; treat unknown codes as "off" and log them.
- **`race_control` messages are the official feed, but timestamps reflect when the message
  was published**, which can lag the physical event (a crash happens, the yellow appears
  seconds later). Fine for replay — that lag *is* the authentic race-director experience —
  but incident review should window generously around the message time.
- **Gaps in data exist**: red-flag stoppages produce telemetry silence; some cars drop out of
  feeds after retiring; occasional missing laps/sectors. The schema must allow nulls
  everywhere and the UI must render "no data" honestly rather than interpolating across a
  20-minute red flag.
- **Lap-time vs wall-clock reconciliation drifts.** Summing sector times will not exactly
  reproduce the `date_start` deltas. Wall-clock (`date`) is authoritative for replay
  position; lap/sector durations are display data.
- **Pagination/row limits**: large queries (e.g. full-race `car_data` for all 20 cars) must
  be chunked by driver and by time window; respect rate limits with backoff.
- **`session_key=latest` semantics** only make sense during live sessions; the ingester must
  resolve and pin a concrete `session_key` immediately.

---

## 3. Core concept: the Session Timeline

Everything reduces to one abstraction: a **session is an ordered, immutable log of timestamped
events**, and a replay is a **virtual clock walking that log**.

### 3.1 Virtual clock

```
wall_position(t_real) = T0_session + (t_real - t_play_start) * playback_rate + seek_offset
```

- The clock is the single source of truth for "now" in the replay. Every consumer (track map,
  timing tower, race control feed, telemetry traces) renders state *as of* the clock.
- Pause = rate 0. Scrub = atomic seek_offset change + state resynthesis (see §5.3).
- In time-shifted live mode the clock additionally clamps to `live_edge - min_delay`.

### 3.2 Two kinds of data, two treatments

1. **Sampled continuous signals** (`car_data`, `location`, `weather`): stored as time series,
   queried by range, interpolated client-side between samples. Linear interpolation for
   position/speed is acceptable at 3.7 Hz for visualization (cars move ~20 m between samples
   at racing speed — smooth on a track map, and we are not pretending to be a timing system).
2. **Discrete events** (`race_control`, `position`, `laps`, `pit`, `stints`, `team_radio`,
   `intervals`): stored as an event log. Crucially, many of these are **state-changing**:
   the current track status, a driver's current position, current tyre compound are all
   *folds over the event log up to the clock*. This makes the system event-sourced by nature.

### 3.3 Snapshots for seeking

Folding the entire event log on every scrub is too slow for a 2-hour race. The ingestion
pipeline materializes **state snapshots every N seconds (e.g. 10 s)** containing: full
classification, per-driver (lap, position, tyre, stint age, pit status, last/best lap,
gap/interval), track status, active flags per sector, weather. A seek = load nearest snapshot
≤ target, replay residual events to target. This is the same pattern as keyframes in video.

---

## 4. The race director's domain model

This is where the plan earns its premise. The replay must model session state the way race
control does, not the way a lap chart does.

### 4.1 Track status state machine

A single session-wide status, driven exclusively by `race_control` messages:

```
GREEN ──→ YELLOW (sector-scoped) ──→ GREEN
GREEN/YELLOW ──→ VSC_DEPLOYED ──→ VSC_ENDING ──→ GREEN
GREEN/YELLOW ──→ SC_DEPLOYED ──→ SC_IN_THIS_LAP ──→ GREEN
ANY ──→ RED_FLAG ──→ (suspension) ──→ resumption procedure (standing/rolling restart or SC) ──→ GREEN
```

Modeling rules a race director would insist on:

- **Yellow flags are sector-scoped, not global.** `race_control` carries `scope: Sector` and a
  `sector` number (the ~20 FIA marshal sectors, not the 3 timing sectors). The track map must
  paint *the affected marshal sector* yellow, and only that. Maintain a per-marshal-sector
  flag state, each independently cleared by its own CLEAR message. Marshal-sector boundary
  geometry per circuit is not in OpenF1 — derive approximate boundaries by clustering
  `location` data of cars at the moment of sector-scoped messages, or maintain a hand-curated
  geometry pack per circuit (v1: hand-curated for the calendar; it's ~24 circuits).
- **Double yellow vs single yellow** are distinct states (distinct driver obligations);
  parse them from the message text/flag field and render differently.
- **VSC and SC are different regimes** with different timing implications: under VSC the
  field's gaps are roughly frozen (everyone to a delta); under SC the field compresses behind
  the safety car and lapped cars may be waved by ("LAPPED CARS MAY NOW OVERTAKE" is a
  race_control message — surface it, it decides races). The replay should annotate the
  interval display accordingly: showing "+1.2s" gaps as meaningful during an SC train is a
  classic broadcast-graphics lie; tag them as "SC — field neutralized."
- **Red flag** suspends the virtual session: telemetry goes silent, but the *event* feed does
  not (race control publishes restart procedure, pit lane open/close, resumption time). The
  replay UI should offer "skip suspension" as a one-click jump to the resumption while still
  listing the messages published during it.
- **Track status must be derivable at any seek point** — it lives in the snapshots (§3.3).

### 4.2 Race control message taxonomy

`race_control` messages need classification into render lanes, because a director triages
them differently:

| Lane | Examples | Treatment |
|---|---|---|
| **Session state** | Green flag, red flag, SC/VSC deploy/end, chequered, session start/delay | Drive the state machine; banner-level UI |
| **Sector flags** | Yellow/double-yellow/clear per sector, blue flags | Track map overlay |
| **Sporting/penalty** | "CAR 1 — 5 SECOND TIME PENALTY — CAUSING A COLLISION", "TURN 4 INCIDENT INVOLVING CARS 16 AND 55 NOTED / UNDER INVESTIGATION", penalty served, black-and-white flag | Attach to the driver entity; feed the penalty ledger (§4.3) |
| **Track limits** | "CAR 81 — LAP 23 DELETED — TRACK LIMITS AT TURN 6" | Attach to driver *and* retroactively mark the lap in the lap store as deleted (the timing tower must un-count it) |
| **Procedural** | DRS enabled/disabled, pit entry/exit open/closed, drying line, risk of rain | Status chips |

Parsing is text-based and the FIA's phrasing is semi-stable; build a rule-based parser with an
explicit "unclassified" bucket shown raw rather than dropped. Keep the raw text always
available on click — paraphrasing official messages is how mistakes happen.

### 4.3 The penalty ledger and "director's classification"

The timing tower position from the `position` endpoint is *track position*. A race director
also tracks **effective classification**: track position adjusted for unserved time penalties
and pending investigations. v1 feature: per-driver badge showing accumulated unserved penalty
time (parsed from race_control), and a toggle "apply penalties" on the tower that re-sorts by
cumulative-time-plus-penalties using the `intervals` data. Mark it clearly as derived, not
official.

### 4.4 Pit lane as a first-class zone

- `pit` gives entry time and stop duration; combined with `location` you get pit-in/pit-out
  trajectories. Render cars in the pit lane distinctly (the track map must not show a car
  "parked on the racing line" when it's actually in a box).
- Track **pit lane open/closed** state from race_control (matters under red flag and before
  formation lap).
- Derive **pit windows / undercut context** for incident review: when reviewing an SC
  deployment, show who was within pit-delta of the pit entry at deployment time — the
  single most strategy-deciding fact of an SC.

### 4.5 Session-type awareness

The same engine, different rules per session type (from `sessions.session_type`):

- **Race / Sprint**: `intervals` available; lap 1 / formation lap handling (telemetry exists
  before the start signal — anchor "lap 0" correctly); chequered flag then in-laps.
- **Qualifying**: segmented (Q1/Q2/Q3) — segment boundaries come from race_control
  (green/chequered per segment); track evolution matters; the tower sorts by best lap, not
  track position; out/push/in-lap classification per car (derivable from lap times + pit
  events).
- **Practice**: like quali but single segment; long-run detection is a nice-to-have.

---

## 5. System architecture

```
                ┌──────────────────────────────────────────────┐
                │                  INGESTION                    │
  OpenF1 REST ─▶│  fetcher (per-endpoint, chunked, rate-aware) │
  OpenF1 MQTT ─▶│  live tailer (paid tier, beta)               │
                │        ↓ normalize / validate / decode        │
                │  canonical event & sample schema (UTC keyed) │
                └──────────────┬───────────────────────────────┘
                               ▼
                ┌──────────────────────────────────────────────┐
                │                  STORAGE                      │
                │  TimescaleDB (Postgres + hypertables):       │
                │   samples(car_data, location, weather)       │
                │   events(race_control, laps, pit, ...)       │
                │   snapshots (10 s keyframes, JSONB)          │
                │  Object store: team_radio audio cache,       │
                │   per-session packed replay bundles          │
                └──────────────┬───────────────────────────────┘
                               ▼
                ┌──────────────────────────────────────────────┐
                │               REPLAY ENGINE                   │
                │  virtual clock · snapshot+delta seek ·       │
                │  per-session in-memory ring buffer (live) ·  │
                │  frame composer (state-at-T + window of      │
                │  samples around T)                           │
                └──────────────┬───────────────────────────────┘
                               ▼ WebSocket (binary frames) + REST (seek/meta)
                ┌──────────────────────────────────────────────┐
                │                 FRONTEND                      │
                │  track map · timing tower · RC feed ·        │
                │  telemetry traces · radio player · scrubber  │
                └──────────────────────────────────────────────┘
```

### 5.1 Ingestion

- **Historical**: a per-session import job. Fetch static endpoints, then chunk `car_data` and
  `location` per driver per ~10-minute window. Idempotent upserts keyed on
  `(session_key, driver_number, date, kind)` so re-imports heal gaps. After import, run the
  **snapshot builder** and the **derivation pass** (§6), then pack a compressed replay bundle
  (columnar, delta-encoded timestamps) into object storage so replays don't hit the DB per
  viewer.
- **Live**: prefer MQTT push if the beta holds up; otherwise poll REST with per-endpoint
  cadences (car_data/location every ~2 s with `date>last_seen` filters, race_control/
  intervals every ~4 s, weather every 30 s). Backoff on 429s. Late/out-of-order data is
  normal — the store is insert-only by timestamp, and the live ring buffer tolerates
  inserts behind the head up to the configured minimum viewer delay (this is *why* the
  time-shift delay exists: it's the reordering window).
- **Validation gate**: schema checks, DRS decode, monotonicity warnings, and a per-session
  data-quality report (missing-lap count, telemetry gap map). The quality report is shown to
  users — a director never trusts an unqualified data source.

### 5.2 Storage choices

- **TimescaleDB** over a bespoke TSDB: relational queries (joins between laps, stints,
  race_control) matter as much as range scans, and one Postgres keeps ops simple. Compression
  on closed sessions. A full race weekend is roughly: 20 cars × 3.7 Hz × 2 h × 2 streams ≈
  1.1 M sample rows per race session — trivial for Timescale, but the packed bundle path
  keeps the hot path off the DB anyway.
- **Replay bundles**: per-session immutable artifacts (e.g. Arrow/Parquet or a custom packed
  format) served via CDN. Historical replay then scales like static file hosting.

### 5.3 Replay engine

- Server composes **frames**: at clock time T, send (a) any events in (T_prev, T], (b) a
  rolling window of upcoming samples (e.g. next 5 s) so the client interpolates locally and
  survives jitter. Frame cadence ~4 Hz matches source resolution.
- **Seek protocol**: client requests T_target → server returns nearest snapshot + residual
  events + sample window → client rebuilds UI state in one shot. Target: scrub-to-render
  under 300 ms for historical bundles.
- For historical mode, an alternative all-client architecture (browser downloads the bundle
  and runs the clock itself) is simpler and cheaper; keep the engine logic in a shared
  library (TypeScript) so the same code runs server-side for live mode and client-side for
  historical. **Recommendation: client-side engine for historical (MVP), server-side for
  live.**

### 5.4 Frontend

- **Track map**: SVG/WebGL track outline derived from `location` point clouds (drive a fast
  lap's points through a smoothing fit, per circuit, cached). Cars as team-coloured dots with
  driver tags, interpolated at 60 fps between samples. Overlays: marshal-sector flag paint,
  SC/VSC banner, pit lane zone, weather chip, DRS zones (curated geometry pack).
- **Timing tower**: position, driver, gap/interval (with SC-neutralized tagging per §4.1),
  last/best lap, sector mini-segments coloured (personal/session best — derivable from
  `laps` segment values), tyre compound + age, pit count, penalty badge (§4.3).
- **Race control feed**: the triaged lanes of §4.2, filterable, each message clickable →
  seeks the replay to its timestamp ("show me lap 31 SC deploy" in one click).
- **Telemetry pane**: per-selected-driver speed/throttle/brake/gear/RPM/DRS strip charts
  sliding with the clock; multi-driver overlay for comparisons.
- **Radio**: team_radio clips pinned on the scrubber timeline; auto-play toggle ("race
  engineer mode").
- **Scrubber**: the spine of the UI — lap ticks, flag-state colour bands (green/yellow/SC/
  VSC/red), pit stops and radio markers as glyphs. The scrubber *is* the race story at a
  glance.

---

## 6. Derived-data pass (computed once per session, post-ingest)

Things OpenF1 doesn't give directly but the product needs:

1. **Lap/clock anchoring**: map each (driver, lap_number) to wall-clock start/end; build the
   global "leader lap" timeline that the scrubber's lap ticks use.
2. **Gap history curves**: from `intervals` (race) or cumulative lap times (other sessions),
   a continuous gap-to-leader series per driver — powers a lap chart / gap graph view.
3. **Track geometry fit**: smoothed centerline + start/finish and timing-sector boundaries
   (locatable by where sector times tick over vs location), pit lane polygon, DRS zones.
4. **Marshal-sector calibration**: cluster sector-scoped flag messages against car locations
   to refine the curated marshal-sector boundaries (§4.1).
5. **Stint/strategy table**: stints × pit × laps joined into a per-driver strategy summary.
6. **Incident index**: every investigation/penalty/SC/VSC/red flag as a navigable chapter
   list with pre-computed review windows (±60 s, involved drivers pre-selected).

---

## 7. Edge cases — the race director's checklist

Test fixtures must include sessions exhibiting each of these; the platform isn't done until
all replay correctly:

- [ ] Red flag with long suspension and **restart procedure** (e.g. multiple standing
      restarts) — clock suspension UX, grid reformation, telemetry silence handling.
- [ ] **SC with lapped cars waved by** — message surfaced, field order changes explained.
- [ ] **VSC ending mid-lap** — gap semantics flip correctly.
- [ ] **Rain-affected session**: weather feed transitions, drying-line messages, mass pit
      stops in one lap (pit feed burst).
- [ ] **Race finished under SC** / shortened race (time-limit or red-flag final
      classification, countback) — final tower must match `session_result`, and if it
      doesn't, show `session_result` as authoritative with a discrepancy note.
- [ ] **Track-limits lap deletions in qualifying** — provisional pole changes retroactively;
      the tower at time T must show classification *as known at T* (deletions apply at
      message time, not lap time — this is exactly how it unfolds in race control).
- [ ] **Retirements/DNS/DSQ** — car drops from feeds; tower marks OUT, map removes the dot
      (or pins it at stoppage location if a local yellow references it).
- [ ] **Formation lap and aborted start** — extra formation lap message, race distance −1.
- [ ] **Penalty served in pit vs added post-race** — ledger transitions.
- [ ] **Data gaps** — a driver's telemetry dropping for 30 s must show as a gap, never as a
      teleporting or frozen-then-jumping dot.

Suggested golden sessions: a clean dry race, a multi-red-flag chaos race, a wet race, a
qualifying with deletions, and a sprint weekend.

---

## 8. Tech stack recommendation

| Layer | Choice | Why |
|---|---|---|
| Ingestion & API | TypeScript (Node) services | Shares the replay-engine library with the browser (§5.3); async-IO-bound workload |
| Storage | TimescaleDB + S3-compatible object store + CDN | §5.2 |
| Live transport | WebSocket, binary frames (CBOR or flat typed arrays) | 20 cars × 2 streams × 4 Hz is small but latency-sensitive |
| Frontend | React + WebGL canvas for map (e.g. PixiJS), uPlot for telemetry strips | Strip charts and the map are the only perf-critical surfaces |
| Engine library | Pure TypeScript, zero-dependency, fully unit-tested state machine | Runs in both browser and server; the track-status machine and snapshot fold logic live here |
| Infra | Single region; live sessions are 2 h bursts ~25 weekends/yr — schedule-aware autoscaling | Cost control |

---

## 9. Phased roadmap

**Phase 0 — Spike (1 week)**
Pull one historical race into local Timescale; validate quirks in §2.1 against reality;
fit one track geometry; render dots moving on a static map. Kills the riskiest unknowns
(timestamp alignment, location noise, race_control parseability).

**Phase 1 — Historical replay MVP (3–4 weeks)**
Import pipeline + bundles for all 2024–2026 sessions; client-side engine; track map +
timing tower + scrubber + race control feed with the §4.1 state machine; seek via snapshots.
Ship it: this is already a usable product on free data.

**Phase 2 — Race director layer (2–3 weeks)**
Message taxonomy lanes, marshal-sector flag painting, penalty ledger, incident index +
one-click incident review, session-type-specific tower logic (quali segments).

**Phase 3 — Telemetry & radio depth (2 weeks)**
Strip charts, multi-driver compare, team radio on the timeline, stint/strategy view,
gap graph.

**Phase 4 — Time-shifted live (3–4 weeks)**
OpenF1 paid tier + MQTT tailer, server-side engine with ring buffer, live-edge clamping,
reorder-window handling, ops runbook for race weekends (the ingester gets a dry-run every
FP1 before it's trusted on Sunday).

**Phase 5 — Polish & scale**
CDN bundle distribution, mobile layout, shareable deep links (`?t=<session>+01:23:45` —
every moment addressable), data-quality reports surfaced in UI.

---

## 10. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| OpenF1 ToS/licensing limits on rebroadcast-like products | High | Review terms before Phase 4; the product reframes *data display*, not FOM content, but get clarity in writing for the paid tier |
| Real-time tier latency/reliability during chaotic sessions (exactly when load spikes) | High | Time-shift delay doubles as a resilience buffer; degrade to "delayed" banner rather than dropping frames |
| race_control text format drift breaks the parser | Medium | Unclassified bucket renders raw; parser is data-driven rules + fixture tests per season |
| Marshal-sector geometry inaccuracy | Medium | Calibration loop (§6.4); render sector paint with soft edges, never claim metre precision |
| API rate limits on bulk backfill | Low | Chunked, resumable, cached imports; bundles mean each session is fetched once ever |

---

## 11. Definition of done (v1 / end of Phase 2)

Pick the most chaotic recent race. A user can: load it, press play, watch the field form up
and start; see the exact marshal sector go double-yellow when an incident occurs; watch the
SC board come out and the gaps neutralize with correct labeling; click the "investigation"
message and jump to the incident with both cars selected; scrub to the restart in under
300 ms; and at the chequered flag see a tower that matches the official `session_result` —
penalties applied, deleted laps excluded. If any of those is wrong, race control would have
noticed, and so will we.
