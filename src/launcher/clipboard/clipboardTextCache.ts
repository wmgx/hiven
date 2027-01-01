/**
 * Clipboard text as last seen by the background age tracker.
 *
 * Native clipboard reads run on the main thread and queue behind window show /
 * resize when the launcher opens (telemetry: 150ms–3s). The tracker polls while
 * the launcher is hidden, so its copy lets the open path decide on the first frame.
 */

import { readNativeClipboardChangeCount, readNativeClipboardText } from '../../workspace/nativeClipboard'

let lastChangeCount: number | null = null
let lastText = ''

/** Tracker reader: the pasteboard changeCount is a cheap probe; only re-read text when it moved. */
export async function readClipboardTextForAgeTracker(): Promise<string> {
  const count = await readNativeClipboardChangeCount()
  if (count === null || count !== lastChangeCount) {
    lastText = await readNativeClipboardText()
    lastChangeCount = count
  }
  return lastText
}
