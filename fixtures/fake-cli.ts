// Stands in for `claude -p --input-format stream-json`: one user message on stdin, stream-json rows
// on stdout. The scenario is chosen by how the prompt text ends.
const blocks: any[] = JSON.parse(await Bun.stdin.text()).message.content;
// An account's config dir may hold a "mode" file naming the scenario for every turn run on it.
const mode = process.env.CLAUDE_CONFIG_DIR ? await Bun.file(`${process.env.CLAUDE_CONFIG_DIR}/mode`).text().catch(() => '') : '';
const prompt = blocks.map(b => b.type === 'text' ? b.text : `[${b.type}]`).join('\n') + mode.trim();
const arg = (flag: string) => { const at = process.argv.indexOf(flag); return at > 0 ? process.argv[at+1] : undefined; };
if (arg('--spawns')) await Bun.write(`${arg('--spawns')}/p${process.pid}`, '');
const quota = (status: string, resetsAt: number) =>
  console.log(JSON.stringify({type:'rate_limit_event',rate_limit_info:{status,resetsAt}}));
const now = () => Math.floor(Date.now()/1000);
if (prompt.endsWith('quota')) { quota('rejected', now()+60); process.exit(1); }
if (prompt.endsWith('quota_no_reset')) { quota('rejected', now()-60); process.exit(1); }
if (prompt.endsWith('slow')) await Bun.sleep(400);
// A grandchild on the inherited stdout outlives this one, so 'close' never fires for the bridge.
// Its pid goes into this child's marker file so a test can check what became of it.
if (prompt.endsWith('orphan')) {
  const orphan = Bun.spawn(['sleep','5'], {stdout:'inherit', stderr:'inherit', stdin:'ignore'});
  if (arg('--spawns')) await Bun.write(`${arg('--spawns')}/p${process.pid}`, String(orphan.pid));
}
// What the real CLI prints for an expired, revoked or missing login, without calling the API.
if (prompt.endsWith('noauth')) {
  console.log(JSON.stringify({type:'assistant',error:'authentication_failed',message:{role:'assistant',content:[{type:'text',text:'Not logged in'}]}}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,result:'Not logged in'}));
  process.exit(1);
}
if (prompt.endsWith('garbage')) { console.log('not json'); process.exit(1); }
// A request the API refused: no message at all, only a failed result row carrying the CLI's error line.
if (prompt.endsWith('error_result')) { console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,result:'API Error: boom'})); process.exit(1); }
const event = (event: object) => console.log(JSON.stringify({type:'stream_event',event}));
const start = () => event({type:'message_start',message:{type:'message',role:'assistant',content:[],usage:{input_tokens:10}}});
const finish = (stop_reason: string) => { event({type:'message_delta',delta:{stop_reason},usage:{output_tokens:2}}); event({type:'message_stop'}); };
start();
if (prompt.endsWith('nontext')) {
  event({type:'content_block_start',index:0,content_block:{type:'server_tool_use',id:'t1',name:'web_search',input:{}}});
  process.exit(0);
}
// A tool call, as the real CLI streams it: prefixed name, arguments in fragments. A real CLI would
// then try to run the tool and start another request; the bridge must already have answered.
if (prompt.endsWith('tooluse')) {
  event({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_1',name:'mcp__bridge__get_weather',input:{}}});
  event({type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"city":'}});
  event({type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'"Lisbon"}'}});
  event({type:'content_block_stop',index:0});
  finish('tool_use');
  await Bun.sleep(10_000);
}
// A thinking block ahead of the text shifts the text block to index 1, as a real reasoning turn would.
const at = prompt.endsWith('thoughts') ? 1 : 0;
if (at) {
  event({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'',signature:''}});
  event({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'hm'}});
  event({type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'sig'}});
  event({type:'content_block_stop',index:0});
}
event({type:'content_block_start',index:at,content_block:{type:'text',text:''}});
if (prompt.endsWith('disconnect')) {
  event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:String(process.pid)}});
  await Bun.sleep(10_000);
}
const mcpUrl = arg('--mcp-config') && JSON.parse(arg('--mcp-config')!).mcpServers.bridge.url;
const rpc = async (body: object) => (await fetch(mcpUrl, {method:'POST', body:JSON.stringify({jsonrpc:'2.0',...body})}));
let echo = prompt;
if (prompt.includes('inspect-media')) echo = JSON.stringify(blocks);
if (prompt.endsWith('probe')) echo = JSON.stringify({argv:process.argv.slice(4), tokens:process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? null,
  system:arg('--system-prompt-file') ? await Bun.file(arg('--system-prompt-file')!).text() : null,
  secret:'BRIDGE_SECRET' in process.env, oauth:'CLAUDE_CODE_OAUTH_TOKEN' in process.env, account:process.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CONFIG_DIR?.split('/').at(-2) ?? null, config:'CLAUDE_CONFIG_DIR' in process.env});
// What a real CLI does with the MCP endpoint: handshake, an unknown probe method, then the tool list.
if (prompt.endsWith('mcp')) echo = JSON.stringify({
  init:(await (await rpc({id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}})).json() as any).result.protocolVersion,
  notified:(await rpc({method:'notifications/initialized'})).status,
  unknown:(await (await rpc({id:2,method:'server/discover'})).json() as any).error.code,
  tools:(await (await rpc({id:3,method:'tools/list'})).json() as any).result.tools});
// A delta for a block that never started: the bridge must fail the turn, not drop the text.
if (prompt.endsWith('stray')) event({type:'content_block_delta',index:5,delta:{type:'text_delta',text:'lost'}});
event({type:'content_block_delta',index:at,delta:{type:'text_delta',text:echo}});
if (prompt.endsWith('truncated')) process.exit(1);
event({type:'content_block_stop',index:at});
finish(prompt.endsWith('retry') ? 'max_tokens' : 'end_turn');
if (prompt.endsWith('quota_warning')) quota('allowed_warning', now()+7200);
if (prompt.endsWith('quota_late')) quota('rejected', now()+7200);
// Noise after the reply is complete must not turn an answered turn into a failure.
if (prompt.endsWith('noise')) console.log('not json');
// A real CLI answers a reply cut at max_tokens by asking again on its own; the bridge must not relay that.
if (prompt.endsWith('retry')) {
  start(); event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
  event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'SECOND'}}); event({type:'content_block_stop',index:0}); finish('end_turn');
}
console.log(JSON.stringify({type:'result',subtype:'success'}));
// A real CLI keeps running for a while after its result row; the bridge must not wait for it.
if (prompt.endsWith('linger')) await Bun.sleep(10_000);
