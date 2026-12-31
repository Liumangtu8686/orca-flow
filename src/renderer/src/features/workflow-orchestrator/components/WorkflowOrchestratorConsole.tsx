import React, { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/lib/class-names'
import '../styles/orchestrator-tokens.css'
import { useWorkflowOrchestratorStore } from '../store/orchestrator-store'
import { ApplyResultModal } from './ApplyResultModal'
import { BlueprintSidebar } from './BlueprintSidebar'
import { BlueprintWorkspaceStage } from './BlueprintWorkspaceStage'
import { OrchestratorTopBar } from './OrchestratorTopBar'
import { RunBoardDrawer } from './RunBoardDrawer'
import { SafetyConfirmDialogs } from './SafetyConfirmDialogs'
import { SpotlightCommandModal } from './SpotlightCommandModal'

export default function WorkflowOrchestratorConsole(): React.JSX.Element {
  const notice = useWorkflowOrchestratorStore((s) => s.notice)
  const clearNotice = useWorkflowOrchestratorStore((s) => s.clearNotice)
  const refreshRuns = useWorkflowOrchestratorStore((s) => s.refreshRuns)
  const refreshClis = useWorkflowOrchestratorStore((s) => s.refreshClis)
  const refreshTemplates = useWorkflowOrchestratorStore((s) => s.refreshTemplates)
  const refreshPlannerModelPref = useWorkflowOrchestratorStore((s) => s.refreshPlannerModelPref)
  const refreshBlueprintCatalog = useWorkflowOrchestratorStore((s) => s.refreshBlueprintCatalog)
  const rehydrateBlueprintPlanStatuses = useWorkflowOrchestratorStore(
    (s) => s.rehydrateBlueprintPlanStatuses
  )
  const detachBlueprintPlanStreams = useWorkflowOrchestratorStore(
    (s) => s.detachBlueprintPlanStreams
  )
  const syncSubscriptions = useWorkflowOrchestratorStore((s) => s.syncSubscriptions)
  const disposeAllSubscriptions = useWorkflowOrchestratorStore((s) => s.disposeAllSubscriptions)
  const [noticeFading, setNoticeFading] = useState(false)

  useEffect(() => {
    const root = document.documentElement
    const prevHadDark = root.classList.contains('dark')
    const prevHadLight = root.classList.contains('light')
    root.dataset.orchestratorTakeover = 'true'
    root.classList.add('dark')
    root.classList.remove('light')
    return () => {
      delete root.dataset.orchestratorTakeover
      if (!prevHadDark) {
        root.classList.remove('dark')
      }
      if (prevHadLight) {
        root.classList.add('light')
      }
    }
  }, [])

  useEffect(() => {
    void refreshRuns()
    void refreshClis(false)
    void refreshTemplates()
    void refreshPlannerModelPref()
    void refreshBlueprintCatalog().then(() => rehydrateBlueprintPlanStatuses())
    syncSubscriptions()
    return () => {
      disposeAllSubscriptions()
      detachBlueprintPlanStreams()
    }
  }, [
    refreshRuns,
    refreshClis,
    refreshTemplates,
    refreshPlannerModelPref,
    refreshBlueprintCatalog,
    rehydrateBlueprintPlanStatuses,
    detachBlueprintPlanStreams,
    syncSubscriptions,
    disposeAllSubscriptions
  ])

  useEffect(() => {
    if (!notice) {
      setNoticeFading(false)
      return
    }
    setNoticeFading(false)
    const fadeTimer = setTimeout(() => setNoticeFading(true), 2650)
    const clearTimer = setTimeout(() => clearNotice(), 3000)
    return () => {
      clearTimeout(fadeTimer)
      clearTimeout(clearTimer)
    }
  }, [notice, clearNotice])

  return (
    <div
      data-testid="workflow-orchestrator-console"
      className="orca-orch-root flex h-full w-full flex-col overflow-hidden bg-[#0A0A0B] text-[#D4D4D8]"
    >
      <OrchestratorTopBar />

      {notice ? (
        <div
          role="status"
          data-testid="orchestrator-notice-banner"
          className={cn(
            'flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-1.5 text-xs transition-opacity duration-300',
            noticeFading ? 'opacity-0' : 'opacity-100',
            notice.tone === 'error'
              ? 'bg-[#EF4444]/10 text-[#FCA5A5]'
              : notice.tone === 'warning'
                ? 'bg-[#F59E0B]/10 text-[#FCD34D]'
                : 'bg-[#141416] text-[#D4D4D8]'
          )}
        >
          <span className="truncate">{notice.text}</span>
          <button
            type="button"
            onClick={clearNotice}
            className="rounded p-0.5 text-[#A1A1AA] hover:bg-white/10 hover:text-[#F4F4F5]"
            aria-label="关闭提示"
          >
            <X size={13} />
          </button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <BlueprintSidebar />
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <BlueprintWorkspaceStage />
        </div>
      </div>

      <SpotlightCommandModal />
      <RunBoardDrawer />
      <SafetyConfirmDialogs />
      <ApplyResultModal />
    </div>
  )
}
