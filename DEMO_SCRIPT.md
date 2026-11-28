# Class demo script (5-7 minutes)

*AV Fleet Data & AI Monitoring Platform - Group C: Autonomous Vehicle.*
*Educational simulation for an AI system design course. Not a real autonomous driving system.*

## Before class (2 minutes, off-screen)

1. `npm run dev` (or `docker compose up --build`) about **5 minutes before you present**, so the fleet has collected hard cases and the self-training loop has had time to run.
2. First time only: complete the **First-time setup** page (setup code from the terminal) and tick **Also create the demo accounts**, choosing one demo password.
3. Open **two browser windows** side by side (leave *Keep me signed in* off, so each window keeps its own account):
   * **Window A** - sign in as **`reviewer`** (Sam Cruz, ML Engineer / Safety Reviewer) - the main demo window.
   * **Window B** - sign in as **`operator`** (Olivia Reyes, Operator) and leave it on *Fleet Overview*. It shows that every window updates live without refreshing.
4. Optional: in *Scenarios & 3D World* set **Light = Day, Weather = Auto** so the first minutes are easy to read.

Talking point for the whole demo: *every box of our data-dependency diagram is a page or a panel here - Sources → Validation → Features → AI model → Safety decision → Vehicle control → Event log → Driving logs → Retraining → Evaluation gate → Registry → OTA.*

---

## 1. CSV data-quality report (≈45 s)

*Data Quality → CSV data-quality profile report*

* "On start-up the platform imported our CSV through the **same 7-dimension quality gate** that runs on live data."
* Point at the summary: **100 rows, 84 clean**, 18 issues.
* Scroll the issues table and name a few: latitude **98.5** → *reject*; speed **-20 / 280** → *reject*; blank longitude (AV0063) → *quarantine*; **"yesterday afternoon"** → *quarantine*; **"centre"** → auto-*correct* to Center; **"Working"** and **V999** → *investigate*; duplicate **AV0071** dropped and **AV0072 missing**; the five **close object, no brake** rows → human review (near miss or wrong label?).
* "Every record gets exactly **one** action, and quarantined or rejected records never reach the model or the training data."
* Click **⇩ PDF** to show the downloadable report.

## 2. The live fleet (≈45 s)

*Fleet Overview* (point at Window B too: it updates at the same time)

* KPIs: **5/5 online**, **events/second**, **% passing the quality gate**, current model, active alerts, **Path B interventions today**, average AI confidence.
* Map: five vehicles in Makati, Quezon City, Manila, Pasig and Parañaque, coloured **green PROCEED / amber DEGRADED / red EMERGENCY**.
* Click **V001** → *Vehicle Detail*: live charts, sensor health, the **pipeline** lighting up stage by stage, the **3D view** (LiDAR rays green, radar blue, Path B target red), the **cockpit** below it (steering wheel turning through junctions, pedals, gear, indicators, auto-horn and who is in control: AI, Path B or operator), and the **model output recomputed in your browser with TensorFlow.js**.

## 3. Inject GPS drift and a dirty camera (≈60 s)

*Fault Injection* → scope **V002** → turn on **GPS drift** and **Dirty camera**.

* Within a second: V002 goes **DEGRADED**; *Live effect* shows camera and GPS health red; the pipeline's *Data sources* stage turns red; the decision reason says "Sensor health: camera, gps".
* *Open alerts* and the toast: camera degraded / drift alerts (switch scope to *Fleet-wide* dirty camera for a stronger drift signal).
* Optional extra: turn on **Wrong timestamp formats** → the *Detections* list fills with validity failures and the **pass rate** drops (alert below 95 %).
* Click **Clear all faults** - V002 returns to PROCEED.

## 4. Path B braking - child behind a parked jeepney at night in rain (≈60 s)

*Scenarios & 3D World* → vehicle **V001** → **Child runs out from behind a parked jeepney → Run on V001**.

