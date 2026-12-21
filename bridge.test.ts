import {test,expect,beforeEach,afterEach} from 'bun:test';
import {file, sleep} from 'bun';
import {bridge, accounts, expiresAt, type Account} from './bridge';
import {once} from 'node:events';
import {mkdtemp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateRawSync} from 'node:zlib';
let server: ReturnType<typeof bridge>, url: string, base: string, dir: string;
function start(turnTimeout?: number, maxQueue?: number) {
  return bridge('test',[process.execPath,`${import.meta.dir}/fixtures/fake-cli.ts`,'--spawns',dir],turnTimeout,256*1024,maxQueue);
}
async function serve(s: ReturnType<typeof bridge>) {
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  return `http://127.0.0.1:${(s.address() as {port:number}).port}`;
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(),'bridge-'));
  server = start(); base = await serve(server); url = `${base}/v1/messages`;
});
afterEach(async () => {
  server.closeAllConnections(); server.close(); await rm(dir,{recursive:true,force:true});
});
function post(content: unknown, extra = {}, key = 'test', path = '') {
  return fetch(`${url}${path}`,{method:'POST',headers:{'x-api-key':key},
    body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content}],...extra})});
}
// Each fixture child leaves one empty marker file when it starts, so spawn counts are race-free.
const spawnCount = async () => (await readdir(dir)).length;
test('reconstructs text and usage', async () => {
  const b: any = await (await post('hello')).json();
  expect(b.content).toEqual([{type:'text',text:'hello'}]);
  expect(b.usage).toEqual({input_tokens:10,output_tokens:2});
});
test('streams events in order', async () => {
  const res = await post('hello',{stream:true});
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  expect([...(await res.text()).match(/^event: .+/gm) ?? []]).toEqual(['message_start','content_block_start','content_block_delta','content_block_stop','message_delta','message_stop'].map(e=>`event: ${e}`));
});
test('routes match the path, not the query', async () => {
  expect(await (await fetch(`${base}/health?probe=1`)).text()).toBe('ok');
  expect((await post('hello',{},'test','?beta=true')).status).toBe(200);
  expect((await post('hello',{},'test','/trailing')).status).toBe(404);
});
test('lists all pinned models without starting Claude', async () => {
  const endpoint = `${base}/v1/models`;
  expect((await fetch(endpoint)).status).toBe(401);
  expect((await fetch(endpoint, {headers:{'x-api-key':'bad'}})).status).toBe(401);
  const res = await fetch(endpoint, {headers:{'x-api-key':'test'}});
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/json');
  const body = await res.json() as {data:{id:string, type:string}[], first_id:string, last_id:string, has_more:boolean};
  expect(body.data.map(m => m.id)).toEqual(['claude-haiku-5-5','claude-sonnet-5-5','claude-opus-5-5','claude-fable-5-2']);
  expect(body.data.every(m => m.type === 'model')).toBe(true);
  expect(body.first_id).toBe('claude-haiku-5-5');
  expect(body.last_id).toBe('claude-fable-5-2');
  expect(body.has_more).toBe(false);
  expect(await spawnCount()).toBe(0);
});
test('rejects bad keys and unsupported parameters', async () => {
  expect((await post('hi',{},'bad')).status).toBe(401);
  expect((await post('hi',{output_format:{}})).status).toBe(400);
  expect((await post('hi',{'':1})).status).toBe(400);
  const long: any = await (await post('hi',{['k'.repeat(1000)]:1})).json();
  expect(long.error.message).toBe(`Unsupported request field: ${'k'.repeat(64)}`);
});
test('rejects malformed input without spawning a child', async () => {
  const raw = (body: string) => fetch(url,{method:'POST',headers:{'x-api-key':'test'},body});
  expect((await raw('{oops')).status).toBe(400);
  expect((await post('hi',{model:'not-a-model'})).status).toBe(400);
  expect((await post([{type:'document',source:{}}])).status).toBe(400);
  expect((await post([{type:'text',text:''}])).status).toBe(400);
  expect((await raw(JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content:'x'.repeat(300_000)}]}))).status).toBe(413);
  expect(await spawnCount()).toBe(0);
  expect((await post('hello')).status).toBe(200);
  expect(await spawnCount()).toBe(1);
});
test('passes alias, system prompt file and token setting, and no credentials', async () => {
  // Set the credential-shaped variables the child env allowlist must not forward, so these
  // assertions can actually fail instead of passing on an unset parent environment.
  Object.assign(process.env, {BRIDGE_SECRET:'leak-check', CLAUDE_CODE_OAUTH_TOKEN:'leak-check'});
  try {
    const b: any = await (await post('probe',{system:'be brief'})).json();
    const seen = JSON.parse(b.content[0].text);
    expect(seen.argv).toContain('--model');
    expect(seen.argv).toEqual(expect.arrayContaining(['--model','haiku','--system-prompt-file']));
    expect(seen.system).toBe('be brief');
    // The prompt file is private to the turn and gone once the child is reaped, just after the reply.
    await sleep(300);
    expect(await file(seen.argv[seen.argv.indexOf('--system-prompt-file')+1]).exists()).toBe(false);
    expect(seen.argv).not.toContain('undefined');
    expect(seen.tokens).toBe('32');
    // An unset CLAUDE_CONFIG_DIR stays absent in the child instead of arriving as "undefined".
    expect([seen.secret, seen.oauth, seen.config]).toEqual([false, false, false]);
  } finally { delete process.env.BRIDGE_SECRET; delete process.env.CLAUDE_CODE_OAUTH_TOKEN; }
});
test('joins multi-block text content', async () => {
  const b: any = await (await post([{type:'text',text:'a'},{type:'text',text:'b'}])).json();
  expect(b.content).toEqual([{type:'text',text:'a\nb'}]);
});
test('forwards inline media unchanged in mixed prompts and history', async () => {
  const images = ['image/jpeg','image/png','image/gif','image/webp'].map(media_type =>
    ({type:'image',source:{type:'base64',media_type,data:'AA=='}}));
  const pdf = {type:'document',source:{type:'base64',media_type:'application/pdf',data:'JVBERg=='},title:'example',context:'reference'};
  const before = {type:'text',text:'before'}, after = {type:'text',text:'inspect-media'};
  const content = [before, ...images.map(b => ({...b,cache_control:{type:'ephemeral'}})), {...pdf,citations:{enabled:false}}, after];
  const seen = async (extra = {}): Promise<{type:string,text?:string}[]> => {
    const message = await (await post(content,extra)).json() as {content:{text:string}[]};
    return JSON.parse(message.content[0].text);
  };
  expect(await seen()).toEqual([before,...images,pdf,after]);
  const history = await seen({messages:[{role:'user',content:[before,pdf]}, {role:'user',content:[...images,after]}]});
  expect(history[2]).toEqual(pdf);
  expect(history[3].text).toMatch(/^<\/turn-[0-9a-f]{8}>$/);
  expect(history.slice(5,-1)).toEqual(images);
  expect(history.at(-1)?.text).toContain('inspect-media');
});
test('reads other files by their content: text, a mistyped PDF, an image sent as a document', async () => {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const file = (media_type: string, data: string) => ({type:'document',source:{type:'base64',media_type,data}});
  const text = (data: string) => ({type:'document',source:{type:'text',media_type:'text/plain',data}});
  const res = await post([file('text/csv',b64('a,b\nolá,2')), {...file('application/json',b64('{}')),title:'j'},
    text('plain'), file('application/octet-stream',b64('%PDF-1.4')), file('image/png','AA=='), {type:'text',text:'inspect-media'}]);
  expect(JSON.parse((await res.json() as any).content[0].text).slice(0,-1)).toEqual([text('a,b\nolá,2'), {...text('{}'),title:'j'},
    text('plain'), file('application/pdf',b64('%PDF-1.4')), {type:'image',source:{type:'base64',media_type:'image/png',data:'AA=='}}]);
});
// A deflated zip with just the records the bridge reads; checksums are left zero.
function zip(files: Record<string,string>) {
  const body: Buffer[] = [], dir: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = deflateRawSync(content), local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(8,8); local.writeUInt32LE(data.length,18); local.writeUInt16LE(name.length,26);
    entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(8,10); entry.writeUInt32LE(data.length,20); entry.writeUInt16LE(name.length,28); entry.writeUInt32LE(at,42);
    body.push(local, Buffer.from(name), data); dir.push(entry, Buffer.from(name)); at += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length,10); end.writeUInt32LE(at,16);
  return Buffer.concat([...body, ...dir, end]).toString('base64');
}
const attached = (data: string) => ({type:'document',source:{type:'base64',media_type:'application/octet-stream',data}});
const rels = (...targets: [string,string][]) => `<Relationships>${targets.map(([id,target]) => `<Relationship Id="${id}" Type="x/${target.includes('notes') ? 'notesSlide' : 'part'}" Target="${target}"/>`).join('')}</Relationships>`;
test('turns Office and UTF-16 files into text', async () => {
  const docx = zip({'word/document.xml':'<w:document><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Fish &amp; chips &#233;</w:t><w:tab/><w:t xml:space="preserve"> end</w:t><w:delText>gone</w:delText></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr></w:tbl><mc:Fallback><w:p><w:r><w:t>twice</w:t></w:r></w:p></mc:Fallback></w:document>',
    'word/footnotes.xml':'<w:footnotes><w:p><w:r><w:t>note</w:t></w:r></w:p></w:footnotes>'});
  const xlsx = zip({'xl/workbook.xml':'<workbook><sheets><sheet name="Totals" sheetId="1" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':rels(['r1','worksheets/sheet1.xml']),
    'xl/sharedStrings.xml':'<sst><si><t>name</t></si><si><r><t>Ot</t></r><r><t>ter</t></r><rPh><t>no</t></rPh></si></sst>',
    'xl/styles.xml':'<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[$-409]d\\-mmm"/><numFmt numFmtId="165" formatCode="0.00 &quot;days&quot;"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml':'<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" s="1" t="n"><v>46023</v></c><c r="B2" s="2"><v>46023.5</v></c><c r="C2" s="3"><v>46023</v></c><c r="D2" t="b"><v>1</v></c><c r="E2" t="inlineStr"><is><t>inline</t></is></c><c r="F2"><f>A1+1</f></c><c r="G2" s="1"/></c></row></row></sheetData></worksheet>'});
  const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  const pptx = zip({'ppt/presentation.xml':'<p:presentation><p:sldIdLst><p:sldId id="256" r:id="r2"/><p:sldId id="257" r:id="r1"/></p:sldIdLst><p14:sldId id="256"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels':rels(['r1','slides/slide1.xml'],['r2','slides/slide2.xml']),
    'ppt/slides/slide1.xml':slide('second'), 'ppt/slides/slide2.xml':slide('first'),
    'ppt/slides/_rels/slide2.xml.rels':rels(['n','../notesSlides/notesSlide1.xml']), 'ppt/notesSlides/notesSlide1.xml':slide('aside')});
  const utf16 = Buffer.from('\ufeffolá', 'utf16le');
  const files = [docx, xlsx, pptx, utf16.toString('base64'), Buffer.from(utf16).swap16().toString('base64'), zip({'word/document.xml':'<w:document/>'})];
  const res = await post([...files.map(attached), {type:'text',text:'inspect-media'}]);
  const seen = JSON.parse((await res.json() as any).content[0].text).slice(0,-1);
  expect(seen.map((b: any) => b.source.data)).toEqual(['Fish & chips é\t end\na\tb\n\nnote',
    '## Sheet: Totals\nname\t\tOtter\n2026-01-01\t2026-01-01 12:00:00\t46023\tTRUE\tinline\t=A1+1',
    '## Slide 1\nfirst\nNotes:\naside\n## Slide 2\nsecond', 'olá', 'olá', '(no text in this file)']);
});
test('refuses other zips, damaged files and files that unpack past the budget', async () => {
  const huge = zip({'word/document.xml':' '.repeat(20 * 1024 * 1024)});
  const wide = zip({'xl/workbook.xml':'<sheet r:id="r"/>', 'xl/_rels/workbook.xml.rels':rels(['r','s.xml']),
    'xl/s.xml':'<row><c r="XFD1"><v>1</v></c></row>'.repeat(3000)});
  for (const [blocks, message] of [[[attached(zip({'a.txt':'hi'}))], 'not readable'],
    [[attached(Buffer.from('PK\x03\x04 cut short').toString('base64'))], 'not readable'],
    [[attached(huge), attached(huge)], 'too large'], [[attached(wide)], 'too large']] as const) {
    const res = await post([...blocks]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain(message);
  }
  expect(await spawnCount()).toBe(0);
});
test('rejects malformed and unsupported media before spawning', async () => {
  const good = {type:'base64',media_type:'image/png',data:'AA=='};
  for (const source of [null, [], {}, {...good,type:'url',url:'https://example.com/x'},
    {...good,type:'file',path:'/tmp/x'}, {...good,media_type:'image/svg+xml'},
    {...good,data:''}, {...good,data:'A'}, {...good,data:'AB=='}, {...good,data:'AAB='},
    {...good,data:'A=A='}, {...good,data:'A==='}, {...good,data:'AA==\n'},
    {...good,data:7}, {...good,path:'/tmp/x'}]) {
    const res = await post([{type:'image',source}]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain('image source');
  }
  const binary = Buffer.from([0x50,0x4b,3,4,0,0]).toString('base64'), latin1 = Buffer.from([0xe9,0x21]).toString('base64');
  for (const source of [{type:'url',url:'https://example.com/a.pdf'}, {type:'file',file_id:'file_1'},
    {type:'text',media_type:'text/html',data:'hello'}, {type:'text',media_type:'text/plain',data:''},
    {type:'base64',media_type:'application/pdf',data:'%%%'}, {type:'base64',data:'aGk='},
    {type:'base64',media_type:'audio/wav',data:binary}, {type:'base64',media_type:'text/plain',data:latin1}]) {
    const res = await post([{type:'document',source}]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain('document source');
  }
  const pdf = {type:'document',source:{...good,media_type:'application/pdf'}};
  for (const block of [{type:'image',source:good,url:'https://example.com/x'},
    {...pdf,title:5}, {...pdf,citations:{enabled:true}}, {...pdf,citations:{enabled:false,extra:true}}]) {
    expect((await post([block])).status).toBe(400);
  }
  expect((await post([{...pdf,source:{...pdf.source,data:'A'.repeat(256*1024)}}])).status).toBe(413);
  expect(await spawnCount()).toBe(0);
});
const argv = async (extra: object) => JSON.parse((await (await post('probe',extra)).json() as any).content[0].text).argv as string[];
test('passes request effort to the CLI and rejects other output_config', async () => {
  expect(await argv({output_config:{effort:'high'}})).toEqual(expect.arrayContaining(['--effort','high']));
  expect(await argv({})).not.toContain('--effort');
  for (const output_config of [{effort:'extreme'}, {}, null, {effort:'low',format:{}}])
    expect((await post('hi',{output_config})).status).toBe(400);
});
test('maps thinking to CLI flags, off unless requested', async () => {
  expect(await argv({})).toEqual(expect.arrayContaining(['--thinking','disabled']));
  expect(await argv({thinking:{type:'adaptive',display:'summarized'}})).toEqual(expect.arrayContaining(['--thinking','adaptive','--thinking-display','summarized']));
  expect(await argv({thinking:{type:'enabled',budget_tokens:2000}})).toEqual(expect.arrayContaining(['--thinking','enabled','--max-thinking-tokens','2000']));
  for (const thinking of [null, {type:'on'}, {type:'enabled',budget_tokens:'many'}, {type:'adaptive',display:'--model'}])
    expect((await post('hi',{thinking})).status).toBe(400);
});
test('accepts gateway sampling fields and passes full model ids through', async () => {
  expect((await post('hi',{temperature:0.2,top_p:0.9,top_k:5,stop_sequences:['X'],metadata:{user_id:'u'}})).status).toBe(200);
  expect(await argv({model:'claude-sonnet-5-5'})).toEqual(expect.arrayContaining(['--model','claude-sonnet-5-5']));
  for (const model of ['gpt-4', '--help', 'claude-x y', 7]) expect((await post('hi',{model})).status).toBe(400);
});
test('relays thinking blocks', async () => {
  const b: any = await (await post('thoughts')).json();
  expect(b.content).toEqual([{type:'thinking',thinking:'hm',signature:'sig'},{type:'text',text:'thoughts'}]);
  expect(await (await post('thoughts',{stream:true})).text()).toContain('thinking_delta');
});
const tools = [{name:'get_weather',description:'Get weather',input_schema:{type:'object',properties:{city:{type:'string'}}},type:'custom'}];
test('a tool call ends the turn with the client tool name', async () => {
  const started = Date.now();
  const b: any = await (await post('tooluse',{tools})).json();
  expect(b.content).toEqual([{type:'tool_use',id:'toolu_1',name:'get_weather',input:{city:'Lisbon'}}]);
  expect(b.stop_reason).toBe('tool_use');
  const body = await (await post('tooluse',{tools,stream:true})).text();
  expect(body).toContain('"name":"get_weather"'); expect(body).not.toContain('mcp__'); expect(body).toContain('event: message_stop');
  // The fixture, like the real CLI, stays alive after the call; the reply must not wait for it.
  expect(Date.now() - started).toBeLessThan(3000);
  // A call to a tool the client never offered is a broken turn, not something to relay.
  expect((await post('tooluse')).status).toBe(502);
  expect((await post('tooluse',{tools,tool_choice:{type:'none'}})).status).toBe(502);
});
test('offers the client tools to the child over MCP, for that turn only', async () => {
  const seen = JSON.parse(((await (await post('mcp',{tools})).json()) as any).content[0].text);
  expect(seen).toEqual({init:'2025-11-25',notified:202,unknown:-32601,tools:[{name:'get_weather',description:'Get weather',inputSchema:tools[0].input_schema}]});
  const config = (await argv({tools})).find(a => a.includes('mcpServers'))!;
  await sleep(300);
  expect((await fetch(JSON.parse(config).mcpServers.bridge.url,{method:'POST',body:'{}'})).status).toBe(404);
  expect(await argv({})).not.toContain('--mcp-config');
  for (const bad of [[{name:'x'}], [{name:'x',input_schema:{},type:'bash_20250124'}], {}])
    expect((await post('hi',{tools:bad})).status).toBe(400);
});
test('replays a history as one transcript, tool calls and results included', async () => {
  const messages = [{role:'user',content:'weather?'},
    {role:'assistant',content:[{type:'thinking',thinking:'t',signature:'s'},{type:'text',text:'checking'},{type:'tool_use',id:'c1',name:'get_weather',input:{city:'Lisbon'}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'c1',content:[{type:'text',text:'sunny'},{type:'image',source:{type:'base64',media_type:'image/png',data:'AA=='}}]},{type:'text',text:'thanks',cache_control:{type:'ephemeral'}}]}];
  const b: any = await (await post('',{messages,tools})).json();
  const tag = /<turn-([0-9a-f]{8}) /.exec(b.content[0].text)![1];
  // A new marker per request: content cannot know it in advance to forge a turn.
  expect(JSON.stringify(await (await post('',{messages,tools})).json())).not.toContain(tag);
  expect(b.content[0].text.replaceAll(`-${tag}`,'')).toEndWith(['<turn role="user">\nweather?\n</turn>',
    '<turn role="assistant">\nchecking\n<tool_call id="c1" name="mcp__bridge__get_weather">{"city":"Lisbon"}</tool_call>\n</turn>',
    '<turn role="user">\n<tool_result id="c1">\nsunny', '[image]', '</tool_result>\nthanks\n</turn>'].join('\n'));
  expect((await post('',{messages:[{role:'system',content:'x'}]})).status).toBe(400);
});
test('output after the reply cannot fail or crash an answered turn', async () => {
  expect((await post('noise')).status).toBe(200);
  expect(await (await post('noise',{stream:true})).text()).not.toContain('event: error');
  expect((await post('hello')).status).toBe(200);
});
test('rejects malformed tool blocks and unknown tool endpoints', async () => {
  for (const block of [{type:'tool_use',id:'c1',input:{}}, {type:'tool_use',name:'x',input:{}}, {type:'tool_result',content:'x'}])
    expect((await post([block])).status).toBe(400);
  for (const name of ['has space', 'a.b', 'x'.repeat(65)])
    expect((await post('hi',{tools:[{name,input_schema:{}}]})).status).toBe(400);
  expect((await fetch(`${base}/mcp/${crypto.randomUUID()}`,{method:'POST',body:'{}'})).status).toBe(404);
  expect(await spawnCount()).toBe(0);
});
test('answers with the first message, not a retry the CLI starts on its own', async () => {
  const b: any = await (await post('retry')).json();
  expect(b.stop_reason).toBe('max_tokens'); expect(JSON.stringify(b)).not.toContain('SECOND');
  expect(await (await post('retry',{stream:true})).text()).not.toContain('SECOND');
});
test('quota denial survives child exit', async () => {
  expect((await post('quota')).status).toBe(429);
  const res = await post('hi'); expect(res.status).toBe(429);
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(50);
});
test('quota denial without a reset time cools down briefly', async () => {
  const res = await post('quota_no_reset');
  expect(res.status).toBe(429);
  expect(Number(res.headers.get('retry-after'))).toBe(1);
});
test('a quota warning does not block later traffic', async () => {
  expect((await post('quota_warning')).status).toBe(200);
  expect((await post('hi')).status).toBe(200);
  expect((await post('hi')).status).toBe(200);
});
test('a late quota denial still finishes the turn, then cools down', async () => {
  expect((await post('quota_late')).status).toBe(200);
  // The notice follows the reply, so the client can have its answer before the bridge has read it.
  let res = await post('hi');
  for (let i = 0; i < 20 && res.status === 200; i++) { await sleep(10); res = await post('hi'); }
  expect(res.status).toBe(429);
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(3000);
});
test('does not report success on a late CLI failure', async () => {
  expect((await post('truncated')).status).toBe(502);
  const body = await (await post('truncated',{stream:true})).text();
  expect(body).toContain('event: error'); expect(body).not.toContain('event: message_stop');
});
test('rejects malformed, unsupported and unfinished CLI output', async () => {
  expect((await post('garbage')).status).toBe(502);
  expect((await post('nontext')).status).toBe(502);
  expect((await post('stray')).status).toBe(502);
  const failed = await post('error_result');
  expect(failed.status).toBe(502);
  expect(((await failed.json()) as any).error.message).toBe('Claude CLI error: API Error: boom');
});
test('missing executable fails once and frees the slot', async () => {
  const s = bridge('test',[`${import.meta.dir}/fixtures/no-such-cli`]);
  const at = await serve(s);
  try {
    expect((await fetch(`${at}/v1/messages`,{method:'POST',headers:{'x-api-key':'test'},
      body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content:'hi'}]})})).status).toBe(502);
    expect((await fetch(`${at}/v1/messages`,{method:'POST',headers:{'x-api-key':'test'},
      body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content:'hi'}]})})).status).toBe(502);
  } finally { s.closeAllConnections(); s.close(); }
});
test('client cancellation reaps the active child', async () => {
  const reader = (await post('disconnect',{stream:true})).body!.getReader();
  let data = '';
  let pid: string | undefined;
  while (!pid) {
    const part = await reader.read(); if (part.done) throw Error('Missing child PID');
    data += new TextDecoder().decode(part.value);
    pid = /"text":"(\d+)"/.exec(data)?.[1];
  }
  await reader.cancel();
  for (let i = 0; i < 100; i++) {
    try { process.kill(Number(pid),0); } catch (e: any) { expect(e.code).toBe('ESRCH'); return; }
    await sleep(10);
  }
  throw Error('Child still running');
});
// Reaping the direct child is asserted separately above; this covers the deadline's slot release.
test('turn timeout fails the turn and frees the slot', async () => {
  const s = start(100); const at = await serve(s);
  const call = (content: string) => fetch(`${at}/v1/messages`,{method:'POST',headers:{'x-api-key':'test'},
    body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content}]})});
  try {
    expect((await call('disconnect')).status).toBe(504);
    expect((await call('hello')).status).toBe(200);
  } finally { s.closeAllConnections(); s.close(); }
});
test('a descendant holding the stdout pipe cannot wedge a slot', async () => {
  const s = start(150); const at = await serve(s);
  const call = (content: string) => fetch(`${at}/v1/messages`,{method:'POST',headers:{'x-api-key':'test'},
    body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content}]})});
  try {
    const started = Date.now();
    // The fixture exits cleanly but leaves a grandchild on the inherited stdout, so 'close' never
    // fires. The end of the message ends the turn anyway, and the slot must come back.
    expect((await call('orphan')).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await call('hello')).status).toBe(200);
  } finally { s.closeAllConnections(); s.close(); }
});
test('a descendant of the child is killed with it', async () => {
  expect((await post('orphan')).status).toBe(200);
  const pid = Number(await readFile(join(dir,(await readdir(dir))[0]),'utf8'));
  expect(pid).toBeGreaterThan(0);
  // The fixture's `sleep 5` outlives it; only a kill aimed at the whole process group reaches it.
  const alive = () => { try { process.kill(pid,0); return true; } catch { return false; } };
  const started = Date.now();
  while (alive() && Date.now() - started < 2000) await new Promise(r => setTimeout(r,20));
  expect(alive()).toBe(false);
});
test('answers at the end of the message without waiting for the child to exit', async () => {
  const started = Date.now();
  expect((await post('linger')).status).toBe(200);
  expect(await (await post('linger',{stream:true})).text()).toContain('event: message_stop');
  expect(Date.now() - started).toBeLessThan(3000);
});
test('a cancelled queued request never starts', async () => {
  const slow = Array.from({length:16}, () => post('slow'));
  for (let i = 0; i < 100 && (await spawnCount()) < 16; i++) await sleep(10);
  expect(await spawnCount()).toBe(16);
  const queued = new AbortController();
  const waiting = fetch(url,{method:'POST',headers:{'x-api-key':'test'},signal:queued.signal,
    body:JSON.stringify({model:'haiku',max_tokens:32,messages:[{role:'user',content:'slow'}]})})
    .then(() => 'answered', () => 'aborted');
  await sleep(50);
  queued.abort();
  expect(await waiting).toBe('aborted');
  expect((await Promise.all(slow)).every(r => r.status === 200)).toBe(true);
  expect(await spawnCount()).toBe(16);
});
test('16 running and 32 waiting; 49th is busy', async () => {
  const statuses = await Promise.all(Array.from({length:49},async () => (await post('slow')).status));
  expect(statuses.sort((a,b) => a-b)).toEqual([...Array(48).fill(200),429]);
});
test('configured queue admits a burst of 24 and rejects the 25th', async () => {
  server.close();
  server = start(undefined, 8); url = `${await serve(server)}/v1/messages`;
  const replies = await Promise.all(Array.from({length:25}, () => post('slow')));
  expect(replies.filter(r => r.status === 200)).toHaveLength(24);
  const busy = replies.find(r => r.status === 429)!;
  expect(busy.headers.get('retry-after')).toBe('1');
  expect(await busy.json()).toMatchObject({error:{message:'Bridge busy'}});
});

