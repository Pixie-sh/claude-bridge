import {test,expect} from 'bun:test';
import {main, instance, parseEnv, endpoint, systemdUnit, launchdPlist, dockerFiles, litellmModels, litellmYaml, usageSummary, usageText, liveQuota, quotaText, recordLine, metricsText, type Metrics, VERSION, MODELS} from './cli';
import {bridge} from './bridge';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

// Runs one command with its output captured instead of printed.
async function cli(args: string[], platform?: string) {
  const out: string[] = [], log = console.log, error = console.error;
  console.log = console.error = (line = '') => { out.push(String(line)); };
  try { return {code: await main(args, platform), out: out.join('\n')}; }
  finally { console.log = log; console.error = error; }
}
const temp = () => mkdtemp(join(tmpdir(),'bridge-cli-'));
// Keeps the serve config of whoever runs the suite out of it; tests that need one set their own.
const noConfig = join(tmpdir(), `bridge-cli-noconfig-${process.pid}`);
process.env.XDG_CONFIG_HOME = noConfig;

test('installs stamp the CLI version, which matches the package', async () => {
  expect(VERSION).toBe(JSON.parse(await readFile(join(import.meta.dir, 'package.json'), 'utf8')).version);
  const v = await cli(['version']);
  expect(v.code).toBe(0);
  expect(v.out.trim()).toMatch(/^claude-bridge \d+\.\d+\.\d+\+(?:[a-f0-9]{12,}(?:-dirty)?|unknown)$/);
  expect((await cli(['--version'])).out).toBe(v.out);
  const linux = await cli(['service','install','--dry-run','--cli','/usr/local/bin/claude'],'linux');
  expect(linux.code).toBe(0);
  expect(linux.out).toContain('write /opt/claude-bridge/version');
});
test('usage adds up the bridge request log and ignores everything else', () => {
  const s = usageSummary([
    JSON.stringify({model:'m1',status:200,in_tokens:10,out_tokens:2,cache_read:100,cache_write:5,utilization:37}),
    'not json at all',
    JSON.stringify({model:'m1',status:429}),
    JSON.stringify({model:'m2',status:502,error:'Claude CLI request failed'}),
    JSON.stringify({quota_notice:'almost_full'}),
  ].join('\n'));
  expect(s.requests).toBe(3);
  expect(s.errors).toBe(2);
  expect(s.models.m1).toEqual({requests:2,errors:1,in_tokens:10,out_tokens:2,cache_read:100,cache_write:5,utilization:37});
  expect(s.models.m2.utilization).toBeUndefined();
  const report = usageText('rs', s, '50');
  expect(report).toContain('m1: 37%');
  expect(report).toContain('3 requests, 2 failed (last 50 log lines)');
  expect(report).toMatch(/m1\s+2\s+1\s+10\s+2\s+100\s+5/);
  expect(usageText('rs', usageSummary(''), '50')).toContain('not reported');
});
test('serve-metrics turns bridge log lines into Prometheus text', () => {
  const m: Metrics = new Map();
  for (const line of [
    JSON.stringify({model:'m1',status:200,ms:1500,first_text_ms:400,in_tokens:10,out_tokens:2,cache_read:100,cache_write:5,utilization:37,account:'a'}),
    'not json',
    JSON.stringify({model:'m1',status:200,ms:700,error:'stream broke'}),
    JSON.stringify({model:'m1',status:429,ms:1}),
    JSON.stringify({quota_notice:'allowed_warning'}),
  ]) recordLine(m, 'rs', line);
  const t = metricsText(m);
  expect(t).toContain('# TYPE claude_bridge_requests_total counter');
  expect(t).toContain('claude_bridge_requests_total{instance="rs",model="m1",status="200"} 2');
  expect(t).toContain('claude_bridge_requests_total{instance="rs",model="m1",status="429"} 1');
  expect(t).toContain('claude_bridge_failed_requests_total{instance="rs",model="m1"} 2');
  expect(t).toContain('claude_bridge_tokens_total{instance="rs",model="m1",type="cache_read"} 100');
  expect(t).toContain('claude_bridge_request_duration_seconds_bucket{instance="rs",model="m1",le="1"} 2');
  expect(t).toContain('claude_bridge_request_duration_seconds_bucket{instance="rs",model="m1",le="+Inf"} 3');
  expect(t).toContain('claude_bridge_request_duration_seconds_count{instance="rs",model="m1"} 3');
  expect(t).toContain('claude_bridge_first_text_seconds_sum{instance="rs",model="m1"} 0.4');
  expect(t).toContain('claude_bridge_quota_utilization_percent{instance="rs",account="a"} 37');
  expect(t).toContain('claude_bridge_quota_notices_total{instance="rs",status="allowed_warning"} 1');
  expect(t).not.toContain('claude_bridge_up');
});
test('serve-metrics refuses to start with no bridge and dry-runs its followers', async () => {
  expect((await cli(['serve-metrics'],'linux')).code).toBe(1);
  const root = await temp();
  process.env.XDG_CONFIG_HOME = root;
  try {
    await mkdir(join(root,'claude-bridge'),{recursive:true});
    await writeFile(join(root,'claude-bridge/config.json'),JSON.stringify({instances:{default:{port:8787},b:{port:8788,runtime:'docker'}}}));
    const r = await cli(['serve-metrics','--dry-run','--port','9999'],'linux');
    expect(r.code).toBe(0);
    expect(r.out).toContain('follow docker logs -f --tail 0 claude-bridge-b');
    expect(r.out).toContain('skip  claude-bridge-default runs under');
    expect(r.out).toContain('serve http://127.0.0.1:9999/metrics');
  } finally { process.env.XDG_CONFIG_HOME = noConfig; await rm(root,{recursive:true,force:true}); }
});
test('openapi prints the documented routes and refuses to guess a format', async () => {
  const r = await cli(['openapi','--json']);
  expect(r.code).toBe(0);
  const spec = JSON.parse(r.out);
  expect(spec.openapi).toBe('3.1.0');
  expect(Object.keys(spec.paths).sort()).toEqual(['/health','/v1/messages','/v1/models']);
  expect(spec.components.schemas.Model.properties.id.enum).toEqual(Object.values(MODELS));
  expect((await cli(['openapi'])).code).not.toBe(0);
});
test('live quota asks with each account\'s own token, keeps only the windows and never shows the token', async () => {
  const seen: string[] = [];
  const s = createServer((req, res) => {
    seen.push(String(req.headers.authorization));
    if (req.headers['anthropic-beta'] !== 'oauth-2025-04-20') { res.writeHead(400).end(); return; }
    if (req.headers.authorization === 'Bearer refused') { res.writeHead(401).end(); return; }
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({five_hour:{utilization:42,resets_at:'2026-01-02T15:10:00Z'},seven_day:{utilization:18},seven_day_opus:null,email:'x@example.com'}));
  }).listen(0, '127.0.0.1');
  await once(s, 'listening');
  const url = `http://127.0.0.1:${(s.address() as {port:number}).port}/`;
  const dir = await temp();
  try {
    const login = (name: string, o: object) => mkdir(join(dir, name), {recursive:true}).then(() => writeFile(join(dir, name, '.credentials.json'), JSON.stringify({claudeAiOauth:o})));
    await login('ok', {accessToken:'tok-ok', expiresAt:Date.now() + 60_000});
    await login('old', {accessToken:'tok-old', expiresAt:Date.now() - 1});
    await writeFile(join(dir, 'token'), 'refused\n');
    const live = {
      ok: await liveQuota({id:'ok', config:join(dir,'ok')}, dir, url),
      old: await liveQuota({id:'old', config:join(dir,'old')}, dir, url),
      tok: await liveQuota({id:'tok', config:dir, token:join(dir,'token')}, dir, url),
      none: await liveQuota({id:'none', config:join(dir,'missing')}, dir, url),
    };
    expect(seen).toEqual(['Bearer tok-ok', 'Bearer refused']);
    expect(live.ok).toEqual({windows:{five_hour:{utilization:42,resets_at:'2026-01-02T15:10:00Z'},seven_day:{utilization:18}}});
    expect(live.old).toEqual({error:expect.stringContaining('expired')});
    expect(live.tok).toEqual({error:expect.stringContaining('refused')});
    expect(live.none).toEqual({error:'no login file'});
    const text = quotaText(live);
    expect(text).toMatch(/ok: session \(5h\) 42% resets .+, week 18%/);
    expect(text).not.toMatch(/tok-|refused\n|example\.com/);
  } finally { s.close(); await rm(dir, {recursive:true, force:true}); }
});
test('reads environment files and finds the local endpoint', () => {
  expect(parseEnv('# note\nA=1\n\nB=x=y\nbroken\n')).toEqual({A:'1',B:'x=y'});
  expect(endpoint({})).toBe('http://127.0.0.1:8787');
  expect(endpoint({BRIDGE_HOST:'0.0.0.0',BRIDGE_PORT:'9000'})).toBe('http://127.0.0.1:9000');
  expect(endpoint({BRIDGE_HOST:'::1'})).toBe('http://[::1]:8787');
});
test('the systemd unit runs as the service user and keeps the key out of the unit', () => {
  const unit = systemdUnit({dir:'/opt/claude-bridge',cli:'/usr/local/bin/claude'});
  expect(unit).toContain('User=claude-bridge');
  expect(unit).toContain('ExecStart=/opt/claude-bridge/bun /opt/claude-bridge/bridge.ts');
  expect(unit).toContain('EnvironmentFile=/opt/claude-bridge/bridge.env');
  expect(unit).not.toContain('BRIDGE_SECRET');
  expect(unit).toContain('ProtectSystem=strict\nReadWritePaths=/var/lib/claude-bridge\nProtectHome=yes\n\n[Install]');
  // A CLI inside a home directory would be invisible to a service that cannot see them.
  expect(systemdUnit({dir:'/opt/claude-bridge',cli:'/home/linuxbrew/.linuxbrew/bin/claude'})).not.toContain('ProtectHome');
});
test('the launchd agent reads its settings from files, not from the plist', () => {
  const plist = launchdPlist({dir:'/Users/a/.local/share/claude-bridge',bun:'/opt/homebrew/bin/bun',cli:'/opt/homebrew/bin/claude'});
  expect(plist).toContain('<string>/opt/homebrew/bin/bun</string>');
  expect(plist).toContain('bridge.env');
  expect(plist).not.toContain('BRIDGE_SECRET');
});
test('the image is built from bridge.ts alone and the login is the instance directory', () => {
  const files = dockerFiles({host:'127.0.0.1',port:'8787',user:'1000:1000'});
  expect(files['compose.yaml']).toContain('    user: "1000:1000"\n');
  expect(files['.dockerignore']).toBe('*\n!bridge.ts\n');
  expect(files['Dockerfile']).toContain('USER node');
  expect(files['Dockerfile']).not.toContain('bridge.env');
  expect(files['compose.yaml']).toContain('ports: ["127.0.0.1:8787:8787"]');
  expect(files['compose.yaml']).toContain('volumes: ["./login:/login"]');
});
test('LiteLLM models use known ids and never print the key', () => {
  const models = litellmModels({apiBase:'http://10.0.0.1:8787',prefix:'cb',models:Object.keys(MODELS),key:'os.environ/BRIDGE_SECRET',accessGroup:'team'});
  expect(models.map(m => m.model_name)).toEqual(['cb/haiku5.5','cb/sonnet5.5','cb/opus5.5','cb/fable5.2']);
  expect(models[3].litellm_params).toEqual({model:'anthropic/claude-fable-5-2',api_base:'http://10.0.0.1:8787',api_key:'os.environ/BRIDGE_SECRET'});
  const yaml = litellmYaml(models);
  expect(yaml).toContain('  - model_name: cb/opus5.5\n    litellm_params:\n      model: anthropic/claude-opus-5-5\n');
  expect(models.every(m => m.model_info.supports_vision)).toBe(true);
  expect(yaml).toContain('      supports_vision: true\n');
  expect(yaml).toContain('      max_input_tokens: 1000000\n');
  expect(yaml).toContain('      access_groups: ["team"]\n');
  expect(() => litellmModels({apiBase:'x',prefix:'cb',models:['gpt'],key:'k'})).toThrow('Unknown model');
});
test('a dry run of each install prints its plan and writes nothing', async () => {
  const dir = await temp();
  try {
    const linux = await cli(['service','install','--dry-run','--cli','/usr/local/bin/claude','--host','10.0.0.5'],'linux');
    expect(linux.code).toBe(0);
    expect(linux.out).toContain('write /etc/systemd/system/claude-bridge.service');
    expect(linux.out).toContain('BRIDGE_HOST=10.0.0.5');
    expect(linux.out).toContain('run   systemctl restart claude-bridge');
    // The generated key is never part of the plan.
    expect(linux.out).not.toContain('BRIDGE_SECRET=');
    const mac = await cli(['service','install','--dry-run','--cli','/opt/homebrew/bin/claude','--dir',dir],'darwin');
    expect(mac.code).toBe(process.getuid!() === 0 ? 1 : 0);
    if (!mac.code) expect(mac.out).toContain('run   launchctl bootstrap');
    process.env.XDG_CONFIG_HOME = join(dir,'cfg');
    const docker = await cli(['serve','--runtime','docker','--detach','--dry-run','--port','9001']);
    expect(docker.code).toBe(0);
    expect(docker.out).toContain(`write ${dir}/cfg/claude-bridge/default/compose.yaml`);
    expect(docker.out).toContain('"runtime": "docker"');
    expect(docker.out).toContain('ports: ["127.0.0.1:9001:8787"]');
    expect(docker.out).toContain('compose.yaml up -d');
    expect(docker.out).not.toContain('BRIDGE_SECRET=');
    const local = await cli(['serve','--dry-run','--instance','alice']);
    expect(local.code).toBe(0);
    expect(local.out).toContain(`CLAUDE_CONFIG_DIR=${dir}/cfg/claude-bridge/alice/login`);
    expect(local.out).not.toContain('compose');
    expect(await readdir(dir)).toEqual([]);
  } finally { process.env.XDG_CONFIG_HOME = noConfig; await rm(dir,{recursive:true,force:true}); }
});
test('refuses settings that cannot be written safely and unsupported platforms', async () => {
  expect((await cli(['serve','--dry-run','--host','a b'])).code).toBe(1);
  expect((await cli(['serve','--dry-run','--port','http'])).code).toBe(1);
  expect((await cli(['serve','--dry-run','--runtime','podman'])).code).toBe(1);
  // The separate Docker install is gone; Docker is a runtime of serve.
  expect((await cli(['docker','install','--dry-run'])).code).toBe(1);
  expect((await cli(['service','install','--dry-run','--cli','/x/claude'],'win32')).code).toBe(1);
  expect((await cli(['nonsense'])).code).toBe(1);
  expect((await cli([])).code).toBe(2);
  expect((await cli(['--help'])).code).toBe(0);
});
test('status probes the instance endpoint, and key rotate replaces only the key', async () => {
  const root = await temp(), dir = join(root,'claude-bridge/default');
  const s = bridge('test',['true']); s.listen(0,'127.0.0.1'); await once(s,'listening');
  const port = (s.address() as {port:number}).port;
  process.env.XDG_CONFIG_HOME = root;
  try {
    await mkdir(dir,{recursive:true});
    await writeFile(join(root,'claude-bridge/config.json'),JSON.stringify({instances:{default:{port,runtime:'docker'}}}));
    await writeFile(join(dir,'bridge.env'),'EXTRA=kept\nBRIDGE_SECRET=old\n');
    const up = await cli(['status']);
    expect(up.out).toContain(`endpoint: http://127.0.0.1:${port} — healthy`);
    expect(up.out).toContain('service:  docker');
    expect(up.code).toBe(0);
    expect((await cli(['key','show'])).out).toBe('old');
    const planned = await cli(['key','rotate','--dry-run']);
    expect(planned.out).toContain('--force-recreate');
    expect(await readFile(join(dir,'bridge.env'),'utf8')).toBe('EXTRA=kept\nBRIDGE_SECRET=old\n');
    s.close(); s.closeAllConnections(); await once(s,'close');
    expect((await cli(['status'])).code).toBe(1);
  } finally { process.env.XDG_CONFIG_HOME = noConfig; s.close(); await rm(root,{recursive:true,force:true}); }
});
test('ai-gateway litellm prints config, and --apply adds only the missing models', async () => {
  const printed = await cli(['ai-gateway','litellm','--api-base','http://10.0.0.1:8787/','--models','haiku5.5,fable5.2']);
  expect(printed.code).toBe(0);
  expect(printed.out).toContain('api_base: http://10.0.0.1:8787\n');
  expect(printed.out).toContain('api_key: os.environ/BRIDGE_SECRET');
  expect(printed.out).toContain('usage credits');
  for (const bad of [['--prefix','a: b'],['--access-group','x#y']])
    expect((await cli(['ai-gateway','litellm','--api-base','http://x:1','--models','haiku5.5',...bad])).code).toBe(1);
  const posted: any[] = []; let auth: string | undefined;
  const fake = createServer(async (req, res) => {
    auth = req.headers.authorization;
    // haiku is already on this bridge; sonnet is only on another bridge (another account), so it is added beside it.
    if (req.url === '/model/info') { res.end(JSON.stringify({data:[
      {model_name:'claude-bridge/haiku5.5',litellm_params:{api_base:'http://10.0.0.1:8787/'}},
      {model_name:'claude-bridge/sonnet5.5',litellm_params:{api_base:'http://10.0.0.2:8787'}}]})); return; }
    let body = ''; for await (const c of req) body += c;
    posted.push(JSON.parse(body)); res.end('{}');
  });
  fake.listen(0,'127.0.0.1'); await once(fake,'listening');
  const url = `http://127.0.0.1:${(fake.address() as {port:number}).port}`;
  Object.assign(process.env,{LITELLM_MASTER_KEY:'sk-master',BRIDGE_SECRET:'bridge-key'});
  try {
    const args = ['ai-gateway','litellm','--apply','--litellm-url',url,'--api-base','http://10.0.0.1:8787','--models','haiku5.5,sonnet5.5','--dir','/nonexistent'];
    const planned = await cli([...args,'--dry-run']);
    expect(planned.out).toContain('exists  claude-bridge/haiku5.5');
    expect(planned.out).toContain('add     claude-bridge/sonnet5.5');
    expect(posted).toEqual([]);
    // Without a terminal there is nobody to confirm, so it must be asked for explicitly.
    expect((await cli(args)).code).toBe(1);
    expect(posted).toEqual([]);
    const applied = await cli([...args,'--yes']);
    expect(applied.code).toBe(0);
    expect(applied.out).not.toContain('bridge-key');
    expect(auth).toBe('Bearer sk-master');
    expect(posted.map(m => m.model_name)).toEqual(['claude-bridge/sonnet5.5']);
    expect(posted[0].litellm_params).toEqual({model:'anthropic/claude-sonnet-5-5',api_base:'http://10.0.0.1:8787',api_key:'bridge-key'});
    fake.close(); fake.closeAllConnections(); await once(fake,'close');
    const down = await cli([...args,'--yes']);
    expect(down.code).toBe(1);
    expect(down.out).toContain('Nothing was changed');
  } finally { delete process.env.LITELLM_MASTER_KEY; delete process.env.BRIDGE_SECRET; fake.close(); }
});
test('install.sh installs a release only when its checksums match', async () => {
  const release = await temp(), home = await temp();
  const repo = dirname(import.meta.path);
  for (const f of ['bridge.ts','cli.ts']) await writeFile(join(release,f), await readFile(join(repo,f)));
  const sums = async () => (await Promise.all(['bridge.ts','cli.ts'].map(async f =>
    `${createHash('sha256').update(await readFile(join(release,f))).digest('hex')}  ${f}\n`))).join('');
  await writeFile(join(release,'SHA256SUMS'), await sums());
  // The bridge release test doesn't need a real Claude installation (including on CI).
  await writeFile(join(release,'claude'),'#!/bin/sh\nexit 1\n',{mode:0o755});
  const install = (...args: string[]) => spawnSync('sh',[join(repo,'docs/install.sh'),...args],{encoding:'utf8',
    env:{PATH:`${release}:${process.env.PATH}`, HOME:home, CLAUDE_BRIDGE_URL:`file://${release}`}});
  try {
    const dry = install('--dry-run');
    expect(dry.status).toBe(0);
    expect(await readdir(home)).toEqual([]);
    const done = install();
    expect(done.status).toBe(0);
    const command = join(home,'.local/bin/claude-bridge');
    const profile = await readFile(join(home,'.profile'),'utf8');
    expect(install().status).toBe(0);
    expect(await readFile(join(home,'.profile'),'utf8')).toBe(profile);
    expect(spawnSync('sh',['-c','. "$HOME/.profile"; command -v claude-bridge'],{encoding:'utf8',env:{HOME:home,PATH:'/usr/bin:/bin'}}).stdout.trim()).toBe(command);
    expect(spawnSync(command,['--help'],{encoding:'utf8'}).stdout).toContain('service install');
    await writeFile(join(release,'cli.ts'),'tampered');
    const bad = install();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('checksum mismatch');
    await writeFile(join(release,'SHA256SUMS'), (await sums()).split('\n')[0] + '\n');
    expect(install().stderr).toContain('does not list cli.ts');
  } finally { await rm(release,{recursive:true,force:true}); await rm(home,{recursive:true,force:true}); }
});
test('dependency installation needs terminal consent; preview and piped yes install nothing', async () => {
  const dir = await temp(), script = join(import.meta.dir,'docs/install.sh');
  try {
    await writeFile(join(dir,'uname'),'#!/bin/sh\necho Darwin\n',{mode:0o755});
    await writeFile(join(dir,'brew'),'#!/bin/sh\necho UNEXPECTED_INSTALL >&2; exit 1\n',{mode:0o755});
    const run = async (...args: string[]) => {
      const p = Bun.spawn(['/bin/sh',script,...args],{detached:true,stdin:new Blob(['yes\n']),stdout:'pipe',stderr:'pipe',env:{HOME:dir,PATH:dir}});
      return {status:await p.exited, stdout:await new Response(p.stdout).text(), stderr:await new Response(p.stderr).text()};
    };
    const dry = await run('--dry-run');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('brew install --cask claude-code');
    const unattended = await run();
    expect(unattended.status).toBe(1);
    expect(unattended.stderr).toContain('No terminal');
    expect(unattended.stderr).not.toContain('UNEXPECTED_INSTALL');
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test('a named bridge gets its own user, unit, settings and container', async () => {
  const unit = systemdUnit({dir:'/opt/claude-bridge',cli:'/usr/local/bin/claude',inst:instance('b')});
  expect(unit).toContain('User=claude-bridge-b\nWorkingDirectory=/var/lib/claude-bridge-b/work\nEnvironment=HOME=/var/lib/claude-bridge-b');
  expect(unit).toContain('EnvironmentFile=/opt/claude-bridge/instances/b/bridge.env');
  expect(unit).toContain('ExecStart=/opt/claude-bridge/bun /opt/claude-bridge/bridge.ts');
  expect(dockerFiles({host:'127.0.0.1',port:'8788',id:'claude-bridge-b'})['compose.yaml']).toContain('name: claude-bridge-b\n');
  const linux = await cli(['service','install','--dry-run','--instance','b','--port','8788','--cli','/usr/local/bin/claude'],'linux');
  expect(linux.code).toBe(0);
  expect(linux.out).toContain('write /etc/systemd/system/claude-bridge-b.service');
  expect(linux.out).toContain('write /opt/claude-bridge/instances/b/bridge.conf');
  expect(linux.out).toContain('run   systemctl restart claude-bridge-b');
  expect(linux.out).not.toMatch(/systemctl (enable|restart) claude-bridge$/m);
  expect((await cli(['service','install','--dry-run','--instance','b','--cli','/opt/homebrew/bin/claude'],'darwin')).code).toBe(1);
  for (const bad of ['B','a b','x'.repeat(33)]) expect((await cli(['status','--instance',bad])).code).toBe(1);
  expect((await cli(['status','--instance','-x'])).code).toBe(2);
});
test('instances of both runtimes are found side by side, and a taken port is refused', async () => {
  const root = await temp(), base = join(root,'claude-bridge');
  process.env.XDG_CONFIG_HOME = root;
  try {
    // `true` stands in for the CLI, so status asks no real one for a login.
    await mkdir(base,{recursive:true});
    await writeFile(join(base,'config.json'),JSON.stringify({defaults:{cli:'true'},instances:{default:{port:8787},b:{port:8788,runtime:'docker'}}}));
    for (const [n, port] of [['default','8787'],['b','8788']]) {
      await mkdir(join(base,n),{recursive:true});
      await writeFile(join(base,n,'bridge.env'),`BRIDGE_SECRET=key-${port}\n`);
    }
    expect((await cli(['key','show','--instance','b'])).out).toBe('key-8788');
    expect((await cli(['key','show'])).out).toBe('key-8787');
    const listed = await cli(['status']);
    expect(listed.out).toContain('[claude-bridge-default]\nservice:  local'); expect(listed.out).toContain('[claude-bridge-b]\nservice:  docker');
    expect((await cli(['key','show','--instance','c'])).out).toContain('Installed: --instance b, --instance default');
    const clash = await cli(['serve','--dry-run','--instance','c','--port','8788']);
    expect(clash.code).toBe(1); expect(clash.out).toContain('already used by claude-bridge-b');
    // A new instance with no --port takes the first one nobody claims.
    expect((await cli(['serve','--dry-run','--instance','c'])).out).toContain('"port": 8789');
    // The saved runtime stands until another is given.
    expect((await cli(['serve','--dry-run','--instance','b'])).out).toContain('compose.yaml up');
    expect((await cli(['serve','--dry-run','--instance','b','--runtime','local'])).out).toContain('run   bun bridge.ts on http://127.0.0.1:8788');
  } finally { process.env.XDG_CONFIG_HOME = noConfig; await rm(root,{recursive:true,force:true}); }
});
test('two serve instances run side by side, and stopping one leaves the other serving', async () => {
  const home = await temp(), repo = dirname(import.meta.path);
  // --cli takes no spaces, so the fixture is reached through a one-line wrapper.
  const fake = join(home,'fake-claude');
  await writeFile(fake,`#!/bin/sh\nexec "${process.execPath}" "${repo}/fixtures/fake-cli.ts" "$@"\n`,{mode:0o755});
  const base = 30000 + Math.floor(Math.random()*20000), ports = {a:String(base), b:String(base+1)};
  const env = {...process.env, HOME:home, XDG_CONFIG_HOME:join(home,'.config')};
  const serve = (name: 'a'|'b') => Bun.spawn([process.execPath, join(repo,'cli.ts'),'serve','--instance',name,'--port',ports[name],'--cli',fake],{env,stdout:'pipe',stderr:'pipe'});
  const health = (p: string) => fetch(`http://127.0.0.1:${p}/health`).then(r => r.text(), () => 'down');
  const until = async (p: string, want: string) => { for (let i = 0; i < 100; i++) { if (await health(p) === want) return true; await Bun.sleep(50); } return false; };
  const a = serve('a'), b = serve('b');
  try {
    expect(await until(ports.a,'ok')).toBe(true);
    expect(await until(ports.b,'ok')).toBe(true);
    const dir = (n: string) => join(home,'.config/claude-bridge',n);
    const key = async (n: string) => parseEnv(await readFile(join(dir(n),'bridge.env'),'utf8')).BRIDGE_SECRET;
    expect(await key('a')).not.toBe(await key('b'));
    // One shared config holds the settings, and no key.
    const saved = await readFile(join(home,'.config/claude-bridge/config.json'),'utf8');
    expect(JSON.parse(saved).instances).toEqual({a:{port:Number(ports.a),cli:fake},b:{port:Number(ports.b),cli:fake}});
    expect(saved).not.toContain(await key('a'));
    const turn = async (p: string, k: string) => (await fetch(`http://127.0.0.1:${p}/v1/messages`,{method:'POST',headers:{'x-api-key':k},
      body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content:'hello'}]})})).status;
    expect(await turn(ports.a, await key('a'))).toBe(200);
    expect(await turn(ports.b, await key('a'))).toBe(401);
    // A third instance may not take a port another one already holds.
    const clash = Bun.spawnSync([process.execPath, join(repo,'cli.ts'),'serve','--instance','c','--port',ports.a,'--cli',fake,'--dry-run'],{env});
    expect(clash.exitCode).toBe(1); expect(clash.stderr.toString()).toContain('already used by claude-bridge-a');
    a.kill('SIGTERM'); await a.exited;
    expect(await until(ports.a,'down')).toBe(true);
    expect(await health(ports.b)).toBe('ok');
    expect(await turn(ports.b, await key('b'))).toBe(200);
  } finally { a.kill(); b.kill(); await Promise.all([a.exited,b.exited]); await rm(home,{recursive:true,force:true}); }
}, 20000);
test('auth signs an instance in to its own login folder and never prints the email', async () => {
  const home = await temp(), old = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = join(home,'.config');
  const fake = join(home,'claude');
  await writeFile(fake,`#!/bin/sh\necho "$* $CLAUDE_CONFIG_DIR" >> "${home}/calls"\necho '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"secret@example.com"}' >&2\n[ "$2" = status ] && echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"secret@example.com"}'\nexit 0\n`,{mode:0o755});
  try {
    const login = join(home,'.config/claude-bridge/b/login');
    expect((await cli(['auth','--instance','b','--cli',fake])).code).toBe(0);
    const st = await cli(['auth','status','--instance','b','--cli',fake]);
    expect(st.code).toBe(0);
    expect(st.out).toContain('claude-bridge-b: logged in (claude.ai, max)');
    expect(st.out).not.toContain('secret@');
    expect(await readFile(join(home,'calls'),'utf8')).toBe(`auth login --claudeai ${login}\nauth status ${login}\n`);
    // A login is only a login: no port is claimed and no key is made.
    expect(await readdir(join(home,'.config/claude-bridge'))).toEqual(['b']);
    expect(await readdir(join(home,'.config/claude-bridge/b'))).toEqual(['login']);
    // So a service can take the name, and takes the login with it. An instance an earlier CLI
    // registered at login keeps its key and port the same way.
    const fresh = await cli(['service','install','--dry-run','--instance','b','--cli','/usr/local/bin/claude'],'linux');
    expect(fresh.code).toBe(0);
    expect(fresh.out).toContain(`run   mv ${login} /var/lib/claude-bridge-b/login`);
    expect(fresh.out).toContain('Environment=CLAUDE_CONFIG_DIR=/var/lib/claude-bridge-b/login\n');
    await writeFile(join(home,'.config/claude-bridge/config.json'),JSON.stringify({instances:{b:{port:8799}}}));
    await writeFile(join(home,'.config/claude-bridge/b/bridge.env'),'BRIDGE_SECRET=kept\n');
    const old = await cli(['service','install','--dry-run','--instance','b','--cli','/usr/local/bin/claude'],'linux');
    expect(old.code).toBe(0);
    expect(old.out).toContain('BRIDGE_PORT=8799');
    expect(old.out).toContain('write /opt/claude-bridge/instances/b/bridge.env (mode 600)');
    expect(old.out).toContain('"instances": {}');
    expect(old.out).not.toContain('kept');
    expect((await cli(['auth','nope'])).code).toBe(1);
  } finally { process.env.HOME = old; process.env.XDG_CONFIG_HOME = oldXdg; await rm(home,{recursive:true,force:true}); }
});
test('a Docker install from the earlier layout is still reached through --dir', async () => {
  const dir = await temp();
  try {
    await writeFile(join(dir,'compose.yaml'),'');
    await writeFile(join(dir,'bridge.conf'),'BRIDGE_HOST=127.0.0.1\nBRIDGE_PORT=18787\n');
    await writeFile(join(dir,'bridge.env'),'BRIDGE_SECRET=old-key\n');
    expect((await cli(['key','show','--instance','mm-lab-a','--dir',dir])).out).toBe('old-key');
    expect((await cli(['key','show','--dir',dir])).out).toBe('old-key');
    expect((await cli(['status','--instance','mm-lab-a','--dir',dir])).out).toContain('endpoint: http://127.0.0.1:18787');
    // Its login is in the container's volume, so sign-in goes into the running container.
    const auth = await cli(['auth','--dry-run','--instance','mm-lab-a','--dir',dir]);
    expect(auth.out).toBe('run   docker exec -it claude-bridge-mm-lab-a claude auth login --claudeai');
    expect((await readdir(dir)).sort()).toEqual(['bridge.conf','bridge.env','compose.yaml']);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test('ports are whole numbers from 1 to 65535 and claimed by value, before an install writes anything', async () => {
  const root = await temp(), base = join(root,'claude-bridge');
  process.env.XDG_CONFIG_HOME = root;
  try {
    await mkdir(base,{recursive:true});
    await writeFile(join(base,'config.json'),JSON.stringify({instances:{b:{port:8788}}}));
    for (const port of ['0','65536','99999','8788','08788'])
      expect((await cli(['serve','--dry-run','--instance','c','--port',port])).code).toBe(1);
    expect((await cli(['serve','--dry-run','--instance','c','--port','08789'])).out).toContain('"port": 8789');
    for (const port of ['08788','0']) {
      const refused = await cli(['service','install','--dry-run','--instance','c','--port',port,'--cli','/usr/local/bin/claude'],'linux');
      expect(refused.code).toBe(1);
      // Refused before the user, the shared files or the command link are touched.
      expect(refused.out).not.toMatch(/^(run|write|copy) /m);
    }
  } finally { process.env.XDG_CONFIG_HOME = noConfig; await rm(root,{recursive:true,force:true}); }
});
test('one name is one bridge: a name a service holds is refused, and a doubled name is not guessed at', async () => {
  const home = await temp(), old = process.env.HOME;
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = join(home,'.config');
  try {
    // The launchd agent is the unnamed service, which shares the name "default".
    await mkdir(join(home,'Library/LaunchAgents'),{recursive:true});
    await writeFile(join(home,'Library/LaunchAgents/claude-bridge.plist'),'');
    const taken = await cli(['serve','--dry-run'],'darwin');
    expect(taken.code).toBe(1); expect(taken.out).toContain('"default" is already the launchd bridge');
    expect((await cli(['serve','--dry-run','--instance','b'],'darwin')).code).toBe(0);
    await mkdir(join(home,'.config/claude-bridge/default'),{recursive:true});
    await writeFile(join(home,'.config/claude-bridge/config.json'),JSON.stringify({instances:{default:{port:8787}}}));
    await writeFile(join(home,'.config/claude-bridge/default/bridge.env'),'BRIDGE_SECRET=k\n');
    for (const args of [['key','show'],['auth','status'],['ai-gateway','litellm']]) {
      const both = await cli(args,'darwin');
      expect(both.code).toBe(1); expect(both.out).toContain('names more than one bridge');
    }
    const service = await cli(['service','install','--dry-run','--cli','/opt/homebrew/bin/claude','--dir',join(home,'elsewhere')],'darwin');
    expect(service.code).toBe(1);
  } finally { process.env.HOME = old; process.env.XDG_CONFIG_HOME = noConfig; await rm(home,{recursive:true,force:true}); }
});
test('a start that fails saves nothing, and a served instance refuses a second start', async () => {
  const home = await temp(), repo = dirname(import.meta.path);
  const fake = join(home,'fake-claude');
  await writeFile(fake,`#!/bin/sh\nexec "${process.execPath}" "${repo}/fixtures/fake-cli.ts" "$@"\n`,{mode:0o755});
  const env = {...process.env, HOME:home, XDG_CONFIG_HOME:join(home,'.config')};
  const serve = (...args: string[]) => Bun.spawn([process.execPath, join(repo,'cli.ts'),'serve','--cli',fake,...args],{env,stdout:'pipe',stderr:'pipe'});
  const saved = async () => JSON.parse(await readFile(join(home,'.config/claude-bridge/config.json'),'utf8').catch(() => '{}')).instances ?? {};
  const health = (p: number) => fetch(`http://127.0.0.1:${p}/health`).then(r => r.text(), () => 'down');
  // Something else holds this port, and answers /health like a bridge would.
  const other = createServer((_, res) => res.end('ok')); other.listen(0,'127.0.0.1'); await once(other,'listening');
  const held = (other.address() as {port:number}).port, port = 30000 + Math.floor(Math.random()*20000);
  const a = serve('--instance','a','--port',String(port));
  try {
    const failed = serve('--instance','z','--port',String(held));
    expect(await failed.exited).not.toBe(0);
    expect(await new Response(failed.stdout).text()).not.toContain('serving on');
    expect(await saved()).not.toHaveProperty('z');
    for (let i = 0; i < 100 && !(await saved()).a; i++) await Bun.sleep(50);
    expect(await saved()).toEqual({a:{port,cli:fake}});
    // A second start, here onto the held port, must leave the first one where status finds it.
    const second = serve('--instance','a','--port',String(held));
    expect(await second.exited).toBe(1);
    expect(await new Response(second.stderr).text()).toContain('already being served');
    // A login check changes no settings, whatever flags it is given.
    Bun.spawnSync([process.execPath, join(repo,'cli.ts'),'auth','status','--instance','a','--port',String(held)],{env});
    expect(await saved()).toEqual({a:{port,cli:fake}});
    expect(await health(port)).toBe('ok');
    a.kill('SIGTERM'); await a.exited;
    expect(await readdir(join(home,'.config/claude-bridge/a'))).not.toContain('serve.pid');
  } finally { a.kill(); await a.exited; other.close(); other.closeAllConnections(); await rm(home,{recursive:true,force:true}); }
}, 20000);
test('deployment.sh passes against a bridge without putting the key in an argument', async () => {
  const repo = dirname(import.meta.path), script = join(repo,'tests/deployment.sh');
  expect(await readFile(script,'utf8')).not.toMatch(/-H "x-api-key/);
  const s = bridge('test',['true']); s.listen(0,'127.0.0.1'); await once(s,'listening');
  try {
    const run = Bun.spawn(['sh',script,'127.0.0.1',String((s.address() as {port:number}).port)],{env:{PATH:process.env.PATH,BRIDGE_SECRET:'test'},stdout:'pipe',stderr:'pipe'});
    const out = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    expect(out).toContain('wrong key'); expect(out).toContain('missing max_tokens'); expect(out).toContain('all checks passed');
  } finally { s.close(); s.closeAllConnections(); }
});
