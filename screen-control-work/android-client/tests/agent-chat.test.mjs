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
