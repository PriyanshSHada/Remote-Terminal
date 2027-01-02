import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/agent-command.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { buildCompletionCommand, findCommandCompletion, hasDesktopCommandBlock } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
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

test('a background command still returns the completion marker', () => {
  const probe = buildCompletionCommand('true &', false, marker);
  assert.doesNotMatch(probe, /&\s*;/);
  assert.notEqual(findCommandCompletion(execFileSync('sh', ['-c', probe], { encoding: 'utf8' }), marker), undefined);
  const quoted = buildCompletionCommand("printf '%s' 'a&'", false, marker);
  assert.equal(findCommandCompletion(execFileSync('sh', ['-c', quoted], { encoding: 'utf8' }), marker), 'a&');
  const escaped = buildCompletionCommand('printf %s \\&', false, marker);
  assert.equal(findCommandCompletion(execFileSync('sh', ['-c', escaped], { encoding: 'utf8' }), marker), '&');
});

test('desktop blocked-command notice completes without a shell marker', () => {
  assert.equal(hasDesktopCommandBlock('\n● This command is blocked (rm -rf)\n'), true);
  assert.equal(hasDesktopCommandBlock('\n● This command is blocked'), false);
  assert.equal(hasDesktopCommandBlock('The string This command is blocked appears in ordinary output\n'), false);
});
