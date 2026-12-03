import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const root = fileURLToPath(new URL('../', import.meta.url));
const eslint = new ESLint({ cwd: root });

async function lint(source) {
  const [result] = await eslint.lintText(source, { filePath: 'test/guard-fixture.test.mjs' });
  assert.equal(result.fatalErrorCount, 0, JSON.stringify(result.messages));
  return result.messages;
}

test('error assertions reject missing, broad, and always-successful matchers', async () => {
  const weakArguments = [
    '',
    ", 'expected failure'",
    ', `expected failure`',
    ', null',
    ', undefined',
    ', void 0',
    ', Error',
    ', Object',
    ', () => true',
    ', () => { return true; }',
    ', /.*/',
    ', /Error/',
    ', /[\\s\\S]+/',
  ];
  for (const method of ['throws', 'rejects']) {
    for (const matcher of weakArguments) {
      const source = `import assert from 'node:assert/strict';
        assert.${method}(() => { throw new TypeError('invalid input'); }${matcher});`;
      const messages = await lint(source);
      assert.equal(
        messages.filter((message) => message.ruleId === 'no-restricted-syntax').length,
        1,
        source,
      );
    }
  }
});

test('assertion imports and aliases cannot hide throws or rejects from the guard', async () => {
  const sources = [
    "import check from 'node:assert/strict'; check.throws(() => {});",
    "import { throws } from 'node:assert'; throws(() => {});",
    "import { strict as check } from 'node:assert'; check.throws(() => {});",
    "const check = require('node:assert'); check.throws(() => {});",
    "import assert from 'node:assert/strict'; const check = assert; check.throws(() => {});",
    "import assert from 'node:assert/strict'; const { rejects } = assert; rejects(() => {});",
    "import assert from 'node:assert/strict'; const rejects = assert.rejects; rejects(() => {});",
  ];
  for (const source of sources) {
    const messages = await lint(source);
    assert.equal(
      messages.filter((message) => message.ruleId === 'no-restricted-syntax').length,
      1,
      source,
    );
  }
});

test('specific error classes, properties, patterns, and validation functions remain usable', async () => {
  const matchers = [
    'TypeError',
    "{ name: 'Error', code: 'ENOENT' }",
    '{ message: /missing file/ }',
    '/invalid input/',
    "(error) => error instanceof TypeError && error.message === 'invalid input'",
  ];
  for (const matcher of matchers) {
    for (const callee of ['assert.throws', 'assert["rejects"]', 'assert.strict.throws']) {
      const source = `import assert from 'node:assert';
        ${callee}(() => { throw new TypeError('invalid input'); }, ${matcher});`;
      assert.deepEqual(await lint(source), [], source);
    }
  }
});

test('focused node:test suites cannot silently narrow committed verification', async () => {
  for (const name of ['test', 'describe', 'it']) {
    const source = `import { ${name} } from 'node:test'; ${name}.only('focused', () => {});`;
    const messages = await lint(source);
    assert.equal(
      messages.filter((message) => message.ruleId === 'no-restricted-properties').length,
      1,
      source,
    );
  }
  assert.deepEqual(
    await lint("import test from 'node:test'; test('complete suite', () => {});"),
    [],
  );
});
