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

- `data/` (SQLite database, including the OTA signing private key) is gitignored. Never commit it.
- Commit or push only when the user asks.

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
