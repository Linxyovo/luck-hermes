import type { Draft, Plan, Shift } from '../shared/schedule'
export const weekdays = Array.from('一二三四五六日', (x) => '周' + x)
export const clock = (t: number) => String(Math.floor(t / 2)).padStart(2, '0') + (t % 2 ? ':30' : ':00')
export const span = (s: Shift) =>
  clock(s.start) +
  '–' +
  clock(s.end) +
  (s.rest_end ? '  休 ' + clock(s.rest_start) + '–' + clock(s.rest_end) : '')
export const hours = (s: Shift) => (s.end - s.start - s.rest_end + s.rest_start) / 2
export function dayLabel(week: string, i: number) {
  const d = new Date(week + 'T12:00:00')
  d.setDate(d.getDate() + i)
  return weekdays[i] + ' ' + (d.getMonth() + 1) + '/' + d.getDate()
}
function rows(d: Draft, p: Plan, i: number) {
  if (d.week_config.days[i].mode === 'closed') return ['闭店停业 · 不排班']
  return p.schedule[i].map((s) => {
    const m = d.staff.find((x) => x.id === s.id)!
    return m.name + (m.has_green_lead ? '（值）' : '') + '  ' + span(s) + '  ' + hours(s) + 'h'
  })
}
export function textRoster(d: Draft, p: Plan) {
  return [
    '周排班 · ' + d.week + ' 起  ' + p.hours + 'h' + (p.passed < 9 ? '（待核对）' : ''),
    ...weekdays.map((_, i) => [dayLabel(d.week, i), ...rows(d, p, i)].join('\n')),
  ].join('\n\n')
}
export async function pngRoster(d: Draft, p: Plan) {
  const canvas = document.createElement('canvas')
  canvas.width = 2160
  canvas.height = 2 * (120 + p.schedule.reduce((n, day) => n + Math.max(day.length * 34 + 52, 112), 0))
  const ctx = canvas.getContext('2d')!
  ctx.scale(2, 2)
  ctx.fillStyle = '#090b10'
  ctx.fillRect(0, 0, 1080, canvas.height / 2)
  const label = (s: string, x: number, y: number, c = '#dcebf9', size = 17, width = 900) => {
    ctx.fillStyle = c
    ctx.font = size + 'px "Microsoft YaHei UI",sans-serif'
    ctx.fillText(s, x, y, width)
  }
  label('Luck Hermes   /   周排班     ' + d.week + ' 起', 38, 52, '#76ddff', 25)
  label(p.hours + 'h   ·   LEAP ' + p.ratio + '%   ·   红线 ' + p.passed + '/9', 678, 52)
  let y = 88
  p.days.forEach((day, i) => {
    const h = Math.max(p.schedule[i].length * 34 + 52, 112)
    ctx.fillStyle = '#111a28'
    ctx.fillRect(30, y, 1020, h - 9)
    label(dayLabel(d.week, i), 50, y + 32, '#80dfff', 19)
    label(day.hours + 'h', 50, y + 64)
    rows(d, p, i).forEach((s, j) => label(s, 185, y + 32 + j * 34, '#e4edf7', 17, 780))
    day.heat.forEach((n, t) => {
      ctx.fillStyle = ['#f2687b', '#456785', '#27bed8', '#ecb767'][Math.min(n, 3)]
      ctx.fillRect(185 + (t * 830) / day.heat.length, y + h - 33, 830 / day.heat.length - 3, 9)
    })
    y += h
  })
  return new Uint8Array(
    await (
      await new Promise<Blob>((ok, fail) =>
        canvas.toBlob((b) => (b ? ok(b) : fail(Error('无法生成快照')))),
      )
    ).arrayBuffer(),
  )
}
