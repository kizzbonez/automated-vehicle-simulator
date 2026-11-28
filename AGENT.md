# Instructions for coding agents

Educational simulation for an AI system design course (AV fleet data and AI monitoring).
Not a real autonomous driving system. Read README.md for the full architecture.

## Training: only when the user asks

- Do not start any training unless the user explicitly asks for it in the current conversation.
  This covers `npm run train-driver`, "Start training" on the Retraining page, "Practise parking"
  on the Parking page, RL runs, and any script that calls the trainers.
- Running the server can start training by itself:
  - On a fresh database (no `data/` folder) the server trains model v1 at startup.
  - The self-training loop (Settings → Self-training loop) retrains automatically while the
    server runs.
  Before starting the server, tell the user this and ask whether the loop should be switched off.
- Training is heavy and runs on a separate computer. When asked to "fix training", change code
  and check it with `npm run typecheck`; do not run the training to test it.

## Running the app

- `npm run dev`, then open http://localhost:5173 (Vite builds from the current source).
- With no account in the database the browser shows the First-time setup page; the setup code
  is printed in the server terminal (`FIRST-TIME SETUP`). `npm run createsuperuser` also works.
- Ports 3001 (dev API) and 3000 (`npm start`) also serve the prebuilt `dist/client` folder,
  which can be older than the source. After client changes, run `npm run build` before using
  those ports.
- Stop the app with Ctrl+C. Ctrl+Z only pauses it and the paused copy keeps ports 3001 / 5173 busy.
- Do not stop processes you did not start, and do not delete or rebuild `dist/` or `data/`,
  without asking the user first.

## Checking changes

- Run `npm run typecheck` before saying a change is done. It covers `server/`, `shared/` and
  `client/src/` (not `scripts/`).
- Say plainly what was checked and what was not (for example "typechecked, not run").

## Data and git

- `data/` (SQLite database, including the OTA signing private key, accounts and the in-app SMTP
  password) is gitignored. Never commit it.
- `.env` holds real credentials (SMTP password). It is gitignored and dockerignored; only
  `.env.example` (no real values) is committed. Never print or commit `.env` contents.
- Commit or push only when the user asks.

## Accounts and permissions (server/accounts/, shared/constants.ts)

Django-style: users, groups, permissions; superusers have every permission.
- Every API route that changes something needs `requirePerm(...)` on the server. Hiding a button
  (`useCan`, `PermButton`) is only for the UI; the server check is what protects.
- A new permission goes into `PERMISSIONS` in shared/constants.ts (and into `DEFAULT_GROUPS` if a
  default group should have it).
- Record actions with `audit(actorOf(req), ...)`. Reviewer / approver names always come from the
  signed-in account (`actorOf(req).name`), never from the request body.
- Never log, print, return or store passwords, session tokens or reset / invite tokens in plain
  text: only scrypt hashes and SHA-256 token hashes are stored. The SMTP password is never sent
  back to the browser.
- Keep the escalation rules in server/accounts/routes.ts: non-superusers can only grant what they
  have, cannot touch superusers, cannot change the password / email of a user with permissions
  they lack (`assertCanTakeOver`), and change their own password / email only on My account
  (current password required); nobody disables / deletes / un-superusers themselves; the last
  active superuser stays.
- Changing SMTP or the site URL is superuser-only: whoever controls them receives reset links.
- Sign-in, password reset and lockout answers must not reveal whether an account exists.
- Never log what was typed into the sign-in form (people type passwords into the username box).
- WebSockets sign in with a first message `{type: 'auth', token}`; never put tokens in URLs.
- After changing accounts code run `npm run test:accounts` (throwaway database in the temp
  folder, emails captured in memory, a local fake SMTP server; no training, no real data).

## How driving works (keep these rules when changing code)

- **Code assist driving** (`settings.driving.codeAssist`, on by default): the rule-based driver
  ("instructor" in the code, `VehicleAgent.driver = 'instructor'`) steers and works the pedals of
  the live fleet. The AI perception network still decides proceed / slow / brake. Off: the AI
  driver network drives everything, and with the AI model OFF fault nothing drives the car.
- Training runs and the evaluation gate always test the AI driver network, whatever the setting.
- Path B and the ultrasonic stop can only brake. They override every driver.
- Hard cases (`server/ai/collector.ts`): only a real operator override (`takeover.override === true`,
  always a brake for a hazard the AI ignored) becomes a `takeover` training label. "Operator
  watching" and "remote assistance" notes must never become training data. They once filled
  about 99 % of the logs and made every retrained model fail the gate.

## Talking to the user

- Explain in plain, simple English with short steps. Give exact URLs, buttons and commands.
- Before anything that is hard to undo (deleting data, stopping processes, pushing), ask first.
