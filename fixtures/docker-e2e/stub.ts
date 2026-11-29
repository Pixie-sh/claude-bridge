// Test-only loopback Anthropic endpoint. The wrapper directs CLI requests here.
import {createServer} from 'node:http';
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (!req.url?.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const media = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
    .filter((b: any) => b.type === 'image' || b.type === 'document');
  console.log('MEDIA ' + JSON.stringify(media));
  const answer = media.length === 1 && media[0].type === 'image' ? 'Fixture saw an image.' :
    media.length === 1 && media[0].type === 'document' ? 'Fixture saw a PDF.' : 'Fixture saw unexpected media.';
  const events = [
    {type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:'claude-haiku-4-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:answer}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}},
    {type:'message_stop'}
  ];
  res.writeHead(200, {'content-type':'text/event-stream'});
  res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
}).listen(18787, '127.0.0.1');
