#!/usr/bin/env bun
// Companion to bridge.ts: installs it as a service or a container, reports on it, and prepares a
// gateway to call it. It only ever starts bridge.ts; the bridge does not depend on this file.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { MODELS, accounts, type Account } from './bridge';
export { MODELS };

const NAME = 'claude-bridge';
// Stamped into every install, so "status" can tell a running bridge's code from this CLI's.
// Kept equal to package.json by a test; bump both together.
export const VERSION = '0.1.0';
function revision(): string {
  const stamped = '__BRIDGE_REVISION__';
  if (!stamped.startsWith('__')) return stamped;
  if (!existsSync(join(import.meta.dir, '.git'))) return 'unknown';
  const git = spawnSync('git', ['describe', '--always', '--abbrev=12', '--match', '', '--dirty'], {cwd: import.meta.dir, encoding: 'utf8'});
  return git.status === 0 ? git.stdout.trim() : 'unknown';
}
const buildVersion = () => `${VERSION}+${revision()}`;
// A system service lives under /opt and runs as its own user; a launchd agent or a container
// belongs to the person who installed it.
const SYSTEM_DIR = `/opt/${NAME}`, UNITS = '/etc/systemd/system';
const home = () => process.env.HOME || homedir();
const userDir = () => join(home(), '.local/share', NAME);
// Instances share one config.json holding no secrets, plus a directory per instance with its key
// (bridge.env), its Claude login (login/) and the empty directory its CLI runs in (work/). The
// runtime only decides how an instance is run: as a local process, or in a container that mounts
// the same login/ directory.
const configRoot = () => join(process.env.XDG_CONFIG_HOME || join(home(), '.config'), NAME);
export type ServeConfig = {defaults?: {host?: string, cli?: string}, instances?: Record<string, {port?: number, host?: string, cli?: string, runtime?: 'local' | 'docker'}>};
type Entry = NonNullable<ServeConfig['instances']>[string];
function readServeConfig(): ServeConfig {
  const path = join(configRoot(), 'config.json');
  if (!existsSync(path)) return {};
  // A broken file is reported, never treated as empty: saving over it would drop every instance.
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Problem(`${path} is not valid JSON; fix or remove it.`); }
}
// One bridge per Claude account. The unnamed instance keeps the original names and paths, so an
// existing install is the default one; a named instance gets its own user, unit, settings and
// container. Bun, bridge.ts and cli.ts in SYSTEM_DIR are shared by all of them.
export type Instance = {name?: string, id: string, home: string, conf: string};
const INSTANCE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export function instance(name?: string): Instance {
  const id = name ? `${NAME}-${name}` : NAME;
  return {name, id, home: `/var/lib/${id}`, conf: name ? `${SYSTEM_DIR}/instances/${name}` : SYSTEM_DIR};
}
const plistPath = () => join(home(), 'Library/LaunchAgents', `${NAME}.plist`);
const USAGE = `usage: ${NAME} <command> [--instance <id>]

  version                   print CLI version and source commit (also --version)
  serve                     run an instance in this terminal: --runtime local (default) or docker
  auth [login|logout|status]  sign an instance in to its own Claude account (default: login)
  status                    state, endpoint health and login of every instance
  usage [-n <lines>]        requests and tokens per model, read back from each instance's log
                            --live adds each account's quota, asked of Anthropic as /usage does
                            --format json for machine-readable output
  serve-metrics             follow every bridge's log and serve Prometheus metrics on /metrics
                            --host <addr> (default 127.0.0.1)  --port <n> (default 9464)
  openapi --json            print the bridge's HTTP API as an OpenAPI 3.1 document
  logs [-f] [-n <lines>]    logs of a service or a container
  key show | rotate         print the bridge key, or replace it
  service install           install and start as a systemd service (Linux, as root)
                            or a launchd agent (macOS, as yourself)
  ai-gateway <gateway>      configure a gateway to use the bridge; gateways: litellm

instances:         --instance <id>   one bridge per Claude account, each with its own key, port and
                                     login in ~/.config/claude-bridge/<id>/ (default id: "default")
serve options:     --runtime local|docker  --port <n>  --host <addr>  --cli <path to claude>
                   --detach (docker: run in the background)
                   saved in ~/.config/claude-bridge/config.json once the instance has started
install options:   --host <addr>  --port <n>  --cli <path to claude>  --dir <install dir>
gateway options:   --api-base <bridge url>  --models <a,b>   (asked for when not given)
  litellm:         --prefix <alias prefix>  --access-group <name>  --apply  --litellm-url <url>  --yes
                   keys are read from LITELLM_MASTER_KEY and BRIDGE_SECRET, or asked for
any command:       --dry-run   print what would be written and run, and change nothing`;

type Kind = 'systemd' | 'launchd' | 'docker' | 'local';
type Install = {kind: Kind, dir: string, inst: Instance, legacy?: boolean};
type Flags = Record<string, string | boolean | undefined>;
class Problem extends Error {}

export const parseEnv = (text: string): Record<string,string> => Object.fromEntries(text.split('\n').map(l => l.trim())
  .filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

export type ModelUsage = {requests: number, errors: number, in_tokens: number, out_tokens: number, cache_read: number, cache_write: number, utilization?: number};
// Adds up the bridge's own one-JSON-line-per-request stdout; any other line (a warning, a
// container notice, a CLI stderr line) is not a request and is skipped.
export function usageSummary(logText: string): {requests: number, errors: number, models: Record<string, ModelUsage>} {
  const models: Record<string, ModelUsage> = {};
  let requests = 0, errors = 0;
  for (const line of logText.split('\n')) {
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row?.model !== 'string' || typeof row.status !== 'number') continue;
    const m = models[row.model] ??= {requests: 0, errors: 0, in_tokens: 0, out_tokens: 0, cache_read: 0, cache_write: 0};
    m.requests++; requests++;
    if (row.status >= 400 || row.error) { m.errors++; errors++; }
    for (const k of ['in_tokens', 'out_tokens', 'cache_read', 'cache_write'] as const) m[k] += Number(row[k]) || 0;
    // A percentage of the account's session limit, kept from the last request that carried one.
    if (typeof row.utilization === 'number') m.utilization = row.utilization;
  }
  return {requests, errors, models};
}
export function usageText(name: string, s: ReturnType<typeof usageSummary>, lines: string): string {
  const models = Object.entries(s.models).sort((a, b) => b[1].requests - a[1].requests);
  const quota = models.flatMap(([id, m]) => m.utilization === undefined ? [] : [`${id}: ${m.utilization}%`]);
  const rows = [['Model', 'Requests', 'Failed', 'Input', 'Output', 'Cache read', 'Cache write'],
    ...models.map(([id, m]) => [id, ...[m.requests, m.errors, m.in_tokens, m.out_tokens, m.cache_read, m.cache_write].map(v => v.toLocaleString('en-US'))])];
  const widths = rows[0].map((_, i) => rows.reduce((w, row) => Math.max(w, row[i].length), 0));
  return [`Instance: ${name}`, `Account quota (last observed, not live): ${quota.join('; ') || 'not reported'}`,
    `Bridge traffic: ${s.requests} requests, ${s.errors} failed (last ${lines} log lines)`,
    ...rows.map(row => row.map((v, i) => i ? v.padStart(widths[i]) : v.padEnd(widths[i])).join('  ')),
    'Tokens are reported totals only; older requests may have no token counts.'].join('\n');
}
// Prometheus families, in output order. Series are kept per family as `name{labels}` → value.
const FAMILIES: Record<string, [string, string]> = {
  claude_bridge_up: ['gauge', '1 when the bridge answers /health at scrape time'],
  claude_bridge_requests_total: ['counter', 'Turns answered, by HTTP status'],
  claude_bridge_failed_requests_total: ['counter', 'Turns that failed: status >= 400, or an error after a 200 stream started'],
  claude_bridge_tokens_total: ['counter', 'Tokens the CLI reported'],
  claude_bridge_request_duration_seconds: ['histogram', 'Whole turn duration'],
  claude_bridge_first_text_seconds: ['histogram', 'Time to the first text of a turn'],
  claude_bridge_quota_utilization_percent: ['gauge', 'Last observed session quota utilization of an account'],
  claude_bridge_quota_notices_total: ['counter', 'Quota warnings the CLI passed on'],
};
const BUCKETS = [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600];
export type Metrics = Map<string, Map<string, number>>;
const labelText = (l: Record<string, string>) => `{${Object.entries(l).map(([k, v]) => `${k}="${v.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`).join(',')}}`;
function add(m: Metrics, family: string, l: Record<string, string>, v = 1, series = family, set = false) {
  const f = m.get(family) ?? m.set(family, new Map()).get(family)!, k = series + labelText(l);
  f.set(k, set ? v : (f.get(k) ?? 0) + v);
}
function observe(m: Metrics, family: string, l: Record<string, string>, seconds: number) {
  for (const le of [...BUCKETS.map(String), '+Inf']) add(m, family, {...l, le}, le === '+Inf' || seconds <= Number(le) ? 1 : 0, `${family}_bucket`);
  add(m, family, l, seconds, `${family}_sum`); add(m, family, l, 1, `${family}_count`);
}
// One line of a bridge's log, read the way usageSummary reads it; anything else is skipped.
export function recordLine(m: Metrics, instance: string, line: string) {
  let row: any;
  try { row = JSON.parse(line); } catch { return; }
  if (typeof row?.quota_notice === 'string') add(m, 'claude_bridge_quota_notices_total', {instance, status: row.quota_notice});
  if (typeof row?.model !== 'string' || typeof row.status !== 'number') return;
  const l = {instance, model: row.model};
  add(m, 'claude_bridge_requests_total', {...l, status: String(row.status)});
  add(m, 'claude_bridge_failed_requests_total', l, row.status >= 400 || row.error ? 1 : 0);
  for (const [type, field] of [['in', 'in_tokens'], ['out', 'out_tokens'], ['cache_read', 'cache_read'], ['cache_write', 'cache_write']])
    if (typeof row[field] === 'number') add(m, 'claude_bridge_tokens_total', {...l, type}, row[field]);
  if (typeof row.ms === 'number') observe(m, 'claude_bridge_request_duration_seconds', l, row.ms / 1000);
  if (typeof row.first_text_ms === 'number') observe(m, 'claude_bridge_first_text_seconds', l, row.first_text_ms / 1000);
  if (typeof row.utilization === 'number') add(m, 'claude_bridge_quota_utilization_percent', {instance, account: typeof row.account === 'string' ? row.account : 'default'}, row.utilization, undefined, true);
}
export const metricsText = (m: Metrics) => Object.entries(FAMILIES).filter(([name]) => m.has(name))
  .flatMap(([name, [type, help]]) => [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...[...m.get(name)!].map(([k, v]) => `${k} ${v}`)]).join('\n') + '\n';
