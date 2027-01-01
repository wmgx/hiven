// Real launcherHost locale table for tests that stub the i18n module.
import { compileTsFile } from './vm-runtime-modules.mjs'

const module = { exports: {} }
new Function('module', 'exports', compileTsFile('src/i18n/locales/launcherHost.ts'))(module, module.exports)
const messages = module.exports.default

export const translate = (locale, _namespace, key) => messages[locale]?.[key] ?? messages.en[key] ?? key
