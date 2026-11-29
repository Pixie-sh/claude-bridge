// Run: bun fixtures/docker-e2e/compose.ts
// Drives `claude-bridge auth` and `serve --runtime docker` through Docker Compose, the way a user
// does, with a stub standing in for the claude CLI: no Claude login and no quota. run.ts beside
// this covers the image and real CLI transport; this covers the command's own Compose path.
// Set DOCKER_SUDO=1 if the local Docker daemon requires sudo -n.
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {strict as assert} from 'node:assert';

const home = await mkdtemp(join(tmpdir(), 'bridge-compose-'));
const root = join(home, '.config/claude-bridge');
const tag = randomBytes(4).toString('hex'), ok = `e2e-${tag}`, blocked = `e2e-${tag}-x`;
let path = process.env.PATH ?? '';
if (process.env.DOCKER_SUDO) {
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin/docker'), '#!/bin/sh\nexec sudo -n docker "$@"\n', {mode: 0o755});
  path = `${join(home, 'bin')}:${path}`;
}
const env = {...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: path};
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [resolve('cli.ts'), ...args], {env, encoding: 'utf8', timeout: 600_000, stdio: ['ignore', 'pipe', 'pipe']});
  return {code: r.status, out: `${r.stdout}${r.stderr}`};
};
// The stub is reached through the instance's own files: bridge.env is the container's env_file,
// so a PATH there puts login/bin, which is mounted, ahead of the image's real CLI.
const STUB = `#!/bin/sh
case "$1 $2" in
  "auth login") touch /login/signed-in ;;
  "auth status") if [ -f /login/signed-in ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; else echo '{"loggedIn":false}'; fi ;;
esac
`;
const prepare = async (name: string) => {
  await mkdir(join(root, name, 'login/bin'), {recursive: true});
  await writeFile(join(root, name, 'login/bin/claude'), STUB, {mode: 0o755});
  await writeFile(join(root, name, 'bridge.env'), `BRIDGE_SECRET=fixture-${name}\nPATH=/login/bin:/usr/local/bin:/usr/bin:/bin\n`, {mode: 0o600});
};
// No file yet, or one that does not parse, is no saved instances.
const saved = async (): Promise<Record<string, {port?: number}>> => {
  try { return JSON.parse(await readFile(join(root, 'config.json'), 'utf8')).instances ?? {}; } catch { return {}; }
};
const freePort = async () => {
  const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const {port} = s.address() as {port: number};
  s.close(); await once(s, 'close');
  return String(port);
};
// Something else holds this port and answers /health like a bridge would.
const other = createServer((_, res) => res.end('ok')); other.listen(0, '127.0.0.1'); await once(other, 'listening');
const held = String((other.address() as {port: number}).port);
try {
  await prepare(ok); await prepare(blocked);
  const port = await freePort();

  // Not signed in: refused, and the refused start saves nothing.
  const early = cli('serve', '--instance', ok, '--runtime', 'docker', '--detach', '--port', port);
  assert.equal(early.code, 1, early.out);
  assert.match(early.out, /has no Claude login yet/);
  assert.deepEqual(await saved(), {});

  // Signing in runs in a container of the instance's image and lands in the mounted login/.
  const auth = cli('auth', '--instance', ok, '--runtime', 'docker', '--port', port);
  assert.equal(auth.code, 0, auth.out);
  assert(existsSync(join(root, ok, 'login/signed-in')), 'the login did not land in the instance directory');
  assert.match(cli('auth', 'status', '--instance', ok).out, /logged in \(claude\.ai, max\)/);

  const up = cli('serve', '--instance', ok, '--detach');
  assert.equal(up.code, 0, up.out);
  assert.match(up.out, new RegExp(`serving on http://127\\.0\\.0\\.1:${port} \\(docker\\)`));
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/health`)).text(), 'ok');
  const status = cli('status', '--instance', ok);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /service:  docker — running/);
  assert.match(status.out, /login:    logged in/);

  // A running container keeps the settings status finds it by.
  const moved = cli('serve', '--instance', ok, '--detach', '--port', await freePort());
  assert.equal(moved.code, 1, moved.out);
  assert.match(moved.out, /stop it before changing its settings/);
  assert.equal((await saved())[ok].port, Number(port));

  // A port that cannot be published is a failed start: non-zero, not announced, nothing saved,
  // although the port's other holder answers /health.
  await writeFile(join(root, blocked, 'login/signed-in'), '');
  const clash = cli('serve', '--instance', blocked, '--runtime', 'docker', '--detach', '--port', held);
  assert.notEqual(clash.code, 0, clash.out);
  assert.doesNotMatch(clash.out, /serving on/);
  assert(!(blocked in await saved()), 'a failed start was saved');

  console.log('PASS: auth and serve --runtime docker through Compose; a refused or failed start exits non-zero and saves nothing');
} finally {
  other.close(); other.closeAllConnections();
  for (const name of [ok, blocked]) {
    const file = join(root, name, 'compose.yaml');
    if (!existsSync(file)) continue;
    const r = spawnSync('docker', ['compose', '-f', file, 'down', '--rmi', 'local', '-v', '--remove-orphans'], {env, encoding: 'utf8'});
    if (r.status !== 0) { console.error(`cleanup of ${name} failed: ${r.error ?? r.stderr}`); process.exitCode = 1; }
  }
  await rm(home, {recursive: true, force: true});
}
