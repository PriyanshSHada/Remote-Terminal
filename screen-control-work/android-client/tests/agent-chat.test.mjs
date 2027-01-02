import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/ai-agent.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { runCodingAgent } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

test('offline chat keeps prior context and does not expose desktop tools', async () => {
  let request;
  const replies = [];
  await runCodingAgent('What did I say?', '', 'Linux', {protocol: 'openai', baseUrl: 'https://example.test', model: 'test'},
    async payload => { request = payload; return {choices: [{message: {role: 'assistant', content: 'You said hello.'}}]}; },
    async () => { throw new Error('Offline chat must not execute desktop tools'); },
    () => {}, reply => replies.push(reply), () => false, 'User: hello', false);
  assert.deepEqual(request.tools, []);
  assert.match(request.messages[0].content, /User: hello/);
  assert.match(request.messages[0].content, /desktop is offline/i);
  assert.deepEqual(replies, ['You said hello.']);
});

test('connected agent retains desktop tools for approved actions', async () => {
  let request;
  await runCodingAgent('Hello', '', 'Linux', {protocol: 'openai', baseUrl: 'https://example.test', model: 'test'},
    async payload => { request = payload; return {choices: [{message: {role: 'assistant', content: 'Hello!'}}]}; },
    async () => '', () => {}, () => {}, () => false);
  assert.ok(request.tools.some(tool => tool.function.name === 'run_command'));
});

test('voice conversation requests brief replies and gives detail on request', async () => {
  let request;
  await runCodingAgent('Hello', '', 'Linux', {protocol: 'openai', baseUrl: 'https://example.test', model: 'test'},
    async payload => { request = payload; return {choices: [{message: {role: 'assistant', content: 'Hello!'}}]}; },
    async () => '', () => {}, () => {}, () => false, '', true, false, false, '', true);
  assert.match(request.messages[0].content, /one or two short, natural sentences/i);
  assert.match(request.messages[0].content, /user asks for detail.*requested depth/i);
});

test('automatic mode directs the model to execute tools without approval', async () => {
  const requests = [];
  const actions = [];
  await runCodingAgent('Show the directory', '', 'Linux', {protocol: 'openai', baseUrl: 'https://example.test', model: 'test'},
    async payload => {
      requests.push(payload);
      return requests.length === 1
        ? {choices: [{message: {role: 'assistant', tool_calls: [{id: 'call-1', type: 'function', function: {name: 'run_command', arguments: JSON.stringify({command: 'ls', reason: 'List files'})}}]}}]}
        : {choices: [{message: {role: 'assistant', content: 'Done.'}}]};
    },
    async (name, args) => { actions.push([name, args.command]); return 'The shell returned.'; },
    () => {}, () => {}, () => false, '', true, true);
  assert.deepEqual(actions, [['run_command', 'ls']]);
  assert.match(requests[0].messages[0].content, /runs requested commands automatically/i);
  assert.doesNotMatch(requests[0].tools.find(tool => tool.function.name === 'run_command').function.description, /approv/i);
  assert.ok(requests[1].messages.some(message => message.role === 'tool' && message.content === 'The shell returned.'));
});


test('screen tools are opt-in and screenshots are supplied as image content', async () => {
  const snapshots = [];
  await runCodingAgent('Look at the screen', '', 'Linux', {protocol: 'openai', baseUrl: 'https://example.test', model: 'vision'},
    async payload => {
      snapshots.push(JSON.parse(JSON.stringify(payload)));
      return snapshots.length === 1
        ? {choices: [{message: {role: 'assistant', tool_calls: [{id: 'view-1', type: 'function', function: {name: 'view_screen', arguments: '{}'}}]}}]}
        : {choices: [{message: {role: 'assistant', content: 'I can see it.'}}]};
    },
    async () => 'SCREEN_JPEG:data:image/jpeg;base64,YWJj', () => {}, () => {}, () => false, '', true, true, true);
  assert.ok(snapshots[0].tools.some(tool => tool.function.name === 'view_screen'));
  assert.ok(snapshots[0].tools.some(tool => tool.function.name === 'screen_action'));
  assert.match(snapshots[0].messages[0].content, /screen-sharing indicator.*must remain open/i);
  assert.equal(snapshots[1].messages.at(-1).content[1].image_url.url, 'data:image/jpeg;base64,YWJj');
  assert.equal(snapshots[1].messages.at(-2).content, 'Screenshot attached in the next user message.');
});


test('a permitted live screenshot accompanies the first request and keeps the task across later screenshots', async () => {
  const snapshots = [];
  await runCodingAgent('Describe this screen', '', 'Linux', {protocol: 'openai', baseUrl: 'https://example.test', model: 'vision'},
    async payload => {
      snapshots.push(JSON.parse(JSON.stringify(payload)));
      return snapshots.length === 1
        ? {choices: [{message: {role: 'assistant', tool_calls: [{id: 'view-1', type: 'function', function: {name: 'view_screen', arguments: '{}'}}]}}]}
        : {choices: [{message: {role: 'assistant', content: 'Done.'}}]};
    }, async () => 'SCREEN_JPEG:data:image/jpeg;base64,ZGVm', () => {}, () => {}, () => false,
    '', true, true, true, 'data:image/jpeg;base64,YWJj');
  assert.match(snapshots[0].messages[1].content[0].text, /Describe this screen/);
  assert.equal(snapshots[0].messages[1].content[1].image_url.url, 'data:image/jpeg;base64,YWJj');
  assert.equal(snapshots[1].messages[1].content, 'Describe this screen');
  assert.equal(snapshots[1].messages.at(-1).content[1].image_url.url, 'data:image/jpeg;base64,ZGVm');
});
