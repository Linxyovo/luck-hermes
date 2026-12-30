import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CalendarRange, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { addDaysIso, monday, weekMonday } from '../shared/schedule'

type Option = { value: string | number; disabled?: boolean; children: ReactNode; label?: string }

export function Choice(props: {
  'aria-label'?: string
  className?: string
  value: string | number
  children: ReactNode
  onChange: (event: { target: { value: string } }) => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [rect, show] = useState<DOMRect>()
  const options = Children.toArray(props.children).flatMap(x => isValidElement<Option>(x) ? [x.props] : [])
  const selected = options.find(x => x.value === props.value)
  useEffect(() => {
    if (!rect) return
    const outside = (ev: Event) => {
      const target = ev.target as Node
      if (!menu.current?.contains(target) && target !== trigger.current && !trigger.current?.contains(target)) show(undefined)
    }
    const close = () => show(undefined)
    const reposition = (e: Event) => {
      if (menu.current?.contains(e.target as Node)) return
      const next = trigger.current?.getBoundingClientRect()
      if (next && next.bottom > 0 && next.top < innerHeight) show(next)
      else close()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', close)
    menu.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus({preventScroll:true})
    menu.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'})
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', close)
    }
  }, [!!rect])
  const width = Math.max(rect?.width ?? 0, 188)
  return <>
    <button ref={trigger} type="button" role="combobox" aria-expanded={!!rect} aria-haspopup="listbox"
      aria-label={props['aria-label']} data-value={props.value} className={'choice ' + (props.className ?? '')}
      onClick={e => show(rect ? undefined : e.currentTarget.getBoundingClientRect())}
      onKeyDown={e => { if (e.key === 'ArrowDown') { e.preventDefault(); show(e.currentTarget.getBoundingClientRect()) } }}>
      {selected?.label ?? selected?.children}<ChevronDown />
    </button>
    {rect && createPortal(<div ref={menu} className="scheduleChoices" role="listbox"
      onKeyDown={e => {
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault(); show(undefined); trigger.current?.focus()
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
          buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
        }
      }}
      style={{ width, left:Math.min(rect.left, innerWidth-width-10),
        ...(rect.bottom+260 > innerHeight && rect.top > 260 ? {bottom:innerHeight-rect.top+5} : {top:rect.bottom+5}) }}>
      {options.map(x => <button type="button" key={x.value} role="option" data-value={x.value}
        aria-selected={x===selected} disabled={x.disabled} onClick={e => {
          e.preventDefault()
          show(undefined)
          trigger.current?.focus({preventScroll:true})
          props.onChange({target:{value:String(x.value)}})
        }}>{x.children}</button>)}
    </div>, trigger.current?.closest('dialog') ?? document.body)}
  </>
}

export function WeekPicker({ week, change }: { week: string; change: (value:string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [month,setMonth] = useState(week.slice(0,7)+'-01')
  const shift = (n:number) => setMonth(addDaysIso(month, n < 0 ? -1 : 32).slice(0,7)+'-01')
  const pick = (iso:string) => {
    dialog.current?.close()
    change(weekMonday(iso))
  }
  const quick = () => [0,1].map(i => <button key={i} type="button" aria-pressed={week === monday(i)}
    onClick={() => pick(monday(i))}>{i ? '下周' : '本周'}</button>)
  return <div className="weekPicker">
    <button aria-label="上一周" onClick={()=>pick(addDaysIso(week,-7))}><ChevronLeft/></button>
    <button className="weekRange" aria-label="选择排班周" onClick={() => {
      setMonth(week.slice(0,7)+'-01')
      dialog.current?.showModal()
    }}><CalendarRange/>{week.replaceAll('-','/')} – {addDaysIso(week,6).replaceAll('-','/')}<ChevronDown/></button>
    <button aria-label="下一周" onClick={()=>pick(addDaysIso(week,7))}><ChevronRight/></button>
    {quick()}
    <dialog ref={dialog} className="calendarPanel" aria-label="选择排班周" onClick={e=>{
      if (e.target===dialog.current) dialog.current.close()
    }}>
      <div>
        <div className="between">
          <button aria-label="上一月" onClick={()=>shift(-1)}><ChevronLeft/></button>
          <strong>{month.slice(0,4)} 年 {Number(month.slice(5,7))} 月</strong>
          <button aria-label="下一月" onClick={()=>shift(1)}><ChevronRight/></button>
        </div>
        <div className="weekLine">{[...'一二三四五六日'].map(v=><small key={v}>{v}</small>)}</div>
        {Array.from({length:6},(_,i)=>{
          const start = addDaysIso(weekMonday(month),7*i)
          return <button key={start} className="weekLine" aria-label={start+' 起'} aria-pressed={start===week} onClick={()=>pick(start)}>
            {Array.from({length:7},(_,j)=>{
              const day=addDaysIso(start,j)
              return <span key={day} className={day.slice(0,7)===month.slice(0,7)?'':'outside'}>{Number(day.slice(8))}</span>
            })}
          </button>
        })}
        <div className="actions calendarQuick">{quick()}<button onClick={()=>dialog.current?.close()}>取消</button></div>
      </div>
    </dialog>
  </div>
}
