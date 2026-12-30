export type ClipboardDeps = {
  ipcWrite?: (text: string) => Promise<void>
  navigatorWrite?: (text: string) => Promise<void>
  execCommandCopy?: (text: string) => boolean
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-9999px'
  area.style.left = '-9999px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
  try {
    area.focus()
    area.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(area)
    prev?.focus()
  }
}

export async function copyTextWith(text: string, deps: ClipboardDeps): Promise<'ipc' | 'navigator' | 'exec'> {
  if (deps.ipcWrite) {
    try {
      await deps.ipcWrite(text)
      return 'ipc'
    } catch {
      // fall through to browser clipboard APIs
    }
  }
  if (deps.navigatorWrite) {
    try {
      await deps.navigatorWrite(text)
      return 'navigator'
    } catch {
      // fall through to execCommand fallback
    }
  }
  if (deps.execCommandCopy && deps.execCommandCopy(text)) return 'exec'
  throw Error('复制失败，请检查剪贴板权限')
}

export function copyText(text: string): Promise<'ipc' | 'navigator' | 'exec'> {
  const win = typeof window !== 'undefined' ? (window as { hermes?: { clipboardWriteText?: (t: string) => Promise<void> } }) : undefined
  const nav = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  return copyTextWith(text, {
    ipcWrite: win?.hermes?.clipboardWriteText ? (t) => win.hermes!.clipboardWriteText!(t) : undefined,
    navigatorWrite: nav?.writeText ? (t) => nav.writeText(t) : undefined,
    execCommandCopy: legacyCopy,
  })
}