// A bridge over several accounts; each one's "mode" file picks the fake CLI's scenario for it.
async function pool(modes: Record<string,string>, tokens: Record<string,string> = {}) {
  const root = await mkdtemp(join(tmpdir(),'accounts-')), list: Account[] = [];
  for (const [id, mode] of Object.entries(modes)) {
    const config = tokens[id] ? join(root,id) : join(root,id,'login');
    await mkdir(config,{recursive:true});
    if (mode) await writeFile(join(config,'mode'), mode);
    if (tokens[id]) await writeFile(join(config,'token'), tokens[id]);
    list.push(tokens[id] ? {id, config, token:join(config,'token')} : {id, config});
  }
  server.close();
  server = bridge('test',[process.execPath,`${import.meta.dir}/fixtures/fake-cli.ts`,'--spawns',dir],undefined,256*1024,undefined,list);
  url = `${await serve(server)}/v1/messages`;
  return root;
}
const who = async () => { const r = await post('probe'); expect(r.status).toBe(200); return JSON.parse(((await r.json()) as any).content[0].text); };
test('a rate-limited account hands the turn to the next one', async () => {
  const root = await pool({a:'quota', b:''});
  try {
    for (let i = 0; i < 3; i++) expect((await who()).account).toBe('b');
    // a failed once and is cooling down, so it is not asked again.
    expect(await spawnCount()).toBe(4);
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('when every account is limited the turn fails with the earliest reset', async () => {
  const root = await pool({a:'quota', b:'quota'});
  try {
    const res = await post('hi');
    expect(res.status).toBe(429); expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(50);
    expect((await post('hi')).status).toBe(429);
    expect(await spawnCount()).toBe(2);
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('turns go round the accounts', async () => {
  const root = await pool({a:'', b:''});
  try { expect(new Set([(await who()).account, (await who()).account])).toEqual(new Set(['a','b'])); }
  finally { await rm(root,{recursive:true,force:true}); }
});
test('a failed login is set aside until it is signed in again', async () => {
  const root = await pool({a:'noauth', b:''});
  try {
    for (let i = 0; i < 3; i++) expect((await who()).account).toBe('b');
    expect(await spawnCount()).toBe(4);
    const login = join(root,'a','login');
    await rm(join(login,'mode')); await writeFile(join(login,'.credentials.json'),'{}');
    const seen = new Set([(await who()).account, (await who()).account]);
    expect(seen.has('a')).toBe(true);
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('only one turn retries a failed login, then normal concurrency resumes', async () => {
  const root = await pool({a:'noauth'});
  try {
    expect((await post('hi')).status).toBe(502);
    const login = join(root,'a','login');
    await rm(join(login,'mode'));
    await writeFile(join(login,'.credentials.json'),'{}');
    const burst = async () => (await Promise.all([post('slow'), post('slow')])).map(r => r.status).sort();
    expect(await burst()).toEqual([200,503]);
    expect(await spawnCount()).toBe(2);
    expect(await burst()).toEqual([200,200]);
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('a token that cannot be read fails over to a healthy account', async () => {
  const root = await pool({a:'', b:''}, {a:'tok-a'});
  try {
    await rm(join(root,'a','token')); // the file vanished after the account was discovered
    // a is picked first and cannot read its token: the turn fails over to b.
    expect((await who()).account).toBe('b');
    // Rotation keeps landing on a, but it stays set aside and b answers every turn.
    for (let i = 0; i < 4; i++) expect((await who()).account).toBe('b');
    expect(await spawnCount()).toBe(5); // only b ever reached the CLI
    await writeFile(join(root,'a','token'),'tok-a');
    const seen = new Set([(await who()).account, (await who()).account]);
    expect(seen.has('tok-a')).toBe(true); // the token file is back: a is used at once
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('a late login failure does not park replacement credentials', async () => {
  const token = join(dir,'token');
  await writeFile(token,'old');
  const cli = [process.execPath, '-e', `
    await Bun.stdin.text();
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN === 'old') {
      const path = process.env.CLAUDE_CONFIG_DIR + '/token';
      await Bun.write(path, 'new');
      require('node:fs').utimesSync(path, 1, 1);
      console.log(JSON.stringify({type:'assistant', error:'authentication_failed'}));
    } else if (process.env.CLAUDE_CODE_OAUTH_TOKEN === 'new') {
      console.log(JSON.stringify({type:'result', result:'replacement reached'}));
    }
  `, '--'];
  server.close();
  server = bridge('test',cli,undefined,undefined,undefined,[{id:'a',config:dir,token}]);
  url = `${await serve(server)}/v1/messages`;
  expect((await post('hi')).status).toBe(502);
  expect(await (await post('hi')).text()).toContain('replacement reached');
});
test('only a failed login and nothing else left fails as a login error', async () => {
  const root = await pool({a:'noauth'});
  try {
    expect((await post('hi')).status).toBe(502);
    expect((await post('hi')).status).toBe(503);
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('a token reaches only the child of its own account', async () => {
  const root = await pool({t:'', b:''}, {t:'tok-1'});
  try {
    const seen = [await who(), await who()].sort((x, y) => String(x.account).localeCompare(String(y.account)));
    expect(seen.map(s => [s.account, s.oauth])).toEqual([['b',false],['tok-1',true]]);
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('accounts are found beside the login, and their deadlines read', async () => {
  const root = await mkdtemp(join(tmpdir(),'accounts-'));
  try {
    await mkdir(join(root,'login'),{recursive:true});
    await mkdir(join(root,'accounts','x'),{recursive:true}); await writeFile(join(root,'accounts','x','token'),'t');
    await mkdir(join(root,'accounts','y','login'),{recursive:true}); await mkdir(join(root,'accounts','Bad'));
    const found = accounts({CLAUDE_CONFIG_DIR:join(root,'login')});
    expect(found.map(a => a.id)).toEqual(['default','x','y']);
    expect(found[1].token).toBe(join(root,'accounts','x','token'));
    expect(found[2].config).toBe(join(root,'accounts','y','login'));
    await writeFile(join(root,'login','.credentials.json'),JSON.stringify({claudeAiOauth:{refreshTokenExpiresAt:1797970128992}}));
    expect(expiresAt(found[0])).toBe(1797970128992);
    expect(expiresAt(found[1])! - Date.now()).toBeGreaterThan(364 * 86_400_000);
    expect(expiresAt(found[2])).toBeUndefined();
  } finally { await rm(root,{recursive:true,force:true}); }
});
