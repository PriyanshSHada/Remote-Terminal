import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/agent-command.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { buildCompletionCommand, findCommandCompletion } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
const marker = 'RTDONE_0123456789abcdef0123456789abcdef';

test('probe detects real shell output and preserves original command text', () => {
  const command = `printf '%s' "hello 'world'"`;
  const probe = buildCompletionCommand(command, false, marker);
  assert.ok(!probe.includes(marker));
  const output = execFileSync('sh', ['-c', probe], { encoding: 'utf8' });
  assert.equal(findCommandCompletion(output, marker), "hello 'world'");
  assert.equal(findCommandCompletion(`echo ${probe}\n`, marker), undefined);
});

test('incomplete markers do not falsely finish a command', () => {
  assert.equal(findCommandCompletion(`output\n${marker}`, marker), undefined);
  assert.equal(findCommandCompletion(`output\n${marker}\n`, marker), 'output');
  assert.throws(() => buildCompletionCommand('echo hi', false, 'invalid'));
  assert.ok(!buildCompletionCommand('dir', true, marker).includes(marker));
});
