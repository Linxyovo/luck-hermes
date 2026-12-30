import type { Bridge } from '../shared/types'
declare global {
  interface Window {
    hermes: Bridge
  }
}
export const api = window.hermes
export const message = (e: unknown) => {
  let text = String(e).trim()
  // Strip only Electron/IPC Error wrappers. Do not split on later
  // "Error:" occurrences: diagnostics such as "TypeError: ..." must survive.
  for (let i = 0; i < 4; i++) {
    const before = text
    text = text
      .replace(/^Error invoking remote method '[^']+':\s*/i, '')
      .replace(/^Error:\s*/i, '')
    if (text === before) break
  }
  return text || '操作失败'
}
