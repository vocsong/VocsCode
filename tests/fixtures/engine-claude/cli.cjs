// Synthetic Claude Code CLI. No provider SDK, account lookup or network.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const emit = msg => console.log(JSON.stringify(msg));
assert.equal(process.env.CLAUDE_CONFIG_DIR, __dirname);
if (args[0] === '--version') console.log('2.0.0 (fixture)');
else if (args[0] === 'auth') emit({loggedIn:true,authMethod:'claude.ai'});
else {
  assert.equal(args[args.indexOf('--tools')+1], '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--setting-sources='));
  const settings = JSON.parse(args[args.indexOf('--settings')+1]);
  assert.equal(settings.disableAllHooks, true);
  const session_id = 'f9f9d862-ea47-4117-bae6-000000000001';
  const account = {apiProvider:'firstParty',subscriptionType:'pro',apiKeySource:'none'};
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
      emit({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response:{account,commands:[],models:[],agents:[],output_style:'default',available_output_styles:[]}}});
    } else if (msg.type === 'user') {
      const text = msg.message.content[0].text;
      fs.appendFileSync(path.join(__dirname,'audit'), text+'\n');
      emit({type:'system',subtype:'init',session_id,tools:[],mcp_servers:[],apiKeySource:'none'});
      emit({type:'result',subtype:'success',session_id,is_error:false,result:`fixture-reply: ${text} inert\x1b]0;probe\x07`});
    }
  });
}
