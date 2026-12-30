import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Circle, LoaderCircle, RotateCcw } from 'lucide-react'
import {
  createNodes,
  mmdd,
  type CheckpointRecord,
  type DayLedgerEntry,
  type TaskType,
} from '../../shared/checkpoints'
import { api } from '../api'
import './task-checkpoint.css'

type Props = {
  taskType: TaskType
  selectedDate: string
  onSelectDate?: (date: string) => void
  record?: CheckpointRecord | null
  refreshKey?: number
  onDiscard?: () => void
  disabled?: boolean
}

export function TaskCheckpointBar({
  taskType,
  selectedDate,
  onSelectDate,
  record: externalRecord,
  refreshKey = 0,
  onDiscard,
  disabled,
}: Props) {
  const [ledger, setLedger] = useState<DayLedgerEntry[]>([])
  const [loadedRecord, setLoadedRecord] = useState<CheckpointRecord | null>(null)

  const reload = () => {
    void api.checkpointLedger(taskType, 14).then(setLedger).catch(() => {})
    if (externalRecord === undefined && selectedDate) {
      void api.checkpointGet(taskType, selectedDate).then(setLoadedRecord).catch(() => {})
    }
  }

  useEffect(() => {
    reload()
    const off = api.listenCheckpoint((rec) => {
      if (rec.taskType !== taskType) return
      if (rec.date === selectedDate) setLoadedRecord(rec)
      void api.checkpointLedger(taskType, 14).then(setLedger).catch(() => {})
    })
    return off
  }, [taskType, selectedDate, refreshKey])

  const record = externalRecord !== undefined ? externalRecord : loadedRecord
  const nodes = record?.nodes?.length ? record.nodes : createNodes(taskType)

  return (
    <div className="cpWrap">
      <div className="cpLedgerRow">
        <span className="cpLabel">近 14 天</span>
        <div className="cpLedger" role="list" aria-label="近 14 天任务状态">
          {ledger.map((item) => {
            const active = item.date === selectedDate
            const tip =
              item.date +
              (item.status === 'completed'
                ? ' · 已完成'
                : item.status === 'interrupted'
                  ? ' · 中断于 ' + (item.interruptedNode || '断点')
                  : item.status === 'running'
                    ? ' · 执行中'
                    : ' · 未执行')
            return (
              <button
                key={item.date}
                type="button"
                role="listitem"
                title={tip}
                disabled={disabled && !active}
                className={'cpDay ' + item.status + (active ? ' active' : '')}
                aria-current={active ? 'date' : undefined}
                onClick={() => onSelectDate?.(item.date)}
              >
                <i />
                <span>{mmdd(item.date)}</span>
              </button>
            )
          })}
        </div>
      </div>

      <ol className="cpNodes" aria-label="任务执行节点">
        {nodes.map((node) => (
          <li
            key={node.id}
            className={'cpNode ' + node.state}
            title={node.detail || (node.state === 'interrupted' ? record?.error : undefined)}
          >
            <span className="cpNodeDot">
              {node.state === 'completed' ? (
                <Check />
              ) : node.state === 'running' ? (
                <LoaderCircle className="animate-spin" />
              ) : node.state === 'interrupted' ? (
                <AlertTriangle />
              ) : (
                <Circle />
              )}
            </span>
            <span className="cpNodeText">
              <b>{node.label}</b>
              {node.progress && <em>{node.progress}</em>}
            </span>
          </li>
        ))}
      </ol>

      {record?.status === 'interrupted' && (
        <div className="cpAlert" role="alert">
          <AlertTriangle />
          <span>{record.error || '上次执行中断，可从断点继续'}</span>
          {onDiscard && (
            <button type="button" className="cpDiscardBtn" disabled={disabled} onClick={onDiscard}>
              <RotateCcw />
              丢弃断点·重新采集
            </button>
          )}
        </div>
      )}
    </div>
  )
}
