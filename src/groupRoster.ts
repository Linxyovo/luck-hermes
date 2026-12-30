import { addDaysIso, type ActualWeek, type Draft, type Plan } from '../shared/schedule'
import { clock, weekdays } from './rosterExport'

export function localRoster(d: Draft, p: Plan): ActualWeek {
  return {
    week: d.week,
    days: d.week_config.days.map(x=>({closed:x.mode==='closed',start:x.business_open,end:x.business_close})),
    people: d.staff.map(m=>({name:m.name, shifts:p.schedule.map(row=>row.find(s=>s.id===m.id) ?? null)})),
  }
}

export function groupRoster(week: ActualWeek, store: string, source: 'LEAP 实排'|'本地方案', monthly: number[]) {
  const {days, people}=week
  const width=1232, col=156, row=112, top=184, height=top+row*people.length+52
  const canvas=document.createElement('canvas')
  canvas.width=width*2
  canvas.height=height*2
  const ctx=canvas.getContext('2d')!
  ctx.scale(2,2)
  const rect=(x:number,y:number,w:number,h:number,fill:string)=>{
    ctx.fillStyle=fill
    ctx.fillRect(x,y,w,h)
  }
  const text=(value:string,x:number,y:number,size:number,ink='#122a49',max=col-10,bold=true)=>{
    ctx.fillStyle=ink
    ctx.font=(bold?'bold ':'')+size+'px "Microsoft YaHei UI",sans-serif'
    ctx.textAlign='center'
    ctx.textBaseline='middle'
    ctx.fillText(value,x,y,max)
  }
  const date=(i:number)=>addDaysIso(week.week,i).slice(5).replace('-','/')
  const ranges:string[]=[]
  const trading=days.map(d=>d.closed?'闭店':clock(d.start!)+'–'+clock(d.end!))
  for(let i=0;i<7;){
    let j=i
    while(j<6&&trading[j+1]===trading[i])j++
    ranges.push(weekdays[i]+(j===i?'':'至'+weekdays[j])+' '+trading[i])
    i=j+1
  }
  rect(0,0,width,height,'#c7d4e4')
  rect(0,0,width,96,'#102f55')
  text((store?store+'  |  ':'')+'排班表（'+date(0)+'–'+date(6)+'）',width/2,33,30,'white',width-60)
  text('营业时间    '+ranges.join('    /    '),width/2,73,18,'#e7f1ff',width-52)
  rect(0,96,139,87,'#e2edf9')
  text('姓名',70,138,22)
  people.forEach((m,j)=>{
    rect(0,top+j*row,139,row-1,'#f1f6fc')
    text(m.name,70,top+j*row+56,21,'#102f55',125)
  })
  days.forEach((d,i)=>{
    const x=140+i*col, mid=x+col/2
    const ink=i>=5?'#88420e':'#102f55'
    rect(x,96,col-1,87,i>=5?'#fff0d3':'#e2edf9')
    text(weekdays[i],mid,118,21,ink)
    text(date(i),mid,144,18,ink)
    if(d.closed||monthly.includes(i))text(d.closed?'闭店':'月盘',mid,169,15,'#ad4713')
    const shifts=people.flatMap(m=>m.shifts[i]?[m.shifts[i]!]:[])
    const first=Math.min(...shifts.map(s=>s.start))
    people.forEach((m,j)=>{
      const y=top+j*row, s=m.shifts[i]
      rect(x,y,col-1,row-1,!s?'#f2f4f7':i>=5?'#fffbf1':'white')
      if(!s){text('休',mid,y+56,24,'#8291a4');return}
      const solo=shifts.length===1
      if(solo||s.start===first){
        rect(x+col-49,y+9,39,24,solo?'#eee2ff':'#d4f6e5')
        text(solo?'单人':'早',x+col-30,y+21,15,solo?'#783eb2':'#006347')
      }
      text(clock(s.start)+'–'+clock(s.end),mid,y+57,21)
      if(s.rest_end)text('休 '+clock(s.rest_start)+'–'+clock(s.rest_end),mid,y+86,16,'#536982',col-8,false)
    })
  })
  rect(0,height-52,width,52,'white')
  text(source+'     |     早 · 开档      单人 · 全天值守      灰色 · 休息',width/2,height-25,16,'#435d79',width-30)
  return canvas
}

export async function pngBytes(canvas:HTMLCanvasElement){
  const blob=await new Promise<Blob>((ok,fail)=>canvas.toBlob(b=>b?ok(b):fail(Error('无法生成班表图片'))))
  return new Uint8Array(await blob.arrayBuffer())
}
