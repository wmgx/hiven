// Stand-in for src/launcher/clipboard/objectBlockText.ts using the real zh locale table (no store or i18n registry).
import { compileTsFile } from './vm-runtime-modules.mjs'

const module = { exports: {} }
new Function('module', 'exports', compileTsFile('src/i18n/locales/objectBlock.ts'))(module, module.exports)
const table = module.exports.default.zh

export function objectBlockText(key, vars = {}) {
  let value = table[key] ?? key
  for (const [name, replacement] of Object.entries(vars)) value = value.replaceAll(`{${name}}`, String(replacement))
  return value
}
export const objectBlockTextModule = { objectBlockText }
