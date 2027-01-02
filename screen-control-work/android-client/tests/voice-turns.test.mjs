import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/voice-turns.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { runVoiceTurns } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

test('listens again only after the spoken reply finishes', async () => {
  const events = [];
  let active = true;
  let turns = 0;
  await runVoiceTurns({
    active: () => active, visible: () => true,
    listen: async () => { events.push('listen'); return `hello ${++turns}`; },
    submit: async text => { events.push(`send ${text}`); return 'reply'; },
    speak: async () => { events.push('speak'); return true; },
    wait: async () => { events.push('wait'); if (turns === 2) active = false; }
  });
  assert.deepEqual(events, ['listen', 'send hello 1', 'speak', 'wait', 'listen', 'send hello 2', 'speak', 'wait']);
});

test('does not send a transcript after the user stops or app backgrounds', async () => {
  let active = true;
  let sent = 0;
  const base = { active: () => active, visible: () => true, listen: async () => { active = false; return 'hello'; }, submit: async () => { sent++; return 'reply'; }, speak: async () => true, wait: async () => {} };
  await runVoiceTurns(base);
  assert.equal(sent, 0);
  active = true;
  let visible = true;
  await assert.rejects(runVoiceTurns({ ...base, visible: () => visible, listen: async () => { visible = false; return 'hello'; } }), /background/);
  assert.equal(sent, 0);
});

test('stops instead of reopening the microphone when playback is interrupted', async () => {
  let listens = 0;
  await assert.rejects(runVoiceTurns({ active: () => true, visible: () => true, listen: async () => { listens++; return 'hello'; }, submit: async () => 'reply', speak: async () => false, wait: async () => {} }), /stopped/);
  assert.equal(listens, 1);
});

test('keeps listening after silence without sending an empty message', async () => {
  const events = [];
  let active = true;
  let listens = 0;
  await runVoiceTurns({
    active: () => active, visible: () => true,
    listen: async () => { events.push('listen'); return ++listens < 3 ? '' : 'hello'; },
    submit: async text => { events.push(`send ${text}`); return 'reply'; },
    speak: async () => { events.push('speak'); return true; },
    wait: async () => { events.push('wait'); if (listens === 3) active = false; }
  });
  assert.deepEqual(events, ['listen', 'wait', 'listen', 'wait', 'listen', 'send hello', 'speak', 'wait']);
});

test('an interruption becomes the next message without waiting for another listening turn', async () => {
  const events = [];
  let active = true;
  let replies = 0;
  await runVoiceTurns({
    active: () => active, visible: () => true,
    listen: async () => { events.push('listen'); return 'first'; },
    submit: async text => { events.push(`send ${text}`); return 'reply'; },
    speak: async () => { events.push('speak'); return ++replies === 1 ? { transcript: 'wait please' } : true; },
    wait: async () => { active = false; }
  });
  assert.deepEqual(events, ['listen', 'send first', 'speak', 'send wait please', 'speak']);
});

test('continues the conversation after a request fails', async () => {
  let active = true;
  let turns = 0;
  const events = [];
  await runVoiceTurns({
    active: () => active, visible: () => true,
    listen: async () => ++turns === 1 ? 'नमस्ते' : 'try again',
    submit: async text => { events.push(`send ${text}`); return turns === 1 ? undefined : 'Done'; },
    speak: async text => { events.push(`speak ${text}`); return true; },
    wait: async () => { if (turns === 2) active = false; }
  });
  assert.match(events[1], /माफ़ कीजिए/);
  assert.deepEqual(events.slice(2), ['send try again', 'speak Done']);
});

test('keeps listening after a submission throws', async () => {
  let active = true;
  let turns = 0;
  const events = [];
  await runVoiceTurns({
    active: () => active, visible: () => true,
    listen: async () => ++turns === 1 ? 'run command' : 'hello again',
    submit: async text => { events.push(`send ${text}`); if (turns === 1) throw new Error('command failed'); return 'ready'; },
    speak: async text => { events.push(`speak ${text}`); return true; },
    wait: async () => { if (turns === 2) active = false; }
  });
  assert.match(events[1], /request failed/i);
  assert.deepEqual(events.slice(2), ['send hello again', 'speak ready']);
});
