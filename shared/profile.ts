export const sheetKeys = ['inventorySheetId', 'lossSheetId', 'recipeSheetId'] as const

export function sheetInput(input: string) {
  const value = input.trim()
  if (!value || /^[a-zA-Z0-9][\w-]{0,199}$/.test(value)) return { value, error: '' }
  const invalid = { value, error: '请粘贴 docs.google.com 表格链接或纯 ID' }
  try {
    const url = new URL(value)
    if (url.hostname === 'script.google.com')
      return { value, error: '这是看板网页链接，请粘贴 docs.google.com 表格链接或纯 ID' }
    if (url.origin !== 'https://docs.google.com' || url.username || url.password) return invalid
    const path = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9][\w-]{0,199})(?:\/(?:edit|view|preview|copy)?)?$/
    const match = path.exec(url.pathname)
    if (match) return { value: match[1], error: '' }
  } catch { /* user is typing */ }
  return invalid
}

export function localPath(value: string) {
  return /^[a-z]:[\\/]/i.test(value) && !/[<>:"|?*\x00-\x1f]/.test(value.slice(2)) &&
    !value.slice(3).split(/[\\/]/).some(p => /[. ]$/.test(p) || /^(?:con|nul|aux|prn|com\d|lpt\d)(?:\.|$)/i.test(p))
}
