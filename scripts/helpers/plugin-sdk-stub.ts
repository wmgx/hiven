import * as hash from '../../src/kits/hash.ts'
import * as raster from '../../src/kits/raster.ts'
import * as textTransforms from '../../src/kits/textTransforms/index.ts'

/** Node-side stand-in for the host SDK: plugin cores read pure kits. */
export function getPluginHostSdk() {
  return { kits: { textTransforms, hash, raster } }
}
