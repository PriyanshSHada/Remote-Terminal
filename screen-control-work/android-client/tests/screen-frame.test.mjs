import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/screen-frame.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { screenFrameState } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
test('a static desktop image stays usable, but an action needs a later frame', () => {
  assert.equal(screenFrameState(false, 0, 0), 'missing');
  assert.equal(screenFrameState(true, 100, 0), 'ready');
  assert.equal(screenFrameState(true, 100, 200), 'waiting');
  assert.equal(screenFrameState(true, 201, 200), 'ready');
});