export type QuotaWindow = {utilization: number, resets_at?: string};
export type LiveQuota = {windows: Record<string, QuotaWindow>} | {error: string};
const USAGE_API = 'https://api.anthropic.com/api/oauth/usage';
// One account's quota from the endpoint Claude Code's own /usage reads. It is undocumented, so a
// changed reply reads as "unavailable", never as a crash. The token is never refreshed here:
// that would write the account's login, which belongs to the bridge's CLI.
export async function liveQuota(a: Account, home: string, url = USAGE_API): Promise<LiveQuota> {
  let token: string | undefined, expires = 0;
  try {
    if (a.token) token = readFileSync(a.token, 'utf8').trim();
    else {
      const o = JSON.parse(readFileSync(join(a.config ?? join(home, '.claude'), '.credentials.json'), 'utf8')).claudeAiOauth ?? {};
      token = typeof o.accessToken === 'string' ? o.accessToken : undefined;
      expires = Number(o.expiresAt) || 0;
    }
  } catch (err) {
    return {error: (err as NodeJS.ErrnoException)?.code === 'EACCES' ? 'login not readable (run as root or as the instance user)' : 'no login file'};
  }
  if (!token) return {error: 'no access token in the login'};
  if (expires && expires < Date.now()) return {error: 'access token expired; the bridge refreshes it on its next turn'};
  let r: Response;
  try { r = await fetch(url, {headers: {authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20'}, signal: AbortSignal.timeout(10_000)}); }
  catch { return {error: 'usage endpoint unreachable'}; }
  if (r.status === 401) return {error: 'access token refused; the bridge refreshes it on its next turn'};
  if (!r.ok) return {error: `usage endpoint answered HTTP ${r.status}`};
  let body: unknown;
  try { body = await r.json(); } catch { return {error: 'usage endpoint answered no JSON'}; }
  // Only the windows are kept: the same reply may carry account details.
  const windows: Record<string, QuotaWindow> = {};
  for (const [k, v] of Object.entries(body && typeof body === 'object' ? body : {})) {
    const w = v as {utilization?: unknown, resets_at?: unknown} | null;
    if (typeof w?.utilization === 'number') windows[k] = {utilization: w.utilization, ...(typeof w.resets_at === 'string' ? {resets_at: w.resets_at} : {})};
  }
  return Object.keys(windows).length ? {windows} : {error: 'usage endpoint reported no quota windows'};
}
const WINDOW_NAMES: Record<string, string> = {five_hour: 'session (5h)', seven_day: 'week', seven_day_opus: 'week Opus', seven_day_sonnet: 'week Sonnet'};
export function quotaText(live: Record<string, LiveQuota>): string {
  const when = (iso?: string) => {
    const d = new Date(iso ?? '');
    return Number.isNaN(d.getTime()) ? '' : ` resets ${d.toLocaleString('en-GB', {weekday: 'short', hour: '2-digit', minute: '2-digit'})}`;
  };
  return ['Account quota (live, from Anthropic):', ...Object.entries(live).map(([id, q]) => `  ${id}: ${'error' in q ? q.error
    : Object.entries(q.windows).map(([k, w]) => `${WINDOW_NAMES[k] ?? k} ${Math.round(w.utilization)}%${when(w.resets_at)}`).join(', ')}`)].join('\n');
}
const readEnv = (path: string) => { try { return parseEnv(readFileSync(path, 'utf8')); } catch { return {}; } };
// These files are read by systemd, by a shell and by Docker, which quote differently; values
// that need no quoting are the only ones all three agree on.
function plain(name: string, value: string) {
  if (!/^[A-Za-z0-9_@%+:,.\/\[\]-]+$/.test(value)) throw new Problem(`${name} may not contain spaces or quoting characters: ${value}`);
  return value;
}
// One spelling per port, so "08787" cannot slip past a claim on 8787.
// The bridge's HTTP surface as OpenAPI 3.1, kept by hand beside API.md; the internal /mcp/<uuid> route is left out.
export function openapiSpec() {
  const ids = Object.values(MODELS);
  const ref = (name: string) => ({$ref: `#/components/schemas/${name}`});
  const json = (schema: Record<string, unknown>) => ({'application/json': {schema}});
  const error = (description: string) => ({description, content: json(ref('Error'))});
  const errors = {400: error('Invalid request'), 401: error('Wrong or missing x-api-key'), 404: error('Unknown route or method'),
    413: error('Request too large'), 429: {...error('Bridge busy, or every account rate limited'), headers: {'retry-after': {schema: {type: 'integer'}}}},
    502: error('CLI failure, failed login, malformed or incomplete output'), 503: error('No usable Claude login'), 504: error('Turn timed out')};
  const block = {type: 'object', required: ['type'], properties: {type: {enum: ['text', 'image', 'document', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking']}}, additionalProperties: true};
  return {
    openapi: '3.1.0',
    info: {title: NAME, version: VERSION, description: 'Anthropic Messages endpoint backed by a Claude Code subscription login. See API.md.'},
    servers: [{url: 'http://127.0.0.1:8787'}],
    security: [{apiKey: []}],
    paths: {
      '/health': {get: {operationId: 'health', security: [], summary: 'Liveness only', responses: {200: {description: 'ok', content: {'text/plain': {schema: {const: 'ok'}}}}}}},
      '/v1/models': {get: {operationId: 'listModels', summary: 'Fixed model catalog, one page', responses: {200: {description: 'Models', content: json(ref('ModelList'))}, 401: errors[401]}}},
      '/v1/messages': {post: {operationId: 'createMessage', summary: 'One turn; the first complete message is the whole reply',
        requestBody: {required: true, content: json(ref('MessageRequest'))},
        responses: {200: {description: 'A message, or an SSE stream when stream is true', content: {...json(ref('Message')), 'text/event-stream': {schema: {type: 'string'}}}}, ...errors}}},
    },
    components: {
      securitySchemes: {apiKey: {type: 'apiKey', in: 'header', name: 'x-api-key'}},
      schemas: {
        Model: {type: 'object', required: ['type', 'id', 'display_name', 'created_at'], properties: {type: {const: 'model'}, id: {enum: ids}, display_name: {type: 'string'}, created_at: {type: 'string', format: 'date-time'}}},
        ModelList: {type: 'object', required: ['data', 'has_more'], properties: {data: {type: 'array', items: ref('Model')}, first_id: {type: ['string', 'null']}, last_id: {type: ['string', 'null']}, has_more: {const: false}}},
        ContentBlock: block,
        MessageRequest: {type: 'object', required: ['model', 'messages', 'max_tokens'], additionalProperties: false, properties: {
          model: {type: 'string', pattern: '^(claude-)?(opus|sonnet|haiku|fable)$|^claude-[a-z0-9.-]+$'},
          messages: {type: 'array', minItems: 1, items: {type: 'object', required: ['role', 'content'], properties: {role: {enum: ['user', 'assistant']}, content: {oneOf: [{type: 'string'}, {type: 'array', items: ref('ContentBlock')}]}}}},
          max_tokens: {type: 'integer', minimum: 1},
          system: {oneOf: [{type: 'string'}, {type: 'array', items: {type: 'object', required: ['type', 'text'], properties: {type: {const: 'text'}, text: {type: 'string'}}}}]},
          stream: {type: 'boolean'},
          thinking: {type: 'object', required: ['type'], properties: {type: {enum: ['enabled', 'disabled', 'adaptive']}, budget_tokens: {type: 'integer', minimum: 1}, display: {enum: ['summarized', 'omitted']}}},
          output_config: {type: 'object', required: ['effort'], additionalProperties: false, properties: {effort: {enum: ['low', 'medium', 'high', 'xhigh', 'max']}}},
          tools: {type: 'array', items: {type: 'object', required: ['name', 'input_schema'], properties: {type: {const: 'custom'}, name: {type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$'}, description: {type: 'string'}, input_schema: {type: 'object'}}}},
          tool_choice: {type: 'object', description: 'Only {"type":"none"} has an effect; anything else behaves as auto.'},
          ...Object.fromEntries(['temperature', 'top_p', 'top_k', 'stop_sequences', 'metadata'].map(k => [k, {description: 'Accepted and ignored'}])),
        }},
        Message: {type: 'object', required: ['id', 'type', 'role', 'content', 'model', 'usage'], properties: {
          id: {type: 'string'}, type: {const: 'message'}, role: {const: 'assistant'}, model: {type: 'string'},
          content: {type: 'array', items: ref('ContentBlock')}, stop_reason: {type: ['string', 'null']}, stop_sequence: {type: ['string', 'null']},
          usage: {type: 'object', properties: Object.fromEntries(['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].map(k => [k, {type: 'integer'}]))},
        }},
        Error: {type: 'object', required: ['type', 'error'], properties: {type: {const: 'error'}, error: {type: 'object', required: ['type', 'message'], properties: {
          type: {enum: ['invalid_request_error', 'authentication_error', 'not_found_error', 'request_too_large', 'rate_limit_error', 'api_error']}, message: {type: 'string'}}}}},
      },
    },
  };
}
function portOf(value: string) {
  const n = /^\d{1,5}$/.test(value) ? Number(value) : 0;
  if (n < 1 || n > 65535) throw new Problem(`--port must be a whole number from 1 to 65535: ${value}`);
  return String(n);
}
const bracket = (host: string) => host.includes(':') ? `[${host}]` : host;
// The health route needs no key and spends no quota.
const answers = (url: string) => fetch(`${url}/health`, {signal: AbortSignal.timeout(5000)}).then(async r => r.ok && await r.text() === 'ok', () => false);
// Where the bridge answers from this machine. A wildcard bind is reached over loopback.
export function endpoint(conf: Record<string,string>) {
  const host = conf.BRIDGE_HOST || '127.0.0.1';
  return `http://${bracket(host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host)}:${conf.BRIDGE_PORT || '8787'}`;
}

export function systemdUnit(o: {dir: string, cli: string, inst?: Instance, login?: boolean}) {
  const i = o.inst ?? instance();
  // Home directories are hidden from the service unless the CLI itself was installed in one.
  const inHome = /^\/(home|root|run\/user)\//.test(o.cli);
  return `[Unit]
Description=${i.id}: Anthropic Messages endpoint backed by a Claude Code login
After=network-online.target
Wants=network-online.target

[Service]
User=${i.id}
WorkingDirectory=${i.home}/work
Environment=HOME=${i.home}
${o.login ? `Environment=CLAUDE_CONFIG_DIR=${i.home}/login\n` : ''}Environment=PATH=${dirname(o.cli)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EnvironmentFile=${i.conf}/bridge.conf
EnvironmentFile=${i.conf}/bridge.env
ExecStart=${o.dir}/bun ${o.dir}/bridge.ts
Restart=on-failure
RestartSec=2
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=${i.home}
${inHome ? '' : 'ProtectHome=yes\n'}
[Install]
WantedBy=multi-user.target
`;
}
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// launchd has no environment file, so a shell reads both files and then becomes the bridge.
export function launchdPlist(o: {dir: string, bun: string, cli: string}) {
  const args = ['/bin/sh', '-c', 'set -a; . "$0/bridge.conf"; . "$0/bridge.env"; exec "$1" "$0/bridge.ts"', o.dir, o.bun];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${NAME}</string>
  <key>ProgramArguments</key><array>${args.map(a => `<string>${xml(a)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(o.dir)}/work</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(dirname(o.cli))}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xml(o.dir)}/bridge.log</string>
  <key>StandardErrorPath</key><string>${xml(o.dir)}/bridge.log</string>
</dict></plist>
`;
}
// The login is the instance's own login/ directory, mounted into the container, so both runtimes
// use the same one. The container runs as the user who owns that directory. The build context is
// bridge.ts alone, so no key or login can reach an image layer.
export function dockerFiles(o: {host: string, port: string, id?: string, user?: string}): Record<string,string> {
  const id = o.id ?? NAME;
  return {
    '.dockerignore': '*\n!bridge.ts\n',
    'Dockerfile': `FROM node:22-slim
# Pinned to versions the bridge was tested with: it depends on the CLI's flags and stream-json output.
ARG CLAUDE_CODE_VERSION=2.1.330
COPY --from=oven/bun:1.4.5 /usr/local/bin/bun /usr/local/bin/bun
RUN npm install -g @anthropic-ai/claude-code@\${CLAUDE_CODE_VERSION} && npm cache clean --force \\
 && mkdir /login /work && chown node:node /login && chmod 1777 /work
COPY bridge.ts /opt/${NAME}/bridge.ts
USER node
ENV HOME=/tmp CLAUDE_CONFIG_DIR=/login BRIDGE_HOST=0.0.0.0 BRIDGE_PORT=8787
WORKDIR /work
EXPOSE 8787
CMD ["bun", "/opt/${NAME}/bridge.ts"]
`,
    'compose.yaml': `name: ${id}
services:
  bridge:
    build: .
    image: ${id}:local
    container_name: ${id}
${o.user ? `    user: "${o.user}"\n` : ''}    # Reaps what the bridge's group kill leaves behind.
    init: true
    restart: unless-stopped
    env_file: bridge.env
    ports: ["${bracket(o.host)}:${o.port}:8787"]
    volumes: ["./login:/login"]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    healthcheck:
      test: ["CMD", "bun", "-e", "fetch('http://127.0.0.1:8787/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 30s
      timeout: 5s
`,
  };
}
export function litellmModels(o: {apiBase: string, prefix: string, models: string[], key: string, accessGroup?: string}) {
  return o.models.map(alias => {
    if (!MODELS[alias]) throw new Problem(`Unknown model ${alias}; choose from ${Object.keys(MODELS).join(', ')}`);
    return {
      model_name: `${o.prefix}/${alias}`,
      // A model id LiteLLM knows, so it works out the supported parameters itself.
      litellm_params: {model: `anthropic/${MODELS[alias]}`, api_base: o.apiBase, api_key: o.key},
      // Anthropic's published capabilities; LiteLLM's own table has been stale for the newest models.
      model_info: {mode: 'chat', supports_vision: true, max_input_tokens: 1_000_000, max_output_tokens: 128_000, max_tokens: 128_000, ...(o.accessGroup ? {access_groups: [o.accessGroup]} : {})},
    };
  });
}
export function litellmYaml(models: ReturnType<typeof litellmModels>) {
  const block = (o: Record<string, unknown>, pad: string) => Object.entries(o).map(([k, v]) => `${pad}${k}: ${Array.isArray(v) ? JSON.stringify(v) : v}\n`).join('');
  return 'model_list:\n' + models.map(m => `  - model_name: ${m.model_name}\n    litellm_params:\n${block(m.litellm_params, '      ')}    model_info:\n${block(m.model_info, '      ')}`).join('');
}

// What a gateway integration gets: the answers every gateway needs, and the means to ask for more.
type BridgeFacts = {apiBase: string, models: string[], key: () => Promise<string | undefined>};
type GatewayIO = {
  say: (line?: string) => void, dry: boolean, apply: boolean, flag: (name: string) => string | undefined,
  prompt: (flag: string, question: string, fallback: string) => Promise<string>,
  secret: (env: string, question: string) => Promise<string | undefined>,
  confirm: (question: string) => Promise<boolean>,
};
type Gateway = (bridge: BridgeFacts, io: GatewayIO) => Promise<number>;
const FABLE_NOTE = 'Fable can bill paid usage credits on some plans, and a headless CLI spends them without asking.';

const litellm: Gateway = async (bridge, io) => {
  const prefix = await io.prompt('prefix', 'Alias prefix for the models', NAME);
  const accessGroup = await io.prompt('access-group', 'Access group that may use them', '') || undefined;
  // Both land unquoted in YAML and in model names.
  for (const [flag, v] of [['--prefix', prefix], ['--access-group', accessGroup]])
    if (v && !/^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/.test(v)) throw new Problem(`${flag} may hold only letters, digits and _ . / -: ${v}`);
  const fable = bridge.models.includes('fable5.2');
  if (!io.apply) {
    io.say(`# Add to LiteLLM's config.yaml and set BRIDGE_SECRET in LiteLLM's environment to the bridge key\n# (${NAME} key show). With database-backed models, rerun with --apply instead.${fable ? `\n# ${FABLE_NOTE}` : ''}`);
    io.say(litellmYaml(litellmModels({...bridge, prefix, accessGroup, key: 'os.environ/BRIDGE_SECRET'})));
    return 0;
  }
  const base = (await io.prompt('litellm-url', 'LiteLLM address', 'http://127.0.0.1:4000')).replace(/\/+$/, '');
  const master = await io.secret('LITELLM_MASTER_KEY', 'LiteLLM master key'), key = await bridge.key();
  if (!master || !key) throw new Problem('--apply needs LITELLM_MASTER_KEY, and BRIDGE_SECRET when the bridge key file is not readable here.');
  const wanted = litellmModels({...bridge, prefix, accessGroup, key});
  const headers = {authorization: `Bearer ${master}`, 'content-type': 'application/json'};
  const listed = await fetch(`${base}/model/info`, {headers, signal: AbortSignal.timeout(15_000)}).catch(() => undefined);
  const body = listed ? await listed.text() : '';
  // A proxy with no models yet answers 500 "Model List not loaded" rather than an empty list.
  const empty = listed?.status === 500 && body.includes('Model List not loaded');
  if (!listed?.ok && !empty) throw new Problem(`Could not list LiteLLM's models at ${base}/model/info (${listed ? `HTTP ${listed.status}` : 'no answer'}). Nothing was changed.`);
  // LiteLLM balances across the deployments under one name. Another bridge (another account) is
  // added beside an existing one on purpose; the same bridge again would only double its weight.
  const deployment = (name: string, base: unknown) => `${name} ${String(base ?? '').replace(/\/+$/, '')}`;
  let rows: any[] = [];
  try { rows = empty ? [] : JSON.parse(body).data ?? []; }
  catch { throw new Problem(`LiteLLM's ${base}/model/info did not answer with JSON. Nothing was changed.`); }
  const existing = new Set(rows.map((m: any) => deployment(m.model_name, m.litellm_params?.api_base)));
  const has = (m: (typeof wanted)[number]) => existing.has(deployment(m.model_name, m.litellm_params.api_base));
  const missing = wanted.filter(m => !has(m));
  for (const m of wanted) io.say(`${has(m) ? 'exists' : 'add   '}  ${m.model_name} → ${m.litellm_params.model} at ${bridge.apiBase}${accessGroup ? ` (access group ${accessGroup})` : ''}`);
  if (fable) io.say(`Note: ${FABLE_NOTE}`);
  if (!missing.length || io.dry) return 0;
  if (!await io.confirm(`Add ${missing.length} model(s) to LiteLLM at ${base}?`)) throw new Problem('Nothing was changed. Pass --yes to apply without a terminal.');
  for (const m of missing) {
    const r = await fetch(`${base}/model/new`, {method: 'POST', headers, body: JSON.stringify(m), signal: AbortSignal.timeout(15_000)});
    if (!r.ok) throw new Problem(`LiteLLM refused ${m.model_name}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    io.say(`added   ${m.model_name}`);
  }
  io.say('Done. Check that the intended client keys, and only those, can see the new models.');
  return 0;
};
// Another gateway is one more function here; the command line and the shared questions stay as they are.
const GATEWAYS: Record<string, Gateway> = {litellm};

export async function main(argv: string[], platform: string = process.platform): Promise<number> {
  let parsed;
  // A bad flag is the user's mistake, not a crash: one line, not a stack trace.
  try { parsed = parseArgs({args: argv, allowPositionals: true, options: {
    version: {type: 'boolean'}, follow: {type: 'boolean', short: 'f'}, lines: {type: 'string', short: 'n'}, help: {type: 'boolean', short: 'h'},
    host: {type: 'string'}, port: {type: 'string'}, cli: {type: 'string'}, dir: {type: 'string'}, 'dry-run': {type: 'boolean'},
    'api-base': {type: 'string'}, prefix: {type: 'string'}, models: {type: 'string'}, 'access-group': {type: 'string'},
    apply: {type: 'boolean'}, 'litellm-url': {type: 'string'}, yes: {type: 'boolean'}, instance: {type: 'string'}, runtime: {type: 'string'}, detach: {type: 'boolean', short: 'd'},
    format: {type: 'string'}, json: {type: 'boolean'}, live: {type: 'boolean'},
  }}); } catch (err) { console.error(`${NAME}: ${err instanceof Error ? err.message.split('\n')[0] : err}`); return 2; }
  const {values, positionals} = parsed;
  const named = typeof values.instance === 'string' ? values.instance : undefined;
  if (named !== undefined && !INSTANCE_NAME.test(named)) { console.error(`${NAME}: --instance may hold lowercase letters, digits and -, up to 32: ${named}`); return 1; }
  const inst = instance(named);
  const flags: Flags = values, dry = flags['dry-run'] === true;
  const say = (line = '') => console.log(line);
  const text = (name: string) => typeof flags[name] === 'string' ? flags[name] as string : undefined;

  // Every change goes through these two, which is what makes --dry-run complete.
  const put = (path: string, content: string | Uint8Array, mode = 0o644, secret = false) => {
    if (dry) {
      say(`write ${path} (mode ${mode.toString(8)})`);
      if (typeof content === 'string' && !secret) say(content.replace(/^(?=.)/gm, '    '));
      return;
    }
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, content, {mode}); chmodSync(path, mode);
  };
  const run = (cmd: string[], mayFail = false, env?: NodeJS.ProcessEnv) => {
    if (dry) { say(`run   ${env?.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR} ` : ''}${cmd.join(' ')}`); return; }
    const done = spawnSync(cmd[0], cmd.slice(1), {stdio: 'inherit', env});
    if (!mayFail && done.status !== 0) throw new Problem(`${cmd.join(' ')} failed${done.error ? `: ${done.error.message}` : ` (exit ${done.status})`}`);
  };
  // Read-only questions to the system; these run in a dry run too.
  const ask = (cmd: string[], env?: NodeJS.ProcessEnv) => {
    const done = spawnSync(cmd[0], cmd.slice(1), {encoding: 'utf8', timeout: 20_000, env});
    return {ok: done.status === 0, out: `${done.stdout ?? ''}`.trim()};
  };
  const uid = process.getuid?.() ?? 0;

  const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
  // Every bridge installed here, the platform's own services first.
  const installs = (): Install[] => {
    const found: Install[] = [];
    if (platform === 'linux') for (const f of list(UNITS).sort()) {
      const m = f.match(new RegExp(`^${NAME}(?:-([a-z0-9][a-z0-9-]{0,31}))?\\.service$`));
      if (m) { const i = instance(m[1]); found.push({kind: 'systemd', dir: i.conf, inst: i}); }
    }
    if (platform === 'darwin' && existsSync(plistPath())) found.push({kind: 'launchd', dir: text('dir') ?? userDir(), inst: instance()});
    // A Docker install made by the earlier `docker install` is still reachable through --dir: its
    // container is named after --instance and its login is in a named volume.
    const old = text('dir');
    if (old && existsSync(join(old, 'compose.yaml'))) found.push({kind: 'docker', dir: old, inst, legacy: true});
    const saved = readServeConfig().instances ?? {};
    for (const n of Object.keys(saved).sort())
      if (INSTANCE_NAME.test(n)) found.push({kind: saved[n].runtime === 'docker' ? 'docker' : 'local', dir: join(configRoot(), n), inst: instance(n)});
    return found;
  };
  // The bridge a command acts on: the one --instance picks, or the default one, which is unnamed
  // for a system service and named "default" for an instance in the config directory.
  const serveName = named ?? 'default';
  const managed = (f: Install) => f.kind === 'systemd' || f.kind === 'launchd' || f.legacy === true;
  // One name is one bridge, whatever runs it: the unnamed service and the "default" instance
  // share a name. An older Docker install is picked by --dir, not by name.
  const slot = (f: Install) => f.inst.name ?? 'default';
  const where = (f: Install) => `${f.kind} bridge in ${f.dir}`;
  const lookup = (): Install | undefined => {
    const found = installs().filter(f => f.legacy || slot(f) === serveName);
    const real = found.filter(f => !f.legacy);
    if (real.length > 1) throw new Problem(`"${serveName}" names more than one bridge here: the ${real.map(where).join(' and the ')}. Remove one of them; ${NAME} does not guess which account to act on.`);
    return found[0];
  };
  // Refuses to create a bridge under a name another one already has.
  const unclaimed = (dir: string) => {
    const other = installs().find(f => !f.legacy && f.dir !== dir && slot(f) === serveName);
    if (other) throw new Problem(`"${serveName}" is already the ${where(other)}; pick another --instance.`);
  };
  const installed = () => {
    const match = lookup();
    if (match) return match;
    const found = installs();
    if (!found.length) throw new Problem(`${NAME} is not installed here. Use "${NAME} serve" or "${NAME} service install".`);
    throw new Problem(`No ${inst.id} here. Installed: ${found.map(f => f.inst.name ? `--instance ${f.inst.name}` : '(default)').join(', ')}`);
  };
  // The key file is read last, so settings kept there by an older hand-made install still win.
  const config = (dir: string): Record<string,string> => {
    let serve: Record<string,string> = {};
    if (dirname(dir) === configRoot()) {
      const c = readServeConfig(), i = c.instances?.[basename(dir)] ?? {};
      const host = i.host ?? c.defaults?.host, cli = i.cli ?? c.defaults?.cli;
      serve = {...(host ? {BRIDGE_HOST: host} : {}), ...(i.port ? {BRIDGE_PORT: String(i.port)} : {}), ...(cli ? {BRIDGE_CLI: cli} : {})};
    }
    return {...readEnv(join(dir, 'bridge.conf')), ...serve, ...readEnv(join(dir, 'bridge.env'))};
  };
  const newKey = () => randomBytes(32).toString('hex');
  const claimed = (f: Install) => String(Number(config(f.dir).BRIDGE_PORT || 8787));
  // A service's settings, checked in full and writing nothing, so an install that will be refused
  // is refused before it has created or replaced anything.
  const serviceConfig = (dir: string, cli: string, adopted?: string) => {
    const old = {...(adopted ? config(adopted) : {}), ...config(dir)};
    const conf: Record<string,string> = {BRIDGE_HOST: plain('--host', text('host') ?? old.BRIDGE_HOST ?? '127.0.0.1'), BRIDGE_PORT: portOf(text('port') ?? old.BRIDGE_PORT ?? '8787'), BRIDGE_CLI: plain('--cli', cli)};
    // Checked against the files, not the sockets, so a bridge that is down still keeps its port.
    const clash = installs().find(f => f.dir !== dir && f.dir !== adopted && claimed(f) === conf.BRIDGE_PORT);
    if (clash) throw new Problem(`Port ${conf.BRIDGE_PORT} is already used by ${clash.inst.id}; pass another --port.`);
    return conf;
  };
  const writeConfig = (dir: string, conf: Record<string,string>) => {
    put(join(dir, 'bridge.conf'), Object.entries(conf).map(([k, v]) => `${k}=${v}\n`).join(''));
    if (existsSync(join(dir, 'bridge.env'))) say(`keep  ${join(dir, 'bridge.env')} (existing key)`);
    else put(join(dir, 'bridge.env'), `BRIDGE_SECRET=${newKey()}\n`, 0o600, true);
  };
  const claudePath = (dir: string) => {
    const cli = text('cli') ?? config(dir).BRIDGE_CLI ?? Bun.which('claude');
    if (!cli) throw new Problem('No claude CLI on PATH. Pass its absolute path with --cli.');
    return cli;
  };
  const copySource = (dir: string, files: string[]) => {
    for (const f of files) {
      if (join(import.meta.dir, f) === join(dir, f)) continue;
      if (dry) say(`copy  ${join(import.meta.dir, f)} → ${join(dir, f)}`);
      else {
        const source = readFileSync(join(import.meta.dir, f), 'utf8');
        put(join(dir, f), f === 'cli.ts' ? source.replace(/^  const stamped = '__BRIDGE_REVISION__';$/m, `  const stamped = '${revision()}';`) : source);
      }
    }
  };
  // Every local instance, the default one too, keeps its own Claude login beside its key.
  const serveEnv = (dir: string): NodeJS.ProcessEnv => ({...process.env, CLAUDE_CONFIG_DIR: join(dir, 'login')});
  // A service that took over a login made with `auth` keeps it in login/ under its own home.
  const asService = (i: Instance) => ['runuser', '-u', i.id, '--', 'env', `HOME=${i.home}`, ...(existsSync(`${i.home}/login`) ? [`CLAUDE_CONFIG_DIR=${i.home}/login`] : [])];
  const compose = (dir: string) => ['docker', 'compose', '-f', join(dir, 'compose.yaml')];
  const restart = ({kind, dir, inst: i}: Install) => {
    if (kind === 'systemd') run(['systemctl', 'restart', i.id]);
    else if (kind === 'launchd') run(['launchctl', 'kickstart', '-k', `gui/${uid}/${NAME}`]);
    // A changed env_file only reaches a container that is created again; one that is stopped is left stopped.
    else if (kind === 'docker' && (dry || ask(['docker', 'inspect', '-f', '{{.State.Running}}', i.id]).out === 'true')) run([...compose(dir), 'up', '-d', '--force-recreate']);
    else say(`Stop and start "${NAME} serve --instance ${i.name}" to pick this up.`);
  };
  // Registers the instance in config.json and prepares its directory: key, login/ and work/, and
  // for the docker runtime the files its image is built from. `serve` saves the settings through
  // commit(), once the bridge is up, so a failed start changes nothing. `auth` comes here only for
  // the docker runtime, whose image it needs; a local login claims no port and no key.
  const cfgFile = () => join(configRoot(), 'config.json');
  const locked = <T>(work: () => T): T => {
    const lock = `${cfgFile()}.lock`;
    // Two commands started together would each save over the other's entry, and could both take
    // one port. A lock directory (mkdir is atomic) makes read, port check and write one step; a
    // lock older than 10 s is left over from a crash and is taken over.
    if (!dry) {
      mkdirSync(configRoot(), {recursive: true, mode: 0o700});
      for (let tries = 0; ; tries++) {
        try { mkdirSync(lock); break; } catch (err: any) {
          if (err?.code !== 'EEXIST') throw err;
          try { if (Date.now() - statSync(lock).mtimeMs > 10_000) { rmSync(lock, {recursive: true, force: true}); continue; } } catch { continue; }
          if (tries > 200) throw new Problem(`${lock} is held by another ${NAME} command; remove it if none is running.`);
          Bun.sleepSync(25);
        }
      }
    }
    try { return work(); } finally { if (!dry) rmSync(lock, {recursive: true, force: true}); }
  };
  const save = (entry: Entry) => {
    const c = readServeConfig(), next = {...c, instances: {...c.instances, [serveName]: entry}};
    if (JSON.stringify(next) === JSON.stringify(c)) return;
    const body = JSON.stringify(next, null, 2) + '\n', file = cfgFile();
    if (dry) put(file, body);
    // Written beside and renamed over, so a reader never sees half a file.
    else { writeFileSync(`${file}.${process.pid}`, body, {mode: 0o644}); renameSync(`${file}.${process.pid}`, file); }
  };
  // A local serve leaves its process id for as long as it runs.
  // ponytail: a recycled pid can look like a live serve; delete serve.pid by hand, or move to flock if it ever bites.
  const running = (dir: string) => {
    try { const pid = Number(readFileSync(join(dir, 'serve.pid'), 'utf8')); return pid > 0 && pid !== process.pid && process.kill(pid, 0); } catch { return false; }
  };
  const setup = (serving: boolean) => {
    const dir = join(configRoot(), serveName), keyFile = join(dir, 'bridge.env');
    unclaimed(dir);
    const {c, entry, port} = locked(() => {
      const c = readServeConfig(), saved = c.instances?.[serveName] ?? {};
      // Ports are claimed in the settings, so an instance that is stopped still keeps its own.
      const others = installs().filter(f => f.dir !== dir).map(f => ({id: f.inst.id, port: claimed(f)}));
      let free = 8787;
      while (others.some(o => o.port === String(free))) free++;
      const port = portOf(text('port') ?? String(saved.port ?? free));
      const clash = others.find(o => o.port === port);
      if (clash) throw new Problem(`Port ${port} is already used by ${clash.id}; pass another --port.`);
      const runtime = text('runtime') ?? saved.runtime;
      if (runtime !== undefined && runtime !== 'local' && runtime !== 'docker') throw new Problem(`--runtime is local or docker, not ${runtime}`);
      const entry: Entry = {...saved, port: Number(port), ...(text('host') ? {host: plain('--host', text('host')!)} : {}), ...(text('cli') ? {cli: plain('--cli', text('cli')!)} : {}), ...(runtime ? {runtime} : {})};
      // Status, keys and gateways find a running bridge through its saved settings, so those
      // settings stay as they are until it is stopped.
      const changed = JSON.stringify(entry) !== JSON.stringify(saved), id = instance(serveName).id;
      if (running(dir)) {
        if (serving) throw new Problem(`${serveName} is already being served by another "${NAME} serve"; stop that one first.`);
        if (changed) throw new Problem(`${serveName} is being served; stop it before changing its settings.`);
      }
      if (changed && saved.runtime === 'docker' && ask(['docker', 'inspect', '-f', '{{.State.Running}}', id]).out === 'true')
        throw new Problem(`The ${id} container is running; stop it before changing its settings:\n  docker compose -f ${join(dir, 'compose.yaml')} down`);
      if (serving && !dry && (entry.runtime ?? 'local') === 'local') put(join(dir, 'serve.pid'), String(process.pid));
      if (!serving || dry) save(entry);
      return {c, entry, port};
    });
    // Made here as the current user, so a container never creates the mounted login/ as root.
    if (!dry) for (const d of ['work', 'login']) mkdirSync(join(dir, d), {recursive: true, mode: 0o700});
    if (existsSync(keyFile)) say(`keep  ${keyFile} (existing key)`);
    else put(keyFile, `BRIDGE_SECRET=${newKey()}\n`, 0o600, true);
    const host = entry.host ?? c.defaults?.host ?? '127.0.0.1', runtime = entry.runtime ?? 'local';
    if (runtime === 'docker') {
      // Each instance builds from its own copy, so new code reaches it only when it is started again.
      copySource(dir, ['bridge.ts']);
      // What the next build of this image will run, which an already-running container does not yet.
      put(join(dir, 'version'), buildVersion() + '\n');
      for (const [name, content] of Object.entries(dockerFiles({host, port, id: instance(serveName).id, user: `${uid}:${process.getgid?.() ?? 0}`}))) put(join(dir, name), content);
    }
    return {dir, keyFile, host, port, runtime, commit: () => locked(() => save(entry)), cli: entry.cli ?? c.defaults?.cli ?? 'claude', url: endpoint({BRIDGE_HOST: host, BRIDGE_PORT: port})};
  };

  const [command, sub] = positionals;
  try {
    if (flags.version || command === 'version') { say(`${NAME} ${buildVersion()}`); return 0; }
    if (flags.help || !command) { say(USAGE); return command || flags.help ? 0 : 2; }

    if (command === 'status') {
      // Without --instance every bridge here is reported; with it, only that one.
      const found = named === undefined ? installs() : [installed()];
      const probe = async (conf: Record<string,string>) => {
        const url = endpoint(conf), started = Date.now();
        // The health route needs no key and spends no quota.
        const healthy = await answers(url);
        say(`endpoint: ${url} — ${healthy ? `healthy (${Date.now() - started} ms)` : 'not answering'}`);
        return healthy;
      };
      if (!found.length) {
        say('service:  not installed (checking the default address)');
        return await probe({BRIDGE_HOST: text('host') ?? '', BRIDGE_PORT: text('port') ?? ''}) ? 0 : 1;
      }
      let all = true;
      for (const [n, {kind, dir, inst: i}] of found.entries()) {
        if (found.length > 1) say(`${n ? '\n' : ''}[${i.id}]`);
        let state = 'unknown';
        if (kind === 'systemd') state = `${ask(['systemctl', 'is-active', i.id]).out || 'unknown'} (${ask(['systemctl', 'is-enabled', i.id]).out || 'unknown'})`;
        else if (kind === 'launchd') {
          const info = ask(['launchctl', 'print', `gui/${uid}/${NAME}`]);
          state = info.ok ? info.out.match(/^\s*state = (.+)$/m)?.[1] ?? 'loaded' : 'not loaded';
        } else if (kind === 'local') state = `foreground (${NAME} serve)`;
        else {
          const info = ask(['docker', 'inspect', '-f', '{{.State.Status}}{{if .State.Health}} ({{.State.Health.Status}}){{end}}', i.id]);
          state = info.ok ? info.out : 'no container';
        }
        say(`service:  ${kind} — ${state}`);
        // An installed bridge runs the code copied at install time, not this CLI's; the stamp says
        // whether an upgrade is pending, and a copy without one predates the stamps.
        if (kind !== 'local') {
          const vfile = join(kind === 'systemd' ? SYSTEM_DIR : dir, 'version');
          const ver = existsSync(vfile) ? readFileSync(vfile, 'utf8').trim() : '';
          const up = kind === 'docker' ? `stop it, then "${NAME} serve --instance ${i.name ?? 'default'}"` : `"${NAME} service install${i.name ? ` --instance ${i.name}` : ''}"`;
          say(ver ? `code:     ${ver}${ver === buildVersion() ? '' : ` — this CLI is ${buildVersion()}; run ${up} again to upgrade`}` : 'code:     version unknown (the copied code predates version stamps)');
        }
        all = await probe(config(dir)) && all;
        const cli = config(dir).BRIDGE_CLI ?? 'claude';
        // Asked as the user the bridge runs as, since the login belongs to that user.
        const cmd = kind === 'docker' ? ['docker', 'exec', i.id, 'claude', 'auth', 'status']
          : kind === 'launchd' || kind === 'local' ? [cli, 'auth', 'status']
          : uid === 0 ? [...asService(i), cli, 'auth', 'status'] : undefined;
        let login = `not checked: the login belongs to the ${i.id} user, run status as root`;
        if (cmd) {
          // Only these three fields are shown; the same output carries the account's email address.
          try { const a = JSON.parse(ask(cmd, kind === 'local' ? serveEnv(dir) : undefined).out); login = a.loggedIn ? `logged in (${a.authMethod}, ${a.subscriptionType})` : 'NOT logged in'; }
          catch { login = 'unknown: the CLI gave no login status'; }
        }
        say(`login:    ${login}`);
      }
      return all ? 0 : 1;
    }

    if (command === 'usage') {
      const format = text('format') ?? 'text';
      if (format !== 'json' && format !== 'text') throw new Problem(`--format must be json or text: ${format}`);
      // The default spans more history than logs'; journal and docker retention cut it off anyway.
      const n = text('lines') ?? '10000';
      if (!/^\d+$/.test(n)) throw new Problem(`-n must be a number: ${n}`);
      const found = named === undefined ? installs() : [installed()];
      const reports: Record<string, (ReturnType<typeof usageSummary> | {error: string}) & {live?: Record<string, LiveQuota>}> = {};
      // The accounts an instance rotates over, found where its bridge finds them. An older Docker
      // install keeps its login in a named volume, which is not read from here.
      const pool = ({kind, dir, inst: i, legacy}: Install) => {
        if (legacy) return undefined;
        const h = kind === 'systemd' ? i.home : home();
        const login = kind === 'systemd' ? (existsSync(`${i.home}/login`) ? `${i.home}/login` : undefined) : kind === 'launchd' ? undefined : join(dir, 'login');
        return {home: h, accounts: accounts({HOME: h, BRIDGE_ACCOUNTS_DIR: config(dir).BRIDGE_ACCOUNTS_DIR, ...(login ? {CLAUDE_CONFIG_DIR: login} : {})})};
      };
      for (const f of found) {
        const {kind, dir, inst: i} = f;
        const name = i.name ?? 'default';
        // Whatever holds the bridge's stdout is asked for its tail; a foreground serve writes to its
        // own terminal, which nothing kept, so there is nothing to read back.
        const logs = kind === 'systemd' ? ask(['journalctl', '-u', i.id, '-o', 'cat', '-n', n])
          : kind === 'docker' ? ask(['docker', 'logs', '--tail', n, i.id])
          : kind === 'launchd' ? ask(['tail', '-n', n, join(dir, 'bridge.log')])
          : {ok: false, out: ''};
        const summary = usageSummary(logs.out);
        reports[name] = logs.ok ? summary
          : kind === 'local' ? {error: `no logs kept: ${name} writes to the terminal of its "${NAME} serve"`}
          : {error: `could not read the logs of ${i.id} (journal access needs root on many systems)`};
        if (flags.live) {
          const p = pool(f), live: Record<string, LiveQuota> = {};
          if (!p) live.default = {error: 'login is in a Docker volume; not read from here'};
          else for (const a of p.accounts) live[a.id] = await liveQuota(a, p.home);
          reports[name].live = live;
        }
      }
      if (format === 'json') { say(JSON.stringify(named === undefined ? reports : reports[serveName], null, 2)); return 0; }
      if (!Object.keys(reports).length) { say('no bridges installed here'); return 0; }
      for (const [name, r] of Object.entries(reports)) {
        say('error' in r ? `${name}: ${r.error}` : usageText(name, r, n));
        if (r.live) say(quotaText(r.live));
      }
      return 0;
    }

    if (command === 'serve-metrics') {
      // A sidecar: it follows the same logs "usage" reads, so the bridge itself stays unchanged.
      // Counters start at zero when it starts, which Prometheus' rate() treats as a reset.
      const found = named === undefined ? installs() : [installed()];
      if (!found.length) throw new Problem(`${NAME} is not installed here; there is no bridge to watch.`);
      const host = plain('--host', text('host') ?? '127.0.0.1'), port = Number(portOf(text('port') ?? '9464'));
      const follow = ({kind, dir, inst: i}: Install) => kind === 'systemd' ? ['journalctl', '-u', i.id, '-o', 'cat', '-f', '-n', '0']
        : kind === 'docker' ? ['docker', 'logs', '-f', '--tail', '0', i.id]
        : kind === 'launchd' ? ['tail', '-n', '0', '-F', join(dir, 'bridge.log')] : undefined;
      const noLog = (f: Install) => `${f.inst.id} runs under "${NAME} serve", which keeps no log; only claude_bridge_up is reported for it`;
      if (dry) {
        for (const f of found) say(follow(f) ? `follow ${follow(f)!.join(' ')}` : `skip  ${noLog(f)}`);
        say(`serve http://${bracket(host)}:${port}/metrics`);
        return 0;
      }
      const m: Metrics = new Map(), children = new Set<ChildProcess>();
      let stopping = false;
      const watch = (f: Install, cmd: string[]) => {
        if (stopping) return;
        const child = spawn(cmd[0], cmd.slice(1), {stdio: ['ignore', 'pipe', 'pipe']});
        children.add(child);
        // Both streams: the bridge's warnings go to stderr, and docker logs keeps the two apart.
        for (const s of [child.stdout!, child.stderr!]) createInterface({input: s}).on('line', l => recordLine(m, slot(f), l));
        child.on('error', () => {});
        // A recreated container or a journal without access ends the follower; it is tried again.
        child.on('close', code => {
          children.delete(child);
          if (stopping) return;
          console.error(`${NAME}: ${cmd.join(' ')} stopped (exit ${code}); retrying in 10 s`);
          setTimeout(() => watch(f, cmd), 10_000);
        });
      };
      let server: ReturnType<typeof Bun.serve>;
      try {
        server = Bun.serve({hostname: host, port, fetch: async req => {
          if (new URL(req.url).pathname !== '/metrics') return new Response('not found\n', {status: 404});
          const up = await Promise.all(found.map(async f => [slot(f), await answers(endpoint(config(f.dir)))] as const));
          for (const [instance, ok] of up) add(m, 'claude_bridge_up', {instance}, ok ? 1 : 0, undefined, true);
          return new Response(metricsText(m), {headers: {'content-type': 'text/plain; version=0.0.4'}});
        }});
      } catch (err) { throw new Problem(`cannot listen on ${host}:${port}: ${err instanceof Error ? err.message : err}`); }
      for (const f of found) { const cmd = follow(f); if (cmd) watch(f, cmd); else console.error(`${NAME}: ${noLog(f)}`); }
      say(`metrics: http://${bracket(host)}:${server.port}/metrics`);
      await new Promise<void>(done => { process.once('SIGINT', () => done()); process.once('SIGTERM', () => done()); });
      stopping = true;
      for (const c of children) c.kill();
      server.stop(true);
      return 0;
    }

    if (command === 'openapi') {
      // JSON is the only format; the flag is required so a later YAML default would not change what scripts get.
      if (!flags.json) throw new Problem(`usage: ${NAME} openapi --json`);
      say(JSON.stringify(openapiSpec(), null, 2));
      return 0;
    }

    if (command === 'logs') {
      const {kind, dir, inst: i} = installed(), n = text('lines') ?? '50';
      if (kind === 'local') throw new Problem(`${i.id} runs under "${NAME} serve", which logs to its own terminal.`);
      if (!/^\d+$/.test(n)) throw new Problem(`-n must be a number: ${n}`);
      const follow = flags.follow ? ['-f'] : [];
      run(kind === 'systemd' ? ['journalctl', '-u', i.id, '-o', 'cat', '-n', n, ...follow]
        : kind === 'launchd' ? ['tail', '-n', n, ...follow, join(dir, 'bridge.log')]
        : ['docker', 'logs', '--tail', n, ...follow, i.id], true);
      return 0;
    }

    if (command === 'service' && sub === 'install') {
      if (platform === 'linux') {
        if (!dry && uid !== 0) throw new Problem(`A system service is installed as root:\n  sudo "$(command -v bun)" ${join(import.meta.dir, 'cli.ts')} service install --cli "$(command -v claude)"\nAdd --dry-run to see every file and command first.`);
        const dir = SYSTEM_DIR, cli = claudePath(inst.conf);
        // A login made with `auth` before the service existed, and a stopped `serve` instance of
        // this name with its key and port, become the service's: one name stays one bridge.
        const local = join(configRoot(), serveName), login = `${inst.home}/login`;
        const adopt = !existsSync(`${UNITS}/${inst.id}.service`) && !existsSync(login) && existsSync(join(local, 'login'))
          && readServeConfig().instances?.[serveName]?.runtime !== 'docker';
        if (adopt && running(local)) throw new Problem(`${serveName} is being served; stop it before installing it as a service.`);
        if (!adopt) unclaimed(inst.conf);
        const conf = serviceConfig(inst.conf, cli, adopt ? local : undefined);
        // Each bridge has its own user, so each Claude login stays in its own home.
        if (!ask(['id', '-u', inst.id]).ok) run(['useradd', '--system', '--create-home', '--home-dir', inst.home, '--shell', '/usr/sbin/nologin', inst.id]);
        // The CLI reports its working directory to the model, so it gets an empty one of its own.
        run(['install', '-d', '-o', inst.id, '-g', inst.id, '-m', '700', `${inst.home}/work`]);
        copySource(dir, ['bridge.ts', 'cli.ts']);
        put(join(dir, 'version'), buildVersion() + '\n');
        // The service user cannot be expected to reach a Bun inside someone's home directory.
        if (process.execPath !== join(dir, 'bun')) run(['install', '-m', '755', process.execPath, join(dir, 'bun')]);
        put(join(dir, NAME), `#!/bin/sh\nexec ${dir}/bun ${dir}/cli.ts "$@"\n`, 0o755);
        run(['ln', '-sfn', join(dir, NAME), `/usr/local/bin/${NAME}`]);
        if (adopt) {
          const key = join(local, 'bridge.env');
          if (existsSync(key) && !existsSync(join(inst.conf, 'bridge.env'))) put(join(inst.conf, 'bridge.env'), readFileSync(key), 0o600, true);
          run(['mv', join(local, 'login'), login]); run(['chown', '-R', `${inst.id}:${inst.id}`, login]);
          locked(() => {
            const c = readServeConfig();
            if (!c.instances?.[serveName]) return;
            const {[serveName]: _, ...rest} = c.instances;
            put(cfgFile(), JSON.stringify({...c, instances: rest}, null, 2) + '\n');
          });
          run(['rm', '-rf', local]);
        }
        writeConfig(inst.conf, conf);
        put(`${UNITS}/${inst.id}.service`, systemdUnit({dir, cli, inst, login: adopt || existsSync(login)}));
        // Only this bridge restarts; others keep the old bridge.ts until they are restarted.
        run(['systemctl', 'daemon-reload']); run(['systemctl', 'enable', inst.id]); run(['systemctl', 'restart', inst.id]);
        if (/^\/(home|root|run\/user)\//.test(cli)) say(`\nNote: ${cli} is inside a home directory. The ${inst.id} user must be able to run it, and the service is left able to see home directories for that reason.`);
        const opt = named ? ` --instance ${named}` : '';
        say(`\nInstalled. If the service user is not signed in yet, do that once:\n  sudo ${NAME} auth${opt}\nThen: sudo ${NAME} status${opt}`);
        return 0;
      }
      if (platform === 'darwin') {
        // The login sits in the keychain of the person who signed in, so the agent runs as them.
        if (uid === 0) throw new Problem('On macOS the bridge runs as you, not as root: run this without sudo.');
        // The login is in your keychain, and one keychain is not known to hold two Claude logins.
        if (named) throw new Problem('On macOS only the default bridge is supported; for another account use "serve --instance <id> --runtime docker".');
        const dir = text('dir') ?? userDir(), cli = claudePath(dir);
        plain('--dir', dir);
        unclaimed(dir);
        const conf = serviceConfig(dir, cli);
        copySource(dir, ['bridge.ts', 'cli.ts']);
        put(join(dir, 'version'), buildVersion() + '\n');
        put(join(dir, NAME), `#!/bin/sh\nexec "${process.execPath}" ${dir}/cli.ts "$@"\n`, 0o755);
        put(join(dir, 'work/.keep'), '');
        writeConfig(dir, conf);
        put(plistPath(), launchdPlist({dir, bun: process.execPath, cli}));
        run(['launchctl', 'bootout', `gui/${uid}/${NAME}`], true);
        run(['launchctl', 'bootstrap', `gui/${uid}`, plistPath()]);
        say(`\nInstalled as a launchd agent that runs while you are logged in, using your own Claude login.\nPut the command on your PATH:  ln -s ${join(dir, NAME)} /usr/local/bin/${NAME}\nThen: ${NAME} status`);
        return 0;
      }
      throw new Problem(`service install supports Linux (systemd) and macOS (launchd), not ${platform}. Try "${NAME} serve --runtime docker".`);
    }

    if (command === 'auth') {
      const action = sub ?? 'login';
      if (!['login', 'logout', 'status'].includes(action)) throw new Problem(`usage: ${NAME} auth [login | logout | status] [--instance <id>]`);
      // A system service is signed in as its own user. Any other login lives in the config
      // directory and is only a login: it claims no port and no key, so `serve` or
      // `service install` can take the name afterwards. Only docker needs its files set up first.
      const found = lookup(), service = found && managed(found) ? found : undefined;
      const docker = !service && (text('runtime') ?? readServeConfig().instances?.[serveName]?.runtime) === 'docker';
      const s = docker ? setup(false) : undefined;
      const kind: Kind = service?.kind ?? (docker ? 'docker' : 'local');
      const i = service?.inst ?? instance(serveName), dir = service?.dir ?? join(configRoot(), serveName);
      const cli = text('cli') ?? s?.cli ?? config(dir).BRIDGE_CLI ?? 'claude';
      if (kind === 'local' && action === 'login' && !dry) mkdirSync(join(dir, 'login'), {recursive: true, mode: 0o700});
      const args = ['auth', action, ...(action === 'login' ? ['--claudeai'] : [])];
      if (kind === 'systemd' && uid !== 0 && !dry) throw new Problem(`The login belongs to the ${i.id} user: run this as root.`);
      const env = kind === 'local' ? serveEnv(dir) : undefined;
      // In a throwaway container of the instance's image: the login lands in the mounted login/.
      if (kind === 'docker' && !service) run([...compose(dir), 'build']);
      const cmd = service?.legacy ? ['docker', 'exec', ...(action === 'status' ? [] : ['-it']), i.id, 'claude', ...args]
        : kind === 'docker' ? [...compose(dir), 'run', '--rm', '--no-deps', ...(action === 'status' ? ['-T'] : []), 'bridge', 'claude', ...args]
        : kind === 'systemd' ? [...asService(i), cli, ...args]
        : [...cli.split(' '), ...args];
      if (action !== 'status' || dry) { run(cmd, false, env); return 0; }
      // Only these three fields are shown; the same output carries the account's email address.
      let a: any;
      try { a = JSON.parse(ask(cmd, env).out); } catch { throw new Problem(`${i.id}: the CLI gave no login status.`); }
      say(`${i.id}: ${a.loggedIn ? `logged in (${a.authMethod}, ${a.subscriptionType})` : 'NOT logged in'}`);
      return a.loggedIn ? 0 : 1;
    }

    if (command === 'serve') {
      // Each instance has its own key, port, working directory and Claude login, so starting or
      // stopping one never touches another. The runtime only decides what runs bridge.ts.
      const s = setup(true), login = `${NAME} auth --instance ${serveName}`, id = instance(serveName).id;
      const needLogin = (out: string) => {
        try { if (!JSON.parse(out).loggedIn) throw new Problem(`${serveName} has no Claude login yet. Sign in once, with the account this instance should use:\n  ${login}`); }
        catch (err) { if (err instanceof Problem) throw err; console.error(`${NAME}: could not read the login state; if turns fail, sign in with:\n  ${login}`); }
      };
      const started = `${serveName}: serving on ${s.url} (${s.runtime}). Key: ${NAME} key show --instance ${serveName}`;
      // Stays with a started bridge. Its settings are saved, and it is announced, only once it is up.
      const attend = async (child: ChildProcess, up: Promise<boolean>, forward: NodeJS.Signals[]) => {
        const stop = (signal: NodeJS.Signals) => { if (forward.includes(signal)) child.kill(signal); };
        process.on('SIGINT', stop); process.on('SIGTERM', stop);
        try {
          const exit = once(child, 'exit');
          if (await Promise.race([up, exit.then(() => false)])) { s.commit(); say(started); }
          return (await exit)[0] ?? 0;
        } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      };
      if (s.runtime === 'docker') {
        if (!dry && !ask(['docker', 'compose', 'version']).ok) throw new Problem('Docker with the compose plugin is required and was not found.');
        run([...compose(s.dir), 'build']);
        if (!dry) needLogin(ask([...compose(s.dir), 'run', '--rm', '--no-deps', '-T', 'bridge', 'claude', 'auth', 'status']).out);
        // A health answer counts only while this container runs: whatever else holds the port would answer too.
        const containerUp = async (wait: number) => {
          for (const end = Date.now() + wait; Date.now() < end; await Bun.sleep(500))
            if (ask(['docker', 'inspect', '-f', '{{.State.Running}}', id]).out === 'true' && await answers(s.url)) return true;
          return false;
        };
        if (flags.detach || dry) {
          run([...compose(s.dir), 'up', ...(flags.detach ? ['-d'] : [])]);
          if (dry) return 0;
          if (!await containerUp(60_000)) throw new Problem(`The ${id} container did not come up; see: docker logs ${id}`);
          s.commit(); say(started);
          return 0;
        }
        // In the foreground Ctrl-C reaches compose from the terminal and stops the container.
        return await attend(spawn('docker', [...compose(s.dir).slice(1), 'up'], {stdio: 'inherit'}), containerUp(120_000), ['SIGTERM']);
      }
      const env: NodeJS.ProcessEnv = {...serveEnv(s.dir), BRIDGE_HOST: s.host, BRIDGE_PORT: s.port, BRIDGE_CLI: s.cli};
      if (dry) { say(`run   bun bridge.ts on ${s.url} with CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR}`); return 0; }
      try {
        needLogin(ask([...s.cli.split(' '), 'auth', 'status'], env).out);
        const secret = readEnv(s.keyFile).BRIDGE_SECRET;
        if (!secret) throw new Problem(`No readable key in ${s.keyFile}.`);
        // The bridge says over the extra channel when it has bound its address.
        const child = spawn(process.execPath, [join(import.meta.dir, 'bridge.ts')], {cwd: join(s.dir, 'work'), env: {...env, BRIDGE_SECRET: secret}, stdio: ['inherit', 'inherit', 'inherit', 'ipc']});
        return await attend(child, once(child, 'message').then(() => true, () => false), ['SIGINT', 'SIGTERM']);
      } finally { rmSync(join(s.dir, 'serve.pid'), {force: true}); }
    }

    if (command === 'key' && (sub === 'show' || sub === 'rotate')) {
      const target = installed(), file = join(target.dir, 'bridge.env');
      if (sub === 'rotate') {
        // Anything else an older install kept in this file stays; only the key line changes.
        const kept = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('BRIDGE_SECRET=')) : [];
        put(file, [...kept, `BRIDGE_SECRET=${newKey()}`].join('\n') + '\n', 0o600, true);
        restart(target);
        say('New key in place and the bridge restarted. Every caller still holds the old key until you update it.');
        if (dry) return 0;
      }
      const key = readEnv(file).BRIDGE_SECRET;
      if (!key) throw new Problem(`No readable key in ${file}${uid ? ' (it is readable by its owner only; try as root)' : ''}.`);
      say(key);
      return 0;
    }

    if (command === 'ai-gateway') {
      const gateway = GATEWAYS[sub ?? ''];
      if (!gateway) throw new Problem(`Name the gateway: ${NAME} ai-gateway <${Object.keys(GATEWAYS).join(' | ')}>`);
      const found = lookup(), conf = found ? config(found.dir) : {};
      // Line mode rather than readline's own terminal handling, so echo can be switched off for a key.
      const rl = process.stdin.isTTY ? createInterface({input: process.stdin, terminal: false}) : undefined;
      // Read through the iterator, which keeps lines that arrive before their question, as pasted answers do.
      const lines = rl?.[Symbol.asyncIterator]();
      const answer = async (question: string) => {
        if (!lines) return undefined;
        process.stderr.write(question);
        return String((await lines.next()).value ?? '').trim();
      };
      const io: GatewayIO = {
        say, dry, apply: flags.apply === true, flag: text,
        // A flag answers a question in advance; without a terminal the default stands.
        prompt: async (flag, question, fallback) => text(flag) ?? (await answer(`${question} [${fallback || 'none'}]: `) || fallback),
        // Keys come from the environment or a prompt, never from a flag, which would show in the process list.
        secret: async (env, question) => {
          if (process.env[env] || !rl) return process.env[env];
          spawnSync('stty', ['-echo'], {stdio: 'inherit'});
          try { return await answer(`${question} (or set ${env}): `) || undefined; }
          finally { spawnSync('stty', ['echo'], {stdio: 'inherit'}); console.error(); }
        },
        confirm: async question => flags.yes === true || (await answer(`${question} [y/N]: `))?.toLowerCase() === 'y',
      };
      try {
        // Asked for every gateway: where it reaches the bridge, and which models to offer through it.
        const apiBase = (await io.prompt('api-base', 'Bridge address as the gateway reaches it', endpoint(conf))).replace(/\/+$/, '');
        const models = (await io.prompt('models', 'Models', Object.keys(MODELS).join(','))).split(',').map(m => m.trim()).filter(Boolean);
        for (const m of models) if (!MODELS[m]) throw new Problem(`Unknown model ${m}; choose from ${Object.keys(MODELS).join(', ')}`);
        return await gateway({apiBase, models, key: async () => conf.BRIDGE_SECRET ?? await io.secret('BRIDGE_SECRET', 'Bridge key')}, io);
      } finally { rl?.close(); }
    }

    throw new Problem(`Unknown command: ${positionals.join(' ')}\n\n${USAGE}`);
  } catch (err) {
    if (!(err instanceof Problem)) throw err;
    console.error(`${NAME}: ${err.message}`);
    return 1;
  }
}
if (import.meta.main) process.exit(await main(process.argv.slice(2)));
