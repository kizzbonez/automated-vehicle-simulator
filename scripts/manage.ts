// Account commands for a terminal (like Django's manage.py):
//
//   npm run createsuperuser                      asks for username, email, password
//   npm run createsuperuser -- --username admin --email admin@example.com --noinput
//                                                (password from SUPERUSER_PASSWORD)
//   npm run changepassword -- <username>
//   npm run manage -- unlock <username>          clear a lockout after failed sign-ins
//
// Works while the server is running (same SQLite database, DATA_DIR or ./data).

import '../server/env';
import readline from 'node:readline';
import { passwordProblems } from '../shared/accounts';
import { createUser, findByUsername, setPassword, unlockUser } from '../server/accounts/store';

const args = process.argv.slice(2);
const command = args[0];
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const noInput = args.includes('--noinput');

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      let first = true;
      (rl as any)._writeToOutput = (s: string) => {
        if (first || s === '\r\n' || s === '\n') (rl as any).output.write(s);
        first = false;
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function askPassword(user: { username: string; email?: string }): Promise<string> {
  for (;;) {
    const p1 = await ask('Password: ', true);
    const p2 = await ask('Password (again): ', true);
    if (p1 !== p2) {
      console.log('Error: the two passwords do not match.');
      continue;
    }
    const problems = passwordProblems(p1, user);
    if (problems.length) {
      console.log(`Error: ${problems.join(' ')}`);
      continue;
    }
    return p1;
  }
}

async function createsuperuser() {
  let username = flag('username') ?? '';
  let email = flag('email') ?? '';
  // SUPERUSER_PASSWORD is only used with --noinput; interactively we always ask.
  let password = noInput ? (process.env.SUPERUSER_PASSWORD ?? '') : '';
  if (noInput) {
    if (!username || !email || !password) throw new Error('--noinput needs --username, --email and SUPERUSER_PASSWORD.');
  } else {
    while (!username) username = await ask('Username: ');
    while (!email) email = await ask('Email address: ');
    password = password || (await askPassword({ username, email }));
  }
  const firstName = flag('first-name') ?? (noInput ? '' : await ask('First name (optional): '));
  const lastName = flag('last-name') ?? (noInput ? '' : await ask('Last name (optional): '));
  await createUser({ username, email, firstName, lastName, isActive: true, isSuperuser: true, password });
  console.log(`Superuser "${username}" created. Sign in at the dashboard.`);
}

async function changepassword() {
  const username = args[1] ?? (await ask('Username: '));
  const u = findByUsername(username);
  if (!u) throw new Error(`No user "${username}".`);
  const password = await askPassword({ username: u.username, email: u.email });
  await setPassword(u.id, password);
  console.log(`Password for "${u.username}" changed. Their sessions were signed out.`);
}

function unlock() {
  const u = findByUsername(args[1] ?? '');
  if (!u) throw new Error(`No user "${args[1] ?? ''}".`);
  unlockUser(u.id);
  console.log(`"${u.username}" can sign in again.`);
}

const commands: Record<string, () => unknown> = { createsuperuser, changepassword, unlock };
const run = commands[command ?? ''];
if (!run) {
  console.log(`Usage: tsx scripts/manage.ts <${Object.keys(commands).join(' | ')}> [options]`);
  process.exit(1);
}
Promise.resolve()
  .then(run)
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`Error: ${e?.message ?? e}`);
    process.exit(1);
  });
