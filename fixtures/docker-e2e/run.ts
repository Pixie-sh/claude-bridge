// Run: bun fixtures/docker-e2e/run.ts
// Set E2E_IMAGE to reuse a current local bridge image instead of building it.
// Set DOCKER_SUDO=1 if the local Docker daemon requires sudo -n.
// Set E2E_PAUSE=1 to print endpoints and wait for Enter after the assertions,
// allowing a local client such as Pi to connect before automatic cleanup.
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm, writeFile, copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {dockerFiles} from '../../cli';
import {strict as assert} from 'node:assert';

const id = `cb-e2e-${randomBytes(6).toString('hex')}`;
const names = [`${id}-a`, `${id}-b`];
const docker = (...args: string[]) => {
  const r = spawnSync(process.env.DOCKER_SUDO ? 'sudo' : 'docker', process.env.DOCKER_SUDO ? ['-n','docker',...args] : args, {encoding:'utf8'});
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed: ${r.error ?? r.stderr}`);
  return r.stdout.trim();
};
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
// Minimal, structurally valid one-page PDF with calculated xref offsets.
function pdf() {
  let s = '%PDF-1.4\n'; const offsets = [0];
  for (const obj of ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>']) {
    offsets.push(Buffer.byteLength(s)); s += `${offsets.length - 1} 0 obj\n${obj}\nendobj\n`;
  }
  const xref = Buffer.byteLength(s);
  s += `xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(s).toString('base64');
}
const blocks = [
  {type:'image',source:{type:'base64',media_type:'image/png',data:png}},
  {type:'document',source:{type:'base64',media_type:'application/pdf',data:pdf()}}
];
const keys = ['fixture-bridge-key-a','fixture-bridge-key-b'];
let dir = ''; let network = false; let built = false; const started: string[] = [];
try {
  let image = process.env.E2E_IMAGE;
  if (!image) {
    dir = await mkdtemp(join(tmpdir(), 'bridge-e2e-'));
    for (const [name, contents] of Object.entries(dockerFiles({host:'127.0.0.1',port:'8787'}))) await writeFile(join(dir,name), contents);
    await copyFile(resolve('bridge.ts'), join(dir,'bridge.ts'));
    image = `${id}:test`; built = true;
    docker('build','-t',image,dir);
  }
  docker('network','create',id); network = true;
  for (let i=0; i<2; i++) {
    docker('run','-d','--name',names[i], '--init','--network',id, '--cap-drop=ALL','--security-opt=no-new-privileges','-p','127.0.0.1::8787',
      '-v',`${resolve('fixtures/docker-e2e')}:/e2e:ro`, '-e',`BRIDGE_SECRET=${keys[i]}`, '-e','BRIDGE_CLI=sh /e2e/wrapper.sh',
      image,'sh','-c','bun /e2e/stub.ts & exec bun /opt/claude-bridge/bridge.ts');
    started.push(names[i]);
  }
  const urls = names.map(name => `http://${docker('port',name,'8787/tcp')}`);
  for (const url of urls) {
    const deadline = Date.now() + 10_000;
    while (!await fetch(`${url}/health`, {signal:AbortSignal.timeout(1000)}).then(r => r.ok, () => false)) {
      assert(Date.now() < deadline, `not ready: ${url}`);
      await Bun.sleep(100);
    }
  }
  const request = (i: number, key: string) => fetch(`${urls[i]}/v1/messages`, {method:'POST',signal:AbortSignal.timeout(30_000),headers:{'content-type':'application/json','x-api-key':key},body:JSON.stringify({model:'haiku',max_tokens:32,stream:i === 1,messages:[{role:'user',content:[{type:'text',text:'Describe the attached fixture.'},blocks[i]]}]})});
  assert.equal((await request(0,keys[1])).status,401);
  assert.equal((await request(1,keys[0])).status,401);
  const responses = await Promise.all([request(0,keys[0]),request(1,keys[1])]);
  const [imageReply, pdfReply] = responses;
  for (const response of responses) assert.equal(response.status,200,`unexpected status from ${response.url}`);
  assert.match(imageReply.headers.get('content-type') ?? '', /^application\/json\b/);
  const message = await imageReply.json() as {content:unknown,stop_reason:string};
  assert.deepEqual(message.content, [{type:'text',text:'Fixture saw an image.'}]);
  assert.equal(message.stop_reason, 'end_turn');
  assert.match(pdfReply.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  const events = (await pdfReply.text()).trim().split('\n\n').map(frame => {
    const [event, data] = frame.split('\n');
    assert.match(data ?? '', /^data: /);
    const parsed = JSON.parse(data.slice(6));
    assert.equal(event, `event: ${parsed.type}`);
    return parsed as {type:string,delta?:{type:string,text:string}};
  });
  assert.deepEqual(events.map(e => e.type), ['message_start','content_block_start','content_block_delta','content_block_stop','message_delta','message_stop']);
  assert.deepEqual(events[2].delta, {type:'text_delta',text:'Fixture saw a PDF.'});
  for (let i=0; i<2; i++) {
    const captured = docker('logs',names[i]).split('\n').filter(line => line.startsWith('MEDIA ')).map(line => JSON.parse(line.slice(6)));
    assert.deepEqual(captured, [[blocks[i]]]);
  }
  console.log('PASS: two isolated instances, key separation, PNG and PDF bytes, JSON and SSE via real Claude CLI');
  if (process.env.E2E_PAUSE === '1') {
    console.log(`Anthropic client base URLs: ${urls.map((url,i) => `${url} (key ${keys[i]})`).join(', ')}. Press Enter to clean up.`);
    await new Promise<void>(resolve => {
      const done = () => { process.stdin.pause(); resolve(); };
      process.stdin.once('data', done).once('end', done);
    });
  }
} finally {
  for (const name of started) { try { docker('rm','-fv',name); } catch (e) { console.error(e); process.exitCode = 1; } }
  if (network) { try { docker('network','rm',id); } catch (e) { console.error(e); process.exitCode = 1; } }
  if (built) { try { docker('image','rm',`${id}:test`); } catch (e) { console.error(e); process.exitCode = 1; } }
  if (dir) await rm(dir,{recursive:true,force:true});
}
