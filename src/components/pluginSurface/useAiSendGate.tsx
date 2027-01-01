import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { SurfaceError } from '../../ui/SurfaceHeaderActions'
import { useT } from '../../i18n'
import type { PluginAiApi, AiPreflightResult } from '../../workspace/ai/types'
import type { PluginAiSendGate } from '../../workspace/pluginTypes'
import { aiTargetName, aiSendCharCount, aiUnavailableReasonKey, decideAiSend, type AiSendRequest } from '../../workspace/ai/sendGate'

type GateBinding = {
  getAi: () => PluginAiApi | undefined
  setAi: (next: PluginAiApi | undefined) => void
  subscribe: (listener: () => void) => () => void
  targets: Map<string, AiPreflightResult>
  remember: (commandId: string, selection?: AiPreflightResult) => void
}

function createGateBinding(initialAi: PluginAiApi | undefined): GateBinding {
  let ai = initialAi
  const listeners = new Set<() => void>()
  const targets = new Map<string, AiPreflightResult>()
  return {
    getAi: () => ai,
    setAi: (next) => {
      if (ai === next) return
      ai = next
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    targets,
    remember: (commandId, selection) => {
      if (selection) targets.set(commandId, selection)
      else targets.delete(commandId)
    },
  }
}

function AiDisclosure({ ai, request, remember }: { ai: PluginAiApi | undefined; request: AiSendRequest; remember(selection?: AiPreflightResult): void }) {
  const t = useT('aiSendGate')
  const [target, setTarget] = useState<AiPreflightResult>()
  const preflight = JSON.stringify(request.preflight ?? { capabilities: ['text.generate'], inputModalities: ['text'] })
  useEffect(() => {
    let live = true
    let revision = 0
    const refresh = async () => {
      const token = ++revision
      setTarget(undefined); remember(undefined)
      try {
        const selection = await ai?.preflight?.(JSON.parse(preflight))
        if (live && token === revision) {
          const resolved: AiPreflightResult = selection ?? { status: 'unknown', reason: 'metadata_unavailable', selectionKey: '', checkedAt: Date.now() }
          setTarget(resolved)
          remember(selection)
        }
      } catch {
        // Unavailable metadata never authorizes a send, and must not leave the UI stuck in checking.
        if (live && token === revision) {
          setTarget({ status: 'unknown', reason: 'metadata_unavailable', selectionKey: '', checkedAt: Date.now() })
          remember(undefined)
        }
      }
    }
    void refresh()
    const stop = ai?.subscribePreflight?.(() => { void refresh() })
    return () => { live = false; remember(undefined); stop?.() }
  }, [ai, preflight, remember])
  return <p className="ai-send-disclosure">{target?.status === 'ready'
    ? t('willSend', { count: aiSendCharCount(request), target: aiTargetName(target) })
    : target ? t('unavailable', { reason: t(aiUnavailableReasonKey(target.reason)) }) : t('checking')}</p>
}

/** Readiness and secret guard; the visible page/button is the user's send confirmation. */
export function useAiSendGate({ ai, isCurrent, openAiSettings }: {
  pluginId: string; ai: PluginAiApi | undefined; isCurrent(): boolean; openAiSettings?: () => void
}): { gate: PluginAiSendGate; layer: ReactNode } {
  const t = useT('aiSendGate')
  const [errorState, setErrorState] = useState<{ text: string; canOpenSettings: boolean }>({ text: '', canOpenSettings: false })
  const errorContainerRef = useRef<HTMLSpanElement>(null)
  const [binding] = useState<GateBinding>(() => createGateBinding(ai))

  useEffect(() => {
    binding.setAi(ai)
  }, [ai, binding])

  const [Disclosure] = useState<PluginAiSendGate['Disclosure']>(() => {
    return function BoundAiDisclosure({ request }: { request: AiSendRequest }) {
      const currentAi = useSyncExternalStore(binding.subscribe, binding.getAi, binding.getAi)
      const remember = useMemo(() => (selection?: AiPreflightResult) => {
        binding.remember(request.commandId, selection)
      }, [request.commandId])
      return <AiDisclosure ai={currentAi} request={request} remember={remember} />
    }
  })

  useEffect(() => {
    if (!errorState.text) return
    const clear = (event: Event) => {
      // Allow clicking or keyboard-activating the action button inside the error banner without unmounting it.
      if (event.type === 'pointerdown' && event.target instanceof Node && errorContainerRef.current?.contains(event.target)) return
      if (event.type === 'keydown') {
        const keyEvent = event as KeyboardEvent
        if (keyEvent.key === 'Tab') return
        if ((keyEvent.key === 'Enter' || keyEvent.key === ' ') && keyEvent.target instanceof Node && errorContainerRef.current?.contains(keyEvent.target)) return
      }
      setErrorState({ text: '', canOpenSettings: false })
    }
    for (const event of ['input', 'pointerdown', 'keydown']) document.addEventListener(event, clear, true)
    return () => { for (const event of ['input', 'pointerdown', 'keydown']) document.removeEventListener(event, clear, true) }
  }, [errorState.text])

  const gate = useMemo<PluginAiSendGate>(() => ({
    Disclosure,
    async request(send, options) {
      if (!isCurrent() || options?.signal?.aborted) return null
      setErrorState({ text: '', canOpenSettings: false })
      if (!decideAiSend(send).allowed) { setErrorState({ text: t('secret'), canOpenSettings: false }); return null }
      const advertised = binding.targets.get(send.commandId)
      let selection = send.selection
      try { selection ??= await ai?.preflight?.(send.preflight ?? { capabilities: ['text.generate'], inputModalities: ['text'] }) } catch { /* Display unavailable below. */ }
      if (!isCurrent() || options?.signal?.aborted) return null
      if (!selection || selection.status !== 'ready' || !selection.providerId || !selection.agentId) {
        setErrorState({
          text: t('unavailable', { reason: t(aiUnavailableReasonKey(selection?.reason ?? 'metadata_unavailable')) }),
          canOpenSettings: true,
        })
        return null
      }
      if (!send.selection && advertised && advertised.selectionKey !== selection.selectionKey) {
        setErrorState({ text: t('reason.changed'), canOpenSettings: true })
        return null
      }
      if (!send.selection && !advertised) {
        binding.remember(send.commandId, selection)
      }
      return { selection }
    },
  }), [Disclosure, ai, binding, isCurrent, t])

  return {
    gate,
    layer: (
      <SurfaceError>
        {errorState.text && (
          <span ref={errorContainerRef} className="surface-feedback-inline">
            {errorState.text}
            {errorState.canOpenSettings && openAiSettings && (
              <button
                type="button"
                onClick={() => {
                  setErrorState({ text: '', canOpenSettings: false })
                  openAiSettings()
                }}
              >
                {t('openSettings')}
              </button>
            )}
          </span>
        )}
      </SurfaceError>
    ),
  }
}