* The car is moved to the **school zone**, it is **night and raining**. In 3D the child is drawn with a purple box: **"hidden from sensors"** - the jeepney blocks camera, LiDAR and radar.
* The child runs out: the AI hesitates (weak evidence, the object just appeared) and **Path B brakes** - red ray, red banner **PATH B EMERGENCY BRAKE**. No collision.
* "Path B uses only raw radar/LiDAR time-to-collision. It does not care what the object is, and it does not wait for the AI."
* Show the **hard case being auto-labelled**: *Self-Training Loop* → *Hard cases collected over time* jumps; the *path_b* counter increases.
* Optional (strong): *Fault Injection* → fleet-wide **AI ignores hazards (worst case)** for 30 s → the AI keeps driving at normal speed but no longer reacts to people or pets; Path B interventions rise, **collisions stay 0**. Then **AI model OFF (no driver)**: the cars brake to a standstill and cannot move - "the AI is the driver; there is no code that drives the car". Turn both off again.

## 5. Retrain and pass the gate (≈60 s)

*Self-Training Loop*

* "Nobody pressed *Retrain*." Show the **trigger** (e.g. *Live dog recall 89% below target 95%* or *500 new hard cases*), the **training run** (loss curve), the **evaluation gate** table (candidate vs production on the same fixed held-out set and scenario suite: zero collisions, fewer Path B interventions, better child/pet recall), **shadow mode** (disagreements and who was right) and the **simulation canary** on V005.
* The loop stops at **⧗ Awaiting approval**.
* Optional: *Retraining* → preset **"bad labels - children & pets marked 'proceed'"** (a data-labelling mistake) → Start → the gate **FAILs** with per-class reasons ("Recall: Child: candidate 65% vs production 80%", "Recall: Dog ...", "Recall: Cat ...") and the candidate is automatically rejected - it can never be deployed.

## 6. Approve, deploy OTA, then a tampered package (≈60 s)

* Click **Review & approve vN** → type your name as **Safety Reviewer** → keep *Start the staged OTA rollout now* → **Approve**.
* *OTA Deployments*: watch **Stage 1 (20 %: V005)** → *downloading → verified (signature + SHA-256 + version) → installed* → **soak** → **Stage 2 (60 %)** → **Stage 3 (100 %)**. The Overview map shows the model version changing per vehicle.
* Click **Simulate tampered package**: every vehicle downloads it, recomputes the SHA-256, finds a **mismatch** and **refuses to install** → critical alert *"Tampered OTA package rejected"*.

## 7. Roll back (≈30 s)

* *OTA Deployments* → **↺ One-click rollback**: a signed, authorised rollback package returns the fleet to the previous model in one stage.
* *Evaluation & Registry*: the registry shows each version's **SHA-256, status (Deployed / Rolled back / Superseded / Rejected), training data size, metrics and approver**; click a row for **lineage** (trigger, data, metrics, who approved).
* *Audit Log*: every action of the demo, with who and when.

---

## Extra steps for section 10/11 (if time allows, ≈2 min)

1. **Child behind a parked jeepney, night, rain** (step 4) - show the AI miss, Path B braking and the auto-labelled hard case.
2. **Let the loop run** - trigger → live training → evaluation report → shadow → canary → *Awaiting approval* (step 5).
3. **Approve and deploy**, then **re-run the same scenario with the same seed** (type a seed such as `4242` before clicking *Run*): the new model reacts earlier (fewer Path B interventions), and *Model Performance → Recall of critical classes over model versions* shows the improved per-class recall for children and pets.

4. **One model drives and parks** - on *Vehicle Detail* press **P Park at the nearest lot** and watch the same AI driver enter the lot, reverse into a bay (gear R, reverse lights, steering wheel) and select P, then drive out. The *Parking* page shows its held-out parking tests, a 3D replay next to the instructor, and **Practise parking** (a training run focused on parking that goes through the normal gate, approval and OTA).
5. **What the AI sees and predicts** - in the 3D view point out the cyan **planned path** (where the AI will be in 1/2/3 s), the dashed **predicted paths** of pedestrians and cars, the **360° LiDAR ring**, and the info box: the traffic-light state and speed-limit sign it *read from the camera*, its lane offset. Turn on *Dirty camera* and watch the detections get less certain.

## If something goes wrong

* Nothing moves: check the header - it must say **LIVE**. If it says RECONNECTING, the server is not running.
* Want a clean start: stop the server, `npm run reset-data`, start again (the CSV import and model v1 take ~5 s).
* The loop is waiting for data: *Self-Training Loop → Fire trigger now* (ML Engineer) starts a run immediately.
