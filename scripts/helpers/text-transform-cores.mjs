import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import jsYaml from 'js-yaml'
import * as textTransforms from '../../src/kits/textTransforms/index.ts'
import { compileTsFile } from './vm-runtime-modules.mjs'

// Installed plugins receive kits through the public SDK. Supply that binding
// without starting the UI host, and run the unchanged cores in the same realm
// as the kit so their native Error checks retain production semantics.
function loadCore(relativePath, additionalDependencies = {}) {
  const code = compileTsFile(fileURLToPath(new URL(relativePath, import.meta.url)), { esModuleInterop: true })
  const exports = {}
  const dependencies = {
    ...additionalDependencies,
    'js-yaml': jsYaml,
    '@hiven/plugin': { getPluginHostSdk: () => ({ kits: { textTransforms } }) },
  }
  new Function('require', 'exports', code)((name) => {
    assert.ok(Object.hasOwn(dependencies, name), `${relativePath}: unexpected dependency ${name}`)
    return dependencies[name]
  }, exports)
  return exports
}

const urlQueryCore = loadCore('../../src/plugins/text-tools/json/urlQueryCore.ts')
const jsonLight = loadCore('../../src/plugins/text-tools/json/jsonLight.ts', {
  './urlQueryCore': urlQueryCore,
})
export const jsonCore = loadCore('../../src/plugins/text-tools/json/jsonCore.ts', {
  './jsonTypeInference': loadCore('../../src/plugins/text-tools/json/jsonTypeInference.ts'),
  './urlQueryCore': urlQueryCore,
  './jsonLight': jsonLight,
})
export const encodeDecodeCore = loadCore('../../src/plugins/text-tools/encode/core.ts')
