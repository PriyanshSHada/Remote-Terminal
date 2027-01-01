import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/system-usage.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { parseSystemSample, formatRate } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

test('labels desktop positional system reports and preserves zero readings', () => {
  assert.deepEqual(parseSystemSample([13.5, 0, 99, 1024, 0]), {
    cpu: 13.5, memory: 0, disk: 99, download: 1024, upload: 0
  });
  assert.equal(formatRate(1024), '1 KiB/s');
  assert.equal(formatRate(0), '0 B/s');
});

test('handles missing or invalid readings without inventing values', () => {
  assert.equal(parseSystemSample([1, 2]), undefined);
  assert.equal(parseSystemSample({ cpuPercent: 20 }), undefined);
  assert.deepEqual(parseSystemSample([null, -1, 101, Infinity, '12']), {
    cpu: null, memory: null, disk: null, download: null, upload: null
  });
  assert.equal(formatRate(null), 'Not reported');
});
