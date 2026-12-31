import React, { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { displayToolName } from '../../../../../shared/workflow/tool-display-name'
import type { ExecutionTimelineItem } from '../../../../../shared/workflow/execution-display'

function timelineItemKey(item: ExecutionTimelineItem, seen: Map<string, number>): string {
  const base = item.kind === 'tool' ? `tool:${item.name}` : `${item.kind}:${item.text}`
  const occurrence = (seen.get(base) ?? 0) + 1
  seen.set(base, occurrence)
  return `${base}:${occurrence}`
}

function serializeTimelineItems(items: readonly ExecutionTimelineItem[]): string {
  return items
    .map((item) => (item.kind === 'tool' ? `调用工具 ${displayToolName(item.name)}` : item.text))
    .join('\n\n')
}

export function ExecutionProcessDisclosure({
  items,
  autoOpen = false,
  monospace = false
}: {
  items: readonly ExecutionTimelineItem[]
  autoOpen?: boolean
  monospace?: boolean
}): React.JSX.Element | null {
  const [open, setOpen] = useState(autoOpen)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (autoOpen) {
      setOpen(true)
    }
  }, [autoOpen])

  if (items.length === 0) {
    return null
  }

  const copyLogs = (event: React.MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const write = navigator.clipboard?.writeText(serializeTimelineItems(items))
    if (!write) {
      return
    }
    void write.then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    })
  }

  const seen = new Map<string, number>()
  return (
    <details
      data-testid="blueprint-execution-process"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="rounded-xl border border-white/[0.08] bg-[#141416]/70 px-3 py-2 text-xs"
    >
      <summary className="flex cursor-pointer items-center justify-between gap-2 text-[#A1A1AA]">
        <span>执行过程</span>
        <button
          type="button"
          data-testid="blueprint-copy-process-log"
          aria-label="复制执行日志"
          title={copied ? '已复制' : '复制执行日志'}
          onClick={copyLogs}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[#A1A1AA] hover:bg-white/[0.08] hover:text-[#F4F4F5]"
        >
          {copied ? <Check size={11} aria-hidden /> : <Copy size={11} aria-hidden />}
          <span>{copied ? '已复制' : '复制日志'}</span>
        </button>
      </summary>
      <div className="mt-2 flex flex-col gap-2">
        {items.map((item) => {
          const key = timelineItemKey(item, seen)
          if (item.kind === 'thinking') {
            return (
              <div
                key={key}
                data-testid="blueprint-process-thinking"
                className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-[#A1A1AA]"
              >
                {item.text}
              </div>
            )
          }
          if (item.kind === 'tool') {
            return (
              <div key={key} className="text-[11px] text-[#7DD3FC]">
                调用工具 {displayToolName(item.name)}
              </div>
            )
          }
          return monospace ? (
            <pre
              key={key}
              data-testid="blueprint-process-terminal-log"
              className="m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-[#D4D4D8]"
            >
              {item.text}
            </pre>
          ) : (
            <div
              key={key}
              className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-[#D4D4D8]"
            >
              {item.text}
            </div>
          )
        })}
      </div>
    </details>
  )
}
