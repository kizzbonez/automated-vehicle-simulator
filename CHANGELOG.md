# Changelog

All notable changes to this project are documented here. The project follows
[Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

> Educational simulation for an AI system design course. Not a real autonomous driving system.

## [Unreleased]

### Added
- **Accounts like Django's auth system** replace the demo role picker: users, groups and permissions (users get their groups' permissions plus direct ones; superusers have all), password sign-in by username or email with "keep me signed in", sessions that expire without activity, lockout after repeated wrong passwords and per-IP rate limits. Passwords are salted scrypt hashes; session and link tokens are stored only as SHA-256 hashes.
- **First-time setup** page while no account exists, protected by a one-time code printed in the server terminal: creates the superuser, site URL, optional SMTP (with test email), the default groups (Operator, Data Steward, ML Engineer / Safety Reviewer, Account Administrator) and optional demo accounts. `npm run createsuperuser`, `npm run changepassword`, `npm run manage -- unlock`.
- **Password reset and invites by email (SMTP, nodemailer):** single-use links (reset 2 h, invite 7 days), the same answer for unknown addresses, "password changed" notices. SMTP from `.env` or set in the app; without SMTP, emails are printed in the server terminal. `.env.example` lists every setting.
- **Accounts pages:** Users (search, filters, invite, groups, direct permissions, set / reset password, unlock, sign out everywhere, delete), Groups (permissions, members), Email (site URL, SMTP, connection check, test email, email log) and My account (profile, change password, active sessions). Admins who are not superusers can only grant permissions they have and cannot touch superusers.
- The live WebSocket needs a valid session; ending a session, changing the password or disabling an account disconnects it, and permission changes reach open dashboards immediately.
- **Code assist driving** (Settings → Driving, on by default): the rule-based driver steers and works the pedals of the live fleet on the road and in parking lots, while the AI perception network still decides proceed / slow / brake and Path B still overrides. Turn it off to let the AI driver network drive everything. The cockpit, 3D view, AI driver panel and pipeline show when code is driving.

### Changed
- Model approvals and quarantine decisions record the signed-in account as the reviewer (no more typed reviewer names).

### Security (from an independent review of the accounts code; each issue reproduced, fixed and covered by `npm run test:accounts`)
- Only superusers can change the SMTP server or the site URL (an account admin could otherwise receive a superuser's reset link and take over the account); changing the server drops the saved SMTP password (it could be sent to an attacker's server).
- Non-superuser admins cannot change the password or email of users who have permissions they lack; their own password / email only change on My account with the current password.
- Reset links stop working when the email changes (the old address gets a notice); a forgot-password request no longer cancels a pending invite; no links for disabled accounts.
- Lockout counts parallel wrong guesses atomically; unknown usernames get the same answers as locked accounts; a sign-in racing a password reset cannot keep a session; failed sign-ins no longer log the typed text; wrong current passwords are throttled.
- WebSockets sign in with a first message instead of `?token=` in the URL and are re-checked every minute (expired or externally ended sessions disconnect).
- Real client IPs in `npm run dev` (Vite proxy forwards them; the server trusts loopback by default) and only failed sign-ins count, so one classroom no longer shares one rate limit.
- Approving a model starts the OTA rollout only with the Deploy permission. Email / username collisions are refused; self-protection checks accept any false-like value.

### Fixed
- **Self-training rejected almost every candidate.** "Operator watching" (a car waiting over 10 s behind a blockage) and "remote assistance" notes were logged 10 times per second as `takeover` hard cases labelled `slow`. They made up about 99 % of the training logs, so candidates lost pedestrian / animal recall and failed the gate, and the 500-hard-case trigger fired every few minutes. Only real operator overrides are hard cases now, and training skips the old rows.
- Log cleanup never deleted hard cases, so once they passed 150,000 rows every normal driving frame was deleted. Hard cases are now capped at 100,000.

## [1.0.0] - 2026-10-27

First public release.

### AI model (one model drives and parks)
- Every model version is one package with a **perception network** (proceed / slow / brake + confidence) and an **AI driver network** that commands the actuators: steering angle, accelerator / brake, gear (D / R / P) and lane decisions (keep, move left / right, pass an obstacle).
- The AI driver reads the road itself from simulated camera evidence: traffic-light lamps and countdown, speed-limit signs (it remembers the last sign it read) and lane lines.
- 360-degree roof LiDAR scan (12 sectors) and motion forecasting: predicted 1-3 s trajectories of tracked people, animals, two-wheelers and cars, plus the car's own planned trajectory.
- Training by imitation learning from a rule-based driving instructor with DAgger; the instructor only produces labels and never drives a fleet car. `npm run train-driver` trains the base network offline (`seed/ai-driver.json`).
- AI OFF means no driver: the car brakes to a standstill. New fault *AI ignores hazards (worst case)* for the Path B demonstration.
- Path B (Independent Safety Monitor, TTC < 2 s) and the ultrasonic safety stop in parking lots can only brake.

### Driving and simulation
- Kinematic bicycle model for the AV: motion comes only from the commanded steering and acceleration, including junction curves and lane changes; kerb strikes are lane-departure events.
- Procedural Metro Manila town with traffic, pedestrians (adults, children, elderly), pets, obstacles, occlusion, day / night / glare and clear / rain / fog.
- Standard traffic signals (3-lamp heads with visors, backplates and countdown displays), pedestrian signals and speed-limit signs in 3D.
- Parking in two town lots: enter, reverse into a free bay, park, leave and rejoin traffic - by the same AI driver network.

### Platform
- Seed CSV import through a 7-dimension data-quality gate (report, failed records, quarantine queue, CSV / PDF export).
- Live fleet of five vehicles (V001-V005) streamed over WebSocket: Fleet Overview, Vehicle Detail (3D view, cockpit, AI driver outputs, pipeline), Data Quality, Model Performance & Drift, Alerts, Retraining, Evaluation & Registry, OTA Deployments, Parking, Scenarios & 3D World, Fault Injection, Settings, Audit Log.
- Autonomous self-training loop: hard-case collection and auto-labelling, triggers, training (perception + AI driver), evaluation gate (held-out test set, scenario suite, driving test, held-out parking tests, forecasting error), shadow mode, simulation canary, named Safety Reviewer approval, automatic rollback.
- Signed (Ed25519) and SHA-256-verified staged OTA rollouts (20 % / 60 % / 100 %) for models and HD maps, with tamper / downgrade / delayed-update simulations and one-click rollback.
- Three roles (Operator, Data Steward, ML Engineer / Safety Reviewer), audit log, SQLite persistence, REST + WebSocket API, Docker and docker-compose.
