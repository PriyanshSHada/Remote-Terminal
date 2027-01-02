import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(new URL('../src/speech-text.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { speechText } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

test('speech omits formatting while retaining words from the reply', () => {
  assert.equal(speechText('**नमस्ते** और \\*\\*bold\\*\\* [देखें](https://example.com)'), 'नमस्ते और bold देखें');
  assert.equal(speechText('# Title\n- `hello`\n```js\ncode\n```'), 'Title\nhello\ncode');
});
