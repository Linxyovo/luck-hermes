import type { Bridge } from '../shared/types'
export type Notify = (text: string, error?: boolean) => void

export async function startChrome(
  api: Pick<Bridge, 'probe' | 'pages' | 'chrome'>,
  notify: Notify,
  online: (b: boolean) => void,
) {
  try {
    const up = await api.probe()
    online(up)
    if (up) {
      const msg = '瑞幸专用 Chrome 已启动（9222 在线），无需重复打开'
      notify(msg)
      const count = await api.pages().catch(() => null)
      if (count === 0) notify('检测到 9222 端口可能被后台无界面进程占用，请先关闭旧进程后重试', true)
      else if (count !== null) notify(msg + ' · ' + count + ' 个页面')
      return
    }
    notify('正在启动瑞幸专用 Chrome…')
    await api.chrome()
    online(true)
    notify('瑞幸专用 Chrome 已启动（9222 在线）')
  } catch (e) {
    notify('启动失败 · ' + String(e).split('Error: ').pop(), true)
  }
}
