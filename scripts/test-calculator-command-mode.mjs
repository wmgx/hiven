#!/usr/bin/env node

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const localModules = new Map()
for (const name of ['unitConversion', 'chineseNumeral', 'radixAnswer', 'thousandsAnswer', 'mathCore']) {
  const localModule = { exports: {} }
  vm.runInNewContext(ts.transpileModule(readFileSync(`src/plugins/calculator/${name}.ts`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, esModuleInterop: true },
  }).outputText, { require, BigInt, Number, Math, String, RegExp, isFinite, isNaN, module: localModule, exports: localModule.exports })
  localModules.set(`./${name}`, localModule.exports)
}
const source = readFileSync('src/plugins/calculator/index.ts', 'utf8')
const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2023,
    esModuleInterop: true,
  },
}).outputText

const module = { exports: {} }
const context = vm.createContext({
  Number,
  Math,
  String,
  RegExp,
  isFinite,
  isNaN,
  require(id) {
    if (localModules.has(id)) return localModules.get(id)
    if (id === './locales/en.json' || id === './locales/zh.json') {
      return JSON.parse(readFileSync(`src/plugins/calculator/${id.slice(2)}`, 'utf8'))
    }
    if (id === './CalculatorSurface') return { CalculatorSurface: () => null }
    if (id === './style.css') return {}
    if (id === '@hiven/plugin') return {
      definePlugin: (definition) => definition,
      textOutput: (text) => ({ output: { kind: 'text', text } }),
      textError: (text) => ({ output: { kind: 'error', text } }),
    }
    return require(id)
  },
  module,
  exports: module.exports,
})

vm.runInContext(transpiled, context, { filename: 'calculator.js' })

const { calculateExpression, calculateValue } = localModules.get('./mathCore')

const plugin = module.exports.default
assert.equal(plugin.commands, undefined, 'legacy commands adapter is gone')
const command = plugin.tools?.find((item) => item.id === 'calculator.run')
const sumCommand = plugin.tools?.find((item) => item.id === 'calculator.sum')
assert.ok(command, 'calculator should expose calculator.run tool')
assert.ok(sumCommand, 'calculator should expose calculator.sum tool')

function toolContext(text) {
  return {
    input: { text, source: 'all' },
    params: {},
    t: (key) => key,
    // No panel host in this harness: the tool falls back to plain text output.
    api: { dispatchEffects: () => ({ errors: ['no panel host'] }) },
    output: {
      text: (value) => ({ kind: 'text', text: value }),
      replaceActiveText: (value) => ({ kind: 'text', text: value }),
      error: (value) => ({ kind: 'error', text: value }),
    },
  }
}
async function runCalculatorCommand(text) {
  return (await command.run(toolContext(text))).text
}
async function runSumCommand(text) {
  return (await sumCommand.run(toolContext(text))).text
}

assert.equal(
  await runCalculatorCommand([
    '1 + 2',
    '2 * (3 + 4)',
    '5 + 5 = 10',
    '10 / 4',
    'not a formula',
    '9 + 9',
  ].join('\n')),
  [
    '1 + 2 = 3',
    '2 * (3 + 4) = 14',
    '5 + 5 = 10',
    '10 / 4 = 2.5',
    'not a formula',
    '9 + 9',
  ].join('\n'),
  'calculator command should batch calculate formulas, skip lines with "=", and stop at the first non-math formula',
)

assert.equal(
  await runCalculatorCommand([
    '1 + 2 =',
    '1,000 + 2,500',
    '2,500 * 2 =',
    '3 + 4 = 7',
    '4 + 4',
  ].join('\n')),
  [
    '1 + 2 = 3',
    '1,000 + 2,500 = 3500',
    '2,500 * 2 = 5000',
    '3 + 4 = 7',
    '4 + 4 = 8',
  ].join('\n'),
  'calculator command should calculate lines ending with "=" and ignore thousands separators inside numbers',
)

assert.equal(
  await runCalculatorCommand('0.1 + 0.2'),
  '0.1 + 0.2 = 0.3',
  'calculator command should use decimal precision for arithmetic formulas',
)

