// Error-assertion guards adapted from OpenClaw Enterprise at 343722dea6f150b3c4943fbbda334898624a66aa.
// Source: eslint.config.ts. MIT notice: .agents/skills/LICENSE.openclaw-enterprise.
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const assertCallee = [
  "[callee.object.name='assert']",
  "[callee.object.type='MemberExpression'][callee.object.property.name='assert']",
  "[callee.object.object.name='assert'][callee.object.property.name='strict']",
];
const assertMethod = [
  '[callee.property.name=/^(rejects|throws)$/]',
  '[callee.computed=true][callee.property.value=/^(rejects|throws)$/]',
];
// RegExps that match String(error), "Name: message", for every error (every built-in error name
// ends in "Error").
const catchAllPatterns = [
  '.',
  '.*',
  '.+',
  '.*?',
  '.+?',
  '[\\s\\S]',
  '[\\s\\S]*',
  '[\\s\\S]+',
  '[^]',
  '[^]*',
  '[^]+',
  '(?:)',
  '^',
  '$',
  'Error',
];
const weakMatcher = [
  '[arguments.length<2]',
  "[arguments.1.type='TemplateLiteral']",
  '[arguments.1.value=type(string)]',
  "[arguments.1.type='Identifier'][arguments.1.name='undefined']",
  "[arguments.1.type='UnaryExpression'][arguments.1.operator='void']",
  "[arguments.1.type='BinaryExpression'][arguments.1.operator='+']",
  "[arguments.1.type='Literal'][arguments.1.raw='null']",
  "[arguments.1.type='Identifier'][arguments.1.name=/^(Error|Object)$/]",
  "[arguments.1.type='ArrowFunctionExpression'][arguments.1.body.raw='true']",
  "[arguments.1.body.type='BlockStatement'][arguments.1.body.body.length=1][arguments.1.body.body.0.argument.raw='true']",
  ...catchAllPatterns.map((pattern) => `[arguments.1.regex.pattern=${JSON.stringify(pattern)}]`),
];
const weakAssertSelector = `CallExpression:matches(${assertCallee.join(', ')}):matches(${assertMethod.join(', ')}):matches(${weakMatcher.join(', ')})`;
// weakAssertSelector matches the callee by name, so keep node:assert bound to `assert` in tests.
const assertModule = String.raw`/^(node:)?assert(\/strict)?$/`;
const assertRebindSelector = [
  `ImportDeclaration[source.value=${assertModule}] > :matches(ImportDefaultSpecifier, ImportNamespaceSpecifier):not([local.name='assert'])`,
  `ImportDeclaration[source.value=${assertModule}] > ImportSpecifier[imported.name=/^(rejects|throws|strict|default)$/]:not([local.name='assert'])`,
  `VariableDeclarator[init.callee.name='require'][init.arguments.0.value=${assertModule}][id.type='Identifier']:not([id.name='assert'])`,
  `VariableDeclarator:matches([init.callee.name='require'][init.arguments.0.value=${assertModule}], [init.type='Identifier'][init.name='assert']) > ObjectPattern > Property[key.name=/^(rejects|throws|strict)$/]:not([value.name='assert'])`,
  "VariableDeclarator[init.type='Identifier'][init.name='assert'][id.type='Identifier']",
  "VariableDeclarator[init.type='MemberExpression'][init.object.name='assert'][init.property.name=/^(strict|rejects|throws)$/]",
].join(', ');
const weakAssertMessage =
  'Name the expected error as the second argument: an error class narrower than Error, a { name, message, code } object (a RegExp value there tests that property), or a validation function that checks the error; not nothing, only a message, null, Error, Object, an always-true function or a catch-all RegExp. A bare RegExp is tested against String(error), "Name: message".';

const unusedBindings = {
  argsIgnorePattern: '^_',
  caughtErrorsIgnorePattern: '^_',
  varsIgnorePattern: '^_',
  ignoreRestSiblings: true,
};

export default defineConfig(
  globalIgnores([
    '**/node_modules/**',
    '**/dist/**',
    '**/coverage/**',
    'vendor/agentbox-provider-sdk/index.mjs',
  ]),
  {
    files: ['**/*.{js,mjs,cjs,ts}'],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
    rules: {
      curly: ['error', 'all'],
      'one-var': ['error', 'never'],
      'no-unused-vars': ['error', unusedBindings],
    },
  },
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommended],
    rules: { '@typescript-eslint/no-unused-vars': ['error', unusedBindings] },
  },
  {
    files: ['test/**/*.{ts,mjs}'],
    rules: {
      // Name-based selectors catch common false-positive error assertions; they
      // cannot prove that a custom matcher distinguishes the intended failure.
      'no-restricted-syntax': [
        'error',
        { selector: weakAssertSelector, message: weakAssertMessage },
        {
          selector: assertRebindSelector,
          message:
            'Bind node:assert as assert and call assert.rejects/assert.throws directly so error assertions stay visible to the guard.',
        },
      ],
      'no-restricted-properties': [
        'error',
        ...['test', 'describe', 'it'].map((object) => ({
          object,
          property: 'only',
          message:
            'Remove focused-only test selection before committing; it can hide the rest of the suite.',
        })),
      ],
    },
  },
);
