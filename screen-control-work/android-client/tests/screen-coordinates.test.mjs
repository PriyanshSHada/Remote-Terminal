import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/screen-coordinates.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { normalizeScreenPoint } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
test('maps and clamps touches to the visible desktop image', () => {
  const rect = { left: 10, top: 20, width: 200, height: 100 };
  assert.deepEqual(normalizeScreenPoint(110, 70, rect), { x: .5, y: .5 });
  assert.deepEqual(normalizeScreenPoint(-10, 500, rect), { x: 0, y: 1 });
  assert.equal(normalizeScreenPoint(10, 10, { ...rect, width: 0 }), undefined);
  assert.equal(normalizeScreenPoint(NaN, 10, rect), undefined);
});