const variables = new Map([['a', calculateValue('1 / 3')]])
assert.equal(calculateExpression('a * a', variables), '0.1111111111')
assert.equal(calculateExpression('sqrt(81) + abs(-2) + round(1.5) + floor(1.9) + ceil(1.1)', variables), '16')
assert.equal(calculateExpression('2^3^2'), '512')
assert.equal(calculateExpression('-2^2'), '-4')
assert.equal(calculateExpression('2**-2'), '0.25')
assert.equal(calculateExpression('missing + 1', variables), null)
assert.equal(calculateExpression('9^999999999'), null)
assert.equal(calculateExpression(`1.${'9'.repeat(900)}^20`), null)
assert.equal(calculateExpression('sqrt(-1)'), null)
assert.equal(
  await runCalculatorCommand('2^8\nsqrt(81)'),
  '2^8 = 256\nsqrt(81) = 9',
  'calculator command and launcher parser should recognize powers and functions',
)

assert.equal(
  await runSumCommand('0.1\n0.2\n1,000'),
  '1000.3',
  'calculator sum command should sum all numeric tokens with BigNumber precision',
)

const copied = []
const unitContext = { query: '1 KiB to B', t: (key) => key, api: { copyText: async (text) => { copied.push(text) } } }
const unitItems = plugin.launcher.dynamicItems(unitContext)
assert.equal(unitItems.length, 1)
assert.equal(unitItems[0].display.title, '1 KiB to B = 1024 B')
assert.equal(copied.length, 0, 'query evaluation has no clipboard side effect')
assert.equal((await unitItems[0].execute(unitContext)).ok, true)
assert.deepEqual(copied, ['1024 B'], 'execution copies the full answer once')
const invalidUnit = plugin.launcher.dynamicItems({ ...unitContext, query: '1 m to kg' })[0]
assert.equal((await invalidUnit.execute(unitContext)).ok, false)
assert.deepEqual(copied, ['1024 B'], 'invalid dimensions never overwrite clipboard')
await assert.rejects(unitItems[0].execute({ api: { copyText: async () => { throw new Error('clipboard unavailable') } } }), /clipboard unavailable/)

for (const [query, expected] of [['大写 12345', '壹万贰仟叁佰肆拾伍'], ['金额大写 123.45', '壹佰贰拾叁元肆角伍分'], ['0xFF', 'radix.base.10: 255\nradix.base.2: 0b11111111'], ['-255 to hex', '-0xFF'], ['thousands -12345.6700', '-12,345.6700'], ['千分位 90071992547409931234567890.0001', '90,071,992,547,409,931,234,567,890.0001']]) {
  const answers = plugin.launcher.dynamicItems({ ...unitContext, query })
  assert.equal(answers.length, 1, 'one compact answer per explicit query')
  const before = copied.length
  assert.equal((await answers[0].execute(unitContext)).ok, true)
  assert.equal(copied.length, before + 1)
  assert.equal(copied.at(-1), expected)
}
for (const query of ['金额大写 1.001', '0b102', 'thousands 1,234', '千分位 1.234,56', 'thousands 1e6']) {
  const before = copied.length
  const answer = plugin.launcher.dynamicItems({ ...unitContext, query })[0]
  assert.equal((await answer.execute(unitContext)).ok, false)
  assert.equal(copied.length, before)
}
assert.equal(plugin.launcher.dynamicItems({ ...unitContext, query: '12345' }).length, 0, 'plain numbers are not claimed')
assert.equal(plugin.launcher.dynamicItems({ ...unitContext, query: '12+4' })[0].id, 'calc-result', 'ordinary calculation unchanged')

// Unclear intent must not pin an error; dates / phones are not formulas; tiny results keep their digits.
for (const query of ['RMB to USD', '文本转大写', 'cnyx', '2024-01-15', '010-12345678', '1-2-3']) {
  assert.equal(plugin.launcher.dynamicItems({ ...unitContext, query }).length, 0, `${query} is not a calculator answer`)
}
assert.equal(plugin.launcher.dynamicItems({ ...unitContext, query: '5-3' })[0].display.title, '5-3 = 2')
assert.equal(calculateExpression('0.00000000005*1'), '0.00000000005')
assert.equal(plugin.launcher.dynamicItems({ ...unitContext, query: '10 KM to m' })[0].display.title, '10 KM to m = 10000 m')
assert.equal(plugin.launcher.dynamicItems({ ...unitContext, query: '5 mb to KB' })[0].display.title, '5 mb to KB = 5000 KB')

console.log('calculator command mode checks passed')
