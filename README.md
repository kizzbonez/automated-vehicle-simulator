# AV Fleet Data & AI Monitoring Platform

**Group C: Autonomous Vehicle - AI System Design course project**

> **Educational simulation for an AI system design course. Not a real autonomous driving system.**

A full-stack teaching platform that shows, live, how data flows from vehicle sensors through validation to an AI model and a safety decision; how data-quality problems are detected and handled; how driving logs are used to retrain the model (on its own, with safeguards); and how approved model and HD-map updates reach the fleet over the air.

Five simulated vehicles (V001-V005) drive through a procedural 3D town anchored in five Metro Manila districts, with jeepneys, tricycles, motorcycles, buses, cyclists, adults, children, elderly pedestrians, dogs, cats, cones, potholes, debris and roadworks, in day/night, rain, fog and glare.

---

## 1. Quick start

**Requirements:** Node.js 20 or newer (tested with Node 24), npm. A modern browser with WebGL for the 3D views. Internet access in the browser for the OpenStreetMap tiles.

```bash
npm install
npm run dev
```

Open **http://localhost:5173** (the API runs on port 3001; Vite proxies `/api` and `/ws`).

On the very first start the server:

1. creates the SQLite database in `data/av_platform.sqlite`,
2. imports `seed/grp.c_autonomous_vehicle.csv` through the data-quality gate and builds the profile report,
3. trains model **v1** with TensorFlow.js (clean CSV rows + simulator data driven by the rule-based expert driver),
4. starts streaming the live fleet,
5. prints a **first-time setup code** in the terminal, because no account exists yet. The browser shows the *First-time setup* page: enter the code, create the administrator (a superuser), optionally set the site URL and SMTP, and create the default groups and demo accounts. See [section 2](#2-accounts-groups-and-sign-in).

This takes about 5 seconds. Later starts reuse the database: data, models, the registry, accounts and deployments survive restarts.

Optional: copy `.env.example` to `.env` to set SMTP (for password reset and invite emails), the site URL used in email links, session lengths and the lockout policy. Everything works without it; emails are then printed in the server terminal.

| Command | What it does |
|---|---|
| `npm run dev` | Server (tsx watch, port 3001) + Vite dev server (port 5173) via `concurrently` |
| `npm run build` | Builds the dashboard into `dist/client` |
| `npm start` | Production mode: one server on **http://localhost:3000** serving API, WebSocket and dashboard |
| `npm run typecheck` | TypeScript check of server, shared and client code |
| `npm run reset-data` | Deletes `data/` (fresh first start next time) |
| `npm run createsuperuser` | Create a superuser in the terminal (instead of the setup page, or as a recovery) |
| `npm run changepassword -- <username>` | Set a user's password in the terminal (signs them out everywhere) |
| `npm run manage -- unlock <username>` | Clear a lockout after too many wrong passwords |

### Docker

```bash
docker compose up --build
```

Open **http://localhost:3000**. The SQLite database lives in the named volume `av-data`, so it survives container restarts. The first-time setup code is in `docker compose logs av-platform` (or set your own with `SETUP_CODE` in `.env`; Compose passes `.env` to the container). Terminal commands run inside the container, e.g. `docker compose exec av-platform npm run createsuperuser`.

### Optional: faster training

The server uses the native TensorFlow backend (`@tensorflow/tfjs-node`) when it is installed, otherwise the pure-JavaScript CPU backend (used by default; the network is small so training still takes only a few seconds):

```bash
npm install @tensorflow/tfjs-node   # optional; needs a prebuilt binary for your Node version
```

---

## 2. Accounts, groups and sign-in

Accounts work like Django's auth system: **users**, **groups** and **permissions**. A user gets the permissions of their groups plus any given to them directly; a **superuser** has every permission. Any active account can view the dashboards; permissions decide who may *change* things. Actions a user may not perform are disabled in the UI **and** refused by the API (HTTP 403). Every action is written to the **audit log** under the signed-in account.

**First-time setup.** While no account exists, the dashboard shows a setup wizard instead of the sign-in page. It asks for the one-time code that the server prints in its terminal (`FIRST-TIME SETUP ... setup code: ABCD-EFGH`; a new code at every start, or your own with `SETUP_CODE`), so nobody else on the network can claim the admin account first. Steps: code → administrator (superuser) → site URL and SMTP (with a test email; optional) → default groups and optional demo accounts → finish (you are signed in). In a terminal, `npm run createsuperuser` does the same.

**Default groups** (created by the setup):

| Group | Permissions |
|---|---|
| **Operator** | acknowledge / resolve alerts, edit alert rules, faults, scenarios, dispatch vehicles |
| **Data Steward** | decide on quarantined records, import CSV, faults, scenarios |
| **ML Engineer / Safety Reviewer** | alerts, CSV import, train, approve models (named reviewer), deploy OTA and roll back, settings, bundles, faults, scenarios, dispatch |
| **Account Administrator** | view / add / change / delete users and groups, view the email settings and log (cannot create or change superusers, change SMTP or the site URL, or change the password / email of accounts that have more permissions) |

**Demo accounts** (optional in the setup, one shared password you choose): `operator` (Olivia Reyes, Operator), `steward` (Dana Santos, Data Steward), `reviewer` (Sam Cruz, ML Engineer / Safety Reviewer).

**Signing in:** username or email + password. *Keep me signed in* keeps the session after the browser closes (default 30 days without activity; otherwise 12 hours, and only in that window, so two windows can use different accounts). After 5 wrong passwords in a row the account is locked for 15 minutes (a password reset, an admin or `npm run manage -- unlock` unlocks it). Unknown usernames get exactly the same answers, so the sign-in page does not reveal who has an account. Each device / IP may also make at most 20 failed sign-ins per 10 minutes (successful ones do not count; in `npm run dev` the Vite proxy passes each classmate's own address). An open dashboard keeps its session alive; a session that expires or is ended anywhere (also from the terminal) disconnects within a minute. All these times and limits are defaults you can change in `.env`.

**Passwords** are stored as salted scrypt hashes. Rules (checked live in the form and again on the server): at least 8 characters, not only numbers, not a common password, not similar to the username, name or email.

**Forgot password:** *Sign in → Forgot password?* sends a single-use link (valid 2 hours) to the account's email. The answer is the same whether or not the address has an account. Using the link sets the new password, unlocks the account, signs out every device and sends a "your password was changed" notice.

**Accounts → Users** (permission *View users*): search and filter; add a user and **send an invite** (the user chooses a password from a 7-day link) or set a password; change details, active / superuser status, groups and direct permissions; email a reset link; set a password; unlock; sign the user out everywhere; remove the password; delete. **Accounts → Groups**: name, description, permissions, members. **Accounts → Email (SMTP)**: site URL for links, SMTP server (or read-only when set in `.env`), connection check, test email and the email log. Only **superusers** can change the SMTP server or the site URL, because whoever controls them can receive or redirect password reset links; changing the server also drops the saved SMTP password.

**Safety rules for admins who are not superusers:**
* They can only give permissions they have themselves (directly, through a group, or by adding members to a group).
* They cannot create or change superusers.
* They cannot change the **password or email** of a user who has permissions they lack (that would let them sign in as that user); they can still email that user a reset link to the user's own address.
* Their own password and email change only on *My account*, which asks for the current password; they cannot disable, delete or un-superuser their own account.
* The last active superuser cannot be removed.
* Approving a model (*Safety Reviewer*) starts the OTA rollout only if the reviewer also has the *Deploy* permission.

**My account** (user menu, top right): change name and email (the email needs the current password, and the old address gets a notice), change the password (other devices are signed out; wrong current passwords are throttled), see where you are signed in and sign out other devices, and see your groups and permissions. When an admin changes your groups, the dashboard picks up the new permissions immediately; when your account is disabled or your sessions are ended, the dashboard and its live connection sign out.

**Email (SMTP):** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` and `APP_URL` in `.env` (see `.env.example`; Gmail needs an App Password), or enter them on the setup page / *Accounts → Email*. Without SMTP every email (with its link) is printed in the server terminal.

---

## 3. Architecture

### Data-dependency diagram as implemented

```mermaid
flowchart LR
  subgraph SRC[Data sources]
    CAM[Camera] ; LID[LiDAR] ; RAD[Radar] ; GPS[GPS] ; MAP[HD map]
    CSV[(CSV import)]
  end
  SRC --> VAL[Validation, time sync & fusion<br/>7-dimension quality gate]
  VAL -->|pass / corrected| FEAT[Perception features<br/>19-feature vector]
  VAL -->|quarantine / investigate / reject| Q[(Quarantine queue<br/>Data Steward)]
  FEAT --> AI[AI model - Path A<br/>TF.js MLP: proceed / slow / brake + confidence]
  AI --> SD{Safety decision<br/>Safe to proceed?}
  RAD & LID --> PB[Independent Safety Monitor - Path B<br/>TTC from raw radar/LiDAR]
  PB -->|TTC < 2.0 s: brake| CTRL
  SD -->|PROCEED / DEGRADED / EMERGENCY| CTRL[Vehicle control]
  CTRL --> LOG[Event log & monitoring<br/>SQLite + WebSocket dashboard]
  LOG --> DL[(Driving logs - training only<br/>clean frames + auto-labelled hard cases)]
  DL --> RT[Retraining<br/>manual or self-training loop]
  RT --> EG{Evaluation gate<br/>fixed held-out set + scenario suite}
  EG -->|PASS| SH[Shadow mode -> simulation canary]
  EG -->|FAIL| REJ[Rejected]
  SH --> REG[(Model registry<br/>SHA-256, lineage)]
  REG -->|named Safety Reviewer approves| OTA[OTA deployment<br/>signed, staged 20% -> 60% -> 100%]
  CLOUD[Cloud update service<br/>map updates, traffic/weather] --> OTA
  OTA -->|verify signature + hash + version| SRC
```

### Software components

```
browser (React + Vite + TypeScript + Tailwind)            server (Node.js + Express + ws)
 ├─ Fleet Overview (Leaflet map, KPIs, live feed)          ├─ sim/fleet.ts       10 Hz loop for 5 vehicles, 1-5 events/s each
 ├─ Vehicle Detail (charts, pipeline, 3D, TF.js output)    ├─ sim/world.ts       procedural town, actors, sensors, occlusion
 ├─ Data Quality (gate monitor, quarantine, CSV report)    ├─ sim/agent.ts       driving stack: gate -> AI -> Path B -> decision -> control
 ├─ Model Performance & Drift                              ├─ quality/gate.ts    7-dimension quality gate (CSV + live)
 ├─ Alerts & Incidents                                     ├─ ai/model.ts        TensorFlow.js training
 ├─ Self-Training Loop (+ RL curve)                        ├─ ai/evaluate.ts     held-out test set, scenario suite, promotion gate
 ├─ Retraining                                             ├─ ai/selftrain.ts    autonomous loop: triggers, shadow, canary, approval
 ├─ Evaluation & Registry                                  ├─ ai/rl.ts           optional Q-learning with curriculum
 ├─ OTA Deployments                                        ├─ ota/deploy.ts      signed packages, staged rollout, rollback
 ├─ Scenarios & 3D World (react-three-fiber)               ├─ ota/cloud.ts       map updates, traffic & weather messages
 ├─ Fault Injection                                        ├─ alerts.ts metrics.ts audit.ts auth.ts registry.ts
 └─ Settings, Audit Log                                    └─ db.ts              SQLite (better-sqlite3)
               ▲   REST /api/*  +  WebSocket /ws   ▲
shared/  town.ts (same procedural town on both sides) · features.ts (feature vector + MLP forward) · constants.ts · types.ts · settings.ts
```

### How each feature maps to the data-dependency diagram

| Diagram box | Where it lives | What you see in the dashboard |
|---|---|---|
| **Data sources** | `server/sim/world.ts` (`sense()`), `server/sim/agent.ts` | Sensor-health panel; pipeline stage 1; CSV import |
| **Validation, time sync & fusion** | `server/quality/gate.ts`, frame check in `agent.ts`, latency / clock-skew rules | Data Quality page; pipeline stage 2 turns red on any failure |
| **Perception features** | `shared/features.ts`, `makeFeatureInput()` in `agent.ts` | Vehicle Detail → "Show the 19 input features" |
| **AI model (perception & planning)** | `server/ai/model.ts` (training), `shared/features.ts` (`mlpForward`) | Model output re-computed in the browser with TF.js; confidence charts |
| **Safety decision (Safe to proceed?)** | decision rule in `agent.ts` | Decision badges everywhere; decision mix chart |
| **Independent Safety Monitor (Path B)** | Path B block in `agent.ts` | Red "Path B" banner, red ray in 3D, Path B counters & alerts |
| **Vehicle control** | IDM car-following, minimal-risk speed, emergency braking, bypass in `agent.ts` / `world.ts` | Speed chart; pipeline stage 6 |
| **Event log & monitoring** | `quality/store.ts`, `metrics.ts`, `alerts.ts`, WebSocket hub | Live feed, KPIs, alerts, audit log |
| **Driving logs (training only)** | `ai/collector.ts` → `driving_logs` table | Retraining → datasets; hard cases by type/class |
| **Retraining** | `ai/trainer.ts` | Live loss/accuracy charts |
| **Evaluation gate** | `ai/evaluate.ts` | PASS/FAIL table with reasons |
| **Model registry** | `registry.ts` → `models` table | Registry table with SHA-256, status, approver, lineage |
| **OTA deployment** | `ota/deploy.ts`, `ota/crypto.ts`, `ota/cloud.ts` | Staged rollout with per-vehicle verify/install, rollback |

---

## 4. Data quality gate

The same gate runs on **every** record (CSV and live). Every failure records a **dimension, rule, reason and action**. A record gets **exactly one action**: the most severe of its failures (`correct` < `investigate` < `quarantine` < `reject`). Only `pass` and `corrected` records can reach the model or the training data; quarantined and rejected records never do.

| Dimension | Rule | Action |
|---|---|---|
| Completeness | blank required field | quarantine |
| Validity | latitude outside -90..90, longitude outside -180..180, speed outside 0-200 km/h, radar distance < 0 | reject |
| Validity | inside the valid range but outside the Metro Manila operating area (14.3-14.9, 120.8-121.3) | quarantine |
| Validity | `event_time` not `YYYY-MM-DD HH:MM:SS`; `brake_event` not 0/1 | quarantine |
| Consistency | `lane_detection` not Left/Center/Right ("centre" → "Center" is auto-corrected) | correct / investigate |
| Consistency | `camera_status` not OK/Degraded (e.g. "Working") | investigate (flag for review) |
| Consistency | `object_class`, `lidar_status`, `weather`, `light_condition` not in the allowed lists | investigate |
| Uniqueness | duplicate `event_id` (first copy kept) | reject |
| Uniqueness | gap in the ID sequence (CSV: AV0072; live: per-vehicle sequence) | investigate |
| Integrity | `vehicle_id` not in the fleet registry (e.g. V999) | investigate |
| Timeliness | sensor latency above budget (100 ms), clock skew between sensors above 50 ms, event time > 2.5 s off | quarantine |
| Accuracy | radar < 10 m at > 60 km/h with no brake ("possible near miss or wrong label") | investigate (human review) |

**On first import of the attached CSV** the report finds all 18 planted issues, and nothing else: blank longitude (AV0063), blank radar distance (AV0095), latitude 98.5 (AV0003), speed -20 (AV0009), speed 280 (AV0084), radar -4 (AV0016), timestamp "yesterday afternoon" (AV0030), duplicate AV0071 and missing AV0072, "centre" (AV0023), "Working" (AV0046), brake_event 3 (AV0054), vehicle V999 (AV0037), and the five close-object/no-brake rows (AV0004, AV0005, AV0069, AV0078, AV0092). Result: **84 of 100 rows are clean** (83 pass + 1 corrected). The report can be downloaded as **PDF or CSV**.

The **quarantine queue** lets a Data Steward *Approve correction* (the gate re-runs on the corrected record and must pass), *Reject* or *Mark investigated*; the reviewer name and time are stored.

---

## 5. AI model and safety decision

**The AI drives the car.** Every model version (`v1`, `v2`, ...) is one package that is trained, evaluated, approved and deployed together. It holds two neural networks:

| Part | Inputs (sensors only) | Outputs |
|---|---|---|
| **Perception network** (19 → 32 → 16 → 3) | speed, radar distance, TTC, lane, camera / LiDAR status, GPS drift, latency, and the evidence for the nearest object (camera confidence, LiDAR points, radar strength, track persistence, size, night, visibility, occluder, zone) | proceed / slow / brake + confidence - *is there a hazard?* |
| **AI driver network** (157 → 128 → 96 → 9 heads) | the perception network's output; raw camera evidence for **traffic lights** (lamp brightness, countdown digits), **speed-limit signs** (evidence per value) and **lane lines** (offset, heading, confidence); the route line ahead (lane camera, or the HD map inside junctions); forward radar to the car ahead; the **360° roof LiDAR** (free distance and closing speed in 12 sectors); the 6 nearest tracked road users (position, velocity, type); parking context (target bay, gear, ultrasonic sensors) | **steering angle**, **accelerator / brake**, **gear** (D / R / P), **lane decision** (keep / left / right, incl. passing an obstacle), its **own trajectory** for the next 1-3 s, the **predicted trajectories** of the tracked road users, and what it detected: **traffic-light state**, **speed-limit sign**, **position in the lane** |

* **Code assist driving (Settings → Driving, on by default).** The rule-based driver (the same *driving instructor* that labels the training data) steers and works the pedals of the live fleet on the road and in the lots: lanes, traffic lights, following distance, turns, parking. The AI perception network still decides proceed / slow / brake for hazards, and Path B still overrides. The cockpit shows *Code assist driving*. With the *AI model OFF* fault the car keeps driving slowly on code and only Path B sees hazards. Training runs and the evaluation gate always test the AI driver network, whatever this setting is.
* **One network drives and parks (code assist off).** On the road and inside the parking lots the same AI driver network commands the actuators. Nothing else steers or accelerates a fleet car.
* **AI OFF = no driver (code assist off).** With the *AI model OFF* fault the car brakes to a standstill (P) and cannot drive or park until the AI is back.
* **The AI reads the road itself.** Traffic-light states, speed limits and the lane position are *not* given to it: it gets noisy camera evidence (worse with distance, fog, rain, glare, night, a dirty lens; signs can be misread, e.g. 30 ↔ 80) and has to interpret it. It remembers the last sign it read (the HD map is the fallback). Its detections are shown live in the 3D view.
* **Learning to drive (imitation + DAgger):** a rule-based *driving instructor* knows the true state of the simulation and says what a careful driver would do (pure-pursuit steering on the lane, IDM car following, stopping for red lights and hazards, lane changes, passing obstacles, a reversing manoeuvre for parking). With code assist off it **only produces labels** and never touches the actuators of a fleet car; with code assist on it drives the live fleet (training still tests the AI driver). Round 0: the instructor drives (with small random perturbations, so the data also shows how to recover) and the network learns to copy it. DAgger rounds: the network drives itself and the instructor labels the situations it actually gets into; the data is aggregated and the network retrained. Trajectory labels come from what really happened 1-3 s later. The base network is trained offline by `npm run train-driver` (writes `seed/ai-driver.json`, loaded on start).
* **Continuous learning:** every training run (manual, or by the self-training loop) also fine-tunes the AI driver on the fleet's logged frames (instructor labels for the states the live AI visited), fresh simulator practice with the new perception network, and instructor demonstrations (so nothing is forgotten). *Practise parking* on the Parking page runs a training run focused on parking.
* **No leakage:** confirmed outcomes (brake events, collisions, the true object class, the true light state) are used only as labels and for evaluation, never as live inputs.
* **Model v1** is trained on start-up from the clean CSV rows, synthetic frames and simulator driving by the expert driver (mostly daytime traffic and adults, few children/pets/night/occlusions, like an early real dataset), so its perception starts weaker on children, pets, night and occlusions.
* **Safe to proceed?** (shown on every frame) `PROCEED` if sensor health is OK **and** confidence ≥ 0.70 **and** collision risk is low (TTC ≥ 4 s); otherwise `DEGRADED` (minimal-risk speed, alert operator); imminent risk (AI brake or Path B) → `EMERGENCY`. The instructor's labels follow the same rule, so the AI driver learns minimal-risk driving under sensor faults.
* **Automatic horn:** the AI sounds the horn when it slows or brakes for a person or animal the camera recognises (5-30 m ahead, car moving), or for a vehicle cutting in; Path B sounds it with an emergency brake. At most once per object and every 4 s; road users react.
* **Path B (Independent Safety Monitor):** computes time-to-collision from **raw radar/LiDAR returns** (class-agnostic, confirmed over two frames) and brakes if TTC < 2.0 s, for **any obstacle class**, without waiting for the AI. It can only brake - it never steers or accelerates. Inside parking lots the **ultrasonic safety stop** plays the same role (< 0.2 m, or the next 0.4 s of motion would touch something).

### Parking (part of the same model)

* Cars drive (shortest route) to one of the two town lots (*Mall parking*, *Public parking*), slow down and wait for a gap at the entrance, then the AI driver enters along the aisle, reverses into a free bay (gear R, reverse lights), selects **P**, waits, drives out, waits for a gap and rejoins traffic.
* **Planned path, AI execution:** like an automatic parking system, a parking planner draws the manoeuvre (drive past the bay, stop, reverse in) as a path with forward / reverse segments - the parking equivalent of the route line on the road. The AI driver follows it: it gets the path preview, the direction of the current segment, the distance to the next stop point and its heading error as inputs, and commands steering, gear and pedals itself. The instructor that labels the training data simply follows the same path, so it can say what to do from any position (which DAgger needs). *Park now* on Vehicle Detail / the Parking page, or automatic parking breaks (configurable).
* The **Parking page** shows the production model's held-out parking tests (fixed seeds 990001+: parked, collisions, time), a 3D replay (the AI driver vs the instructor in the same lot), how parking improved over the base-training rounds and over model versions, and the live fleet.
* The evaluation gate runs the parking tests for every candidate; a model that parks worse (or touches a parked car more often) than production is rejected.

---

## 6. Simulation and 3D world

* **Procedural town** (`shared/town.ts`, same seed on server and browser): 5 × 4 grid, multi-lane arterials with traffic lights and crosswalks, a residential grid with parked cars, a **school zone** (20 km/h), a **market street** (stalls, double parking), an elevated **highway section** (80 km/h), parking areas, roadworks.
* **Road users:** cars, jeepneys (which stop suddenly for passengers), tricycles, motorcycles, buses, cyclists; adults (crosswalks or jaywalking), children (smaller, faster, unpredictable, run out from between parked cars), elderly (slow crossing); dogs (erratic, may stop in the road), cats (dart across), strays at night; cones, barriers, potholes, debris, parked cars sticking into the lane, double-parked vehicles.
* **Sensor realism:** LiDAR points ∝ object area / distance² (a cat returns a handful of points), radar strength ∝ radar cross-section (weak for animals and debris), camera detection falls off with distance and drops at night, in rain/fog and glare; **occlusion is ray-cast** - a child behind a parked jeepney is invisible to every sensor until it steps out. Rain/fog add spurious "clutter" returns.
* **Obstacles stay where they are:** a double-parked jeepney or a stopped car eventually drives away on its own (you see it leave); cones, barriers, debris and potholes never disappear - the AI driver has to pass them (change lanes, or use the oncoming lane when it is clear, starting while still rolling). If it is still stuck after 25 s, **remote assistance** (a human operator, like a robotaxi fleet-response centre) marks a passing lane; the AI still does all the steering and pedals.
* **Avoidable by construction:** people and animals only step into the car's path when an emergency stop is still physically possible (the margin shrinks with the difficulty slider), so a collision always means a safety failure. A collision is counted only if the object was in the AV's path for at least 0.5 s; cut-ins with less time are logged separately as other-party contacts.
* **Steering physics:** the AV is a kinematic bicycle (wheelbase 2.7 m, steering-rate limit); its motion comes only from the steering angle and acceleration the AI commands - through junction curves, lane changes and around obstacles. Wheels on the kerb are a *lane departure* (counted, the safety operator puts the car back). Other traffic follows curved paths through junctions and signals before turns.
* **Traffic signals and signs:** standard 3-lamp signal heads (red / amber / green with visors and backplates) on the corner poles facing each approach, with a **countdown display**; **pedestrian signals** (red standing man / green walking man) at the crosswalks; **speed-limit signs** at the start of every street (SCHOOL plate in the school zone). Their values follow the physical world (an OTA map update can change a limit before the car's map knows).
* **AI overlay in 3D:** the AI's planned path (cyan, 1/2/3 s markers), the predicted paths of tracked people, animals, two-wheelers and cars (dashed, coloured by type), and the 360° LiDAR ring (12 sectors, green / amber / red by free distance). Toggle them in the top-right corner. The info box shows what the AI detected (light, sign, lane offset, lane decision).
* **Cockpit view** (under the 3D view on *Vehicle Detail* and *Scenarios & 3D World*): steering wheel (the AI's steering command), speedometer with the speed limit the AI believes in, accelerator and brake pedals, gear selector, turn indicators, the automatic horn (optional sound) and who is in control this frame - AI driver, minimal-risk mode, AI emergency brake, **Path B override**, safety operator, or AI OFF (no driver).
* **Scenario generator:** 13 scripted encounters (e.g. "child runs out from behind a parked jeepney at night in rain", "dog crosses at night in rain", "debris on highway", "cones after a map update"), random encounters, a difficulty slider and a fixed random seed for repeatable runs. Seeds 900000-999999 are reserved for the held-out test suite.

---

## 7. Self-training loop (continuous learning with safeguards)

```
Collecting → Triggered → Training → Evaluating → Shadow → Canary → Awaiting approval → Deploying → Deployed
                                         └→ Rejected                └→ Rolled back
```

* **Automatic data collection & labelling** (`ai/collector.ts`): clean frames are logged at ~1 Hz with hindsight labels from the expert driver; **hard cases** are logged at 10 Hz around Path B interventions (label: brake), operator takeovers (label: the human action), misdetections (the safety monitor saw an object the AI ignored), near misses and collisions. Rare-but-critical cases (children, pets, elderly, occluded, night/rain) are **oversampled** at training time. Quarantined/rejected data and held-out scenarios (`holdout:*`) are never used.
* **Triggers** (Settings page): N new hard cases (default 500), drift above threshold, live children/pets recall below 95 %, rising Path B rate (last 10 min vs previous 10 min), schedule (every 30 min). A minimum interval between runs prevents thrashing. Each trigger and its reason appear in the dashboard and the audit log.
* **Learning:** supervised fine-tuning (TensorFlow.js) of the production model on base data + driving logs. **Optional RL:** tabular Q-learning in accelerated headless episodes of the same town; reward = progress + smooth driving + obeying the speed limit and red lights; penalties for collisions, near misses and Path B interventions; curriculum empty roads → traffic → pedestrians & pets → night/rain & occlusions; live learning curve.
* **Automatic evaluation & safe promotion:** every candidate is evaluated against production on the **same fixed held-out set** (20,000 labelled frames, seed 777001, balanced over every class and condition) and the **held-out closed-loop scenario suite** (13 scenarios × 2 seeds, full driving stack with Path B). Reported: per-class recall, collisions, near misses, Path B interventions, false-brake rate, accuracy, emergency brakes, comfort. **Auto-reject** on any collision or any gated safety metric worse than production (per-class recall may not drop by more than one standard error or the configured tolerance, whichever is larger). Passing candidates run in **shadow mode** on all vehicles (predict, do not control; disagreements judged by hindsight / Path B), then a **simulation canary** (one vehicle uses it for real; automatic rollback on a collision or a Path B regression), then stop at **Awaiting approval**. Fleet-wide OTA requires a **named Safety Reviewer**.
* **Lineage:** every model records its trigger, data (counts by source, hard cases, oversampling, held-out exclusions), metrics, shadow/canary results, approver and SHA-256.

---

## 8. OTA deployments

* **Signed packages:** Ed25519 key pair (persisted); manifest = type, version, SHA-256, size, rollback flag. The cloud map service publishes signed HD-map updates (roadworks, closures, speed limits) and traffic/weather messages.
* **Staged rollout:** 20 % → 60 % → 100 % of the fleet. After each stage the rollout soaks for N seconds (default 15 s for class demos) and continues only if the updated vehicles show no new safety alerts (collision, or Path B interventions clearly above the not-yet-updated vehicles). Otherwise it halts and, with auto-rollback on, restores the previous model.
* **On-vehicle verification:** each vehicle recomputes the SHA-256 of the payload it received, verifies the signature and checks that the version is newer (or that the signed manifest authorises a rollback). **Tampered or older packages are rejected** and raise a critical alert.
* **Demo buttons:** *Simulate tampered package* (payload changed after signing: rejected by every vehicle), *Simulate downgrade attack*, *Simulate delayed map update* (one vehicle's download stalls; it drives on the old map and detects the roadworks mismatch), **one-click rollback**.

---

## 9. Fault injection

Per vehicle or fleet-wide (Fault Injection page). Each fault shows up immediately on the dashboard (quality monitor, alerts, pipeline view, decision):

* **Dependency 1:** dirty camera, LiDAR dropout, sensor latency slider (0-500 ms), clock skew.
* **Dependency 2:** GPS drift, outdated HD map, delayed OTA map update, tampered update.
* **Data errors:** blanks, out-of-range values, wrong timestamp formats, duplicates, unknown vehicle IDs, unknown object classes.
* **Safety paths:** *AI model OFF (no driver)* - with code assist off the AI is the driver, so the car brakes to a standstill and cannot drive or park; with code assist on the code keeps driving at reduced speed and only Path B sees hazards. *AI ignores hazards (worst case)* - the AI keeps driving but its perception silently reports "all clear" (no slowing for people or pets): **only Path B protects it**. *Disable Path B (demo only)*; *Vehicle offline*.

---

## 10. Storage and persistence

SQLite (`data/av_platform.sqlite`, WAL mode) tables: `vehicles`, `events`, `quality_results`, `quarantine`, `alerts`, `driving_logs`, `training_runs`, `models` (weights + SHA-256 + evaluation + gate + lineage), `packages`, `deployments`, `deployment_status`, `audit_log`, `settings`, `rl_episodes`, `csv_imports`, `parking_skills`, and the accounts tables `auth_users`, `auth_groups`, `auth_user_groups`, `auth_group_permissions`, `auth_user_permissions`, `auth_sessions`, `auth_tokens` (reset / invite links; only SHA-256 hashes of session and link tokens are stored), `auth_email_log`. The model registry, deployed versions per vehicle, HD-map versions, the self-training state and all logs survive restarts. **Settings → Export / Import bundle** moves model weights, the registry, map versions and settings between machines as JSON. Old live events are pruned after 6 hours.

---

## 11. API

All endpoints except `/api/health`, `/api/auth/status`, `/api/auth/setup*`, `/api/auth/login` and `/api/auth/password/reset*` need `Authorization: Bearer <token>` (the token from sign-in). The WebSocket `/ws` must send `{"type":"auth","token":"<token>"}` as its first message (within 5 s; the token is not put in the URL, so it never lands in proxy logs). For the platform endpoints below the accounts rows, the last column names the default groups that have the needed permission (superusers can do everything).

| Method & path | Purpose | Permission |
|---|---|---|
| `GET /api/auth/status` | Is first-time setup needed? Site name, email configured | - |
| `POST /api/auth/setup/verify` · `/api/auth/setup/test-email` · `/api/auth/setup` | First-time setup (needs the setup code; only while no account exists) | - |
| `POST /api/auth/login` · `/api/auth/logout` | Sign in `{username, password, remember}` (username or email) / sign out | - |
| `GET/PATCH /api/auth/me` | Own account; change name / email (email needs `currentPassword`) | signed in |
| `POST /api/auth/password/change` | `{currentPassword, newPassword}` | signed in |
| `POST /api/auth/password/reset` · `GET /api/auth/password/reset/:token` · `POST /api/auth/password/reset/confirm` | Forgot password: send link / check link / set password | - |
| `GET /api/auth/sessions` · `DELETE /api/auth/sessions/:id` · `POST /api/auth/sessions/revoke-others` | Own sessions | signed in |
| `GET /api/admin/users` · `GET/PATCH/DELETE /api/admin/users/:id` · `POST /api/admin/users` | Users (list `?q=&group=&status=`; create with `sendInvite` or `password`) | auth.view / add / change / delete_user |
| `POST /api/admin/users/:id/password` · `/send-reset` · `/unlock` · `/logout-all` · `/set-unusable` | Set password, email reset / invite link, unlock, end sessions, remove password | auth.change_user |
| `GET/POST /api/admin/groups` · `GET/PATCH/DELETE /api/admin/groups/:id` | Groups with permissions and members | auth.*_group |
| `GET /api/admin/permissions` | The permission registry | signed in |
| `GET/PUT /api/admin/email` · `POST /api/admin/email/test` · `/verify` | View settings and log, test email, connection check (`GET`, `test`, `verify`); change SMTP / site URL (`PUT`) | auth.manage_email; `PUT` superuser only |
| `GET /api/bootstrap` | Initial dashboard snapshot | any |
| `POST /api/import-csv` | Import CSV (text body or `{csv, filename}`; empty body = seed CSV) | Data Steward, ML Engineer |
| `GET /api/events` | Events (`vehicle`, `decision`, `quality`, `source`, `since`, `limit`) | any |
| `GET /api/quality` · `/api/quality/failures.csv` · `/api/quality/report` | Pass rate, failures per dimension, failed records, CSV export, profile report | any |
| `GET /api/quarantine` · `POST /api/quarantine/:id` | Queue; `{action: approve\|reject\|investigated, reviewer, note, correction}` | Data Steward |
| `GET /api/alerts` · `POST /api/alerts/:id/ack` · `POST /api/alerts/:id/resolve` · `GET /api/alerts/:id/trail` | Alerts and audit trail | Operator, ML Engineer |
| `GET/PUT /api/alert-rules` | Alert rules and thresholds | Operator, ML Engineer |
| `POST /api/train` · `GET /api/train/runs` · `GET /api/train/dataset` | Start training, runs, dataset summary | ML Engineer |
| `GET /api/models` · `GET /api/models/:id` · `GET /api/models/:id/weights` | Registry, model details, weights (for the browser) | any |
| `POST /api/models/:id/approve` | `{reviewer, deploy}` - named approval (+ start staged rollout) | ML Engineer |
| `GET/POST /api/deployments` · `POST /api/rollback` | Deployments, deploy `{type, version}`, one-click rollback | ML Engineer |
| `POST /api/deployments/simulate-tamper` · `/simulate-downgrade` · `/simulate-delayed-map` | Attack / failure simulations | ML Engineer |
| `GET/POST /api/faults` · `POST /api/faults/clear` | Fault injection `{scope: fleet\|V00x, patch}` | any role |
| `GET /api/scenarios` · `POST /api/scenarios/start` · `/random` · `/reseed` | Scenario generator | any role |
| `GET/PUT /api/settings` · `PATCH /api/environment` | Thresholds; day/night, weather, difficulty | ML Engineer / any |
| `GET /api/selftrain` · `POST /api/selftrain/trigger` · `/toggle` | Self-training loop | ML Engineer |
| `GET /api/rl` · `POST /api/rl/start\|stop\|reset` | Reinforcement learning | ML Engineer |
| `GET /api/parking` · `POST /api/parking/practice` | Parking results of the production model, base-training rounds, 3D replay; start a parking-focused training run | any / ML Engineer |
| `POST /api/parking/request` · `/parking/leave` | Send a vehicle to park `{vehicle, lot?}`, leave / cancel | Operator, ML Engineer |
| `GET /api/metrics` · `GET /api/audit` · `GET /api/export-bundle` · `POST /api/import-bundle` | Monitoring aggregates, audit log, bundles | any / ML Engineer |

**WebSocket** `ws://<host>/ws` broadcasts `{channel, data}` on: `events`, `quality`, `alerts`, `training-progress`, `deployment-status`, `fleet-status` (plus `metrics`, `selftrain`, `rl`, `parking`, `models`, `packages`, `faults`, `settings`, `cloud`, `quarantine`, `audit`, `boot`). Send `{"type":"subscribe-scene","vehicleId":"V001"}` to receive that vehicle's 3D scene at 10 Hz.

---

## 12. Acceptance criteria - how to check them

| Criterion | How to see it |
|---|---|
| Start imports the CSV, the report finds every planted issue, live data streams | Data Quality → *CSV data-quality profile report* (18 issues, 84/100 clean); Fleet Overview shows LIVE and events/s |
| Real-time on two browser windows | Open the dashboard in two windows (e.g. one as Operator, one as Data Steward): both update without refreshing |
| Each fault shows detection, alert and response | Fault Injection page: the *Live effect*, *Detections* and *Open alerts* panels update immediately |
| Path B prevents collisions even when the AI misses everything | Fault Injection → *AI ignores hazards (worst case)* fleet-wide: the AI keeps driving at normal speed without reacting to people or pets; Path B counters rise, collisions stay 0 |
| The AI is the driver | Settings → Driving → turn *Code assist driving* off and save, then Fault Injection → *AI model OFF (no driver)*: the car brakes to a standstill (gear P, cockpit "AI OFF - no driver") and does not move until the AI is back on |
| Retrain → live progress → gate → named approval → staged OTA → install → rollback | Retraining → Evaluation & Registry → OTA Deployments |
| Tampered package rejected by every vehicle + alert | OTA → *Simulate tampered package* |
| Data, models and registry survive a restart | Stop and start the server: registry, versions per vehicle, alerts, quality results and audit log are still there |
| Pedestrians, children, pets, cyclists, tricycles, jeepneys, static obstacles in 3D and data; harder detection when small/occluded/night/rain | Scenarios & 3D World; event fields `object_class`, `nearest_object_class`, `object_occluded`, `weather`, `light_condition` |
| Self-training runs on its own and stops at "Awaiting approval" | Self-Training Loop page (no clicks needed; trigger after ~500 hard cases) |
| Worse candidate on children/pets is auto-rejected with reason | Retraining → preset *bad labels - children & pets marked "proceed"* (a label-quality failure) → gate FAIL: e.g. "Recall: Child: candidate 65% vs production 80%", "Recall: Dog ...", "Recall: Cat ..." |
| Per-class metrics improve over versions | Model Performance / Self-Training: recall-by-version chart and table |

---

## 13. Project structure

```
├─ client/                 React dashboard (Vite root)
│  ├─ index.html
│  └─ src/  App.tsx · components/ (Layout, ui, charts, FleetMap, Scene3D, PipelineView, ModelOutput, ...) · pages/ · lib/ (api, ws, store)
├─ server/                 Express + WebSocket backend (TypeScript, run with tsx)
│  ├─ index.ts routes.ts db.ts hub.ts auth.ts audit.ts alerts.ts metrics.ts registry.ts settings.ts bundle.ts env.ts (.env loader)
│  ├─ accounts/ store.ts (users, groups, permissions, sessions, tokens, lockout, setup) · routes.ts (/api/auth, /api/admin) · mail.ts (SMTP, templates, email log) · passwords.ts (scrypt)
│  ├─ sim/      world.ts agent.ts expert.ts fleet.ts scenarios.ts frameGen.ts mapService.ts
│  ├─ ai/       model.ts trainer.ts driverTrainer.ts (AI driver: data, DAgger, evaluation) evaluate.ts collector.ts selftrain.ts rl.ts tf.ts
│  ├─ quality/  gate.ts csvImport.ts store.ts
│  ├─ parking/  sim.ts (lot geometry helpers, parking instructor manoeuvre) · session.ts (lot driving: AI command, instructor label, ultrasonic stop)
│  └─ ota/      deploy.ts crypto.ts cloud.ts
├─ shared/                 code used by server and browser (town, features, control (AI driver network), parking, constants, types, settings, rng)
├─ scripts/train-ai-driver.ts   offline base training of the AI driver (npm run train-driver)
├─ scripts/manage.ts       account commands: createsuperuser, changepassword, unlock
├─ .env.example            SMTP, site URL, setup code, session and lockout settings (copy to .env)
├─ seed/grp.c_autonomous_vehicle.csv · seed/ai-driver.json (pre-trained AI driver network)
├─ Dockerfile · docker-compose.yml
├─ README.md · DEMO_SCRIPT.md
└─ data/                   SQLite database (created at first start, git-ignored)
```

---

## 14. Simplifications (it is a teaching simulation)

* The AI driver learns from a rule-based instructor (imitation + DAgger), not from human drivers. Camera "evidence" for lights, signs and lane lines is a statistical model, not image processing. Inside a lot the other traffic does not interact with the parking car.
* Vehicle dynamics are 1D along lanes with simple lane changes; intersections use simple right-of-way rules; NPC behaviour is scripted.
* Sensors are statistical models (detection probability, point counts, return strength, ray-cast occlusion), not physics-based renderers.
* The "ground truth" expert driver labels data in hindsight; in reality labels come from human annotators and outcomes.
* Package signing uses a key held by the server; in reality keys live in an HSM and vehicles hold only public keys in secure storage.
* Time compression: soak windows, shadow and canary phases last seconds instead of hours or days so they fit in a class demo.
* Accounts follow common good practice (scrypt hashes, hashed single-use tokens, lockout, rate limits, setup code), but the platform has had no security audit, has no two-factor authentication, keeps the session token in browser storage, and shows the audit log (including sign-in IP addresses) to every signed-in user. Serve it over HTTPS (behind a reverse proxy with `TRUST_PROXY=1`) if anyone other than you can reach it.

---

*Educational simulation for an AI system design course. Not a real autonomous driving system.*
