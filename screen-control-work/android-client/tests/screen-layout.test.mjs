import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/screen-layout.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { readControlLayout, moveControl, DEFAULT_CONTROL_POSITIONS, readMouseSensitivity, moveTrackpadPointer } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
test('restores valid positions and safely falls back for corrupt saved controls', () => {
  const layout = readControlLayout('{"up":{"x":32,"y":44},"left":{"x":-10,"y":90},"right":{"x":"bad","y":20}}');
  assert.deepEqual(layout.up, { x: 32, y: 44 });
  assert.deepEqual(layout.left, DEFAULT_CONTROL_POSITIONS.left);
  assert.deepEqual(layout.right, DEFAULT_CONTROL_POSITIONS.right);
  assert.deepEqual(readControlLayout('bad').keyboard, DEFAULT_CONTROL_POSITIONS.keyboard);
});
test('keeps the whole control inside the viewport and scales positions on resize', () => {
  const bounds = { left: 20, top: 10, width: 800, height: 400 };
  assert.deepEqual(moveControl(420, 210, bounds, { width: 100, height: 40 }), { x: 50, y: 50 });
  assert.deepEqual(moveControl(-100, 1000, bounds, { width: 80, height: 40 }), { x: 5, y: 95 });
  assert.equal(moveControl(1, 2, { ...bounds, width: 0 }, { width: 1, height: 1 }), undefined);
});

test('mouse sensitivity changes trackpad movement, persists valid values and clamps the pointer', () => {
  assert.equal(readMouseSensitivity(null), 100);
  assert.equal(readMouseSensitivity('25'), 25);
  assert.equal(readMouseSensitivity('250'), 250);
  assert.equal(readMouseSensitivity('nan'), 100);
  assert.equal(readMouseSensitivity('999'), 100);
  assert.deepEqual(moveTrackpadPointer({ x: .5, y: .5 }, 10, -10, 100, 100, 50), { x: .55, y: .45 });
  assert.deepEqual(moveTrackpadPointer({ x: .5, y: .5 }, 50, -50, 100, 100, 250), { x: 1, y: 0 });
  assert.equal(moveTrackpadPointer({ x: .5, y: .5 }, 1, 1, 0, 100, 100), undefined);
});
