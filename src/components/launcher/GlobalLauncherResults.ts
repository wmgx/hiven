import { useCallback, useState, type RefObject, type SetStateAction } from 'react'
import type { LauncherController, ResultFrame } from '../../workspace/launcher/controller'
import type { LauncherResultChoice } from '../../workspace/launcher/types'

const EMPTY_CHOICE_IDS = new Set<string>()

export function useGlobalLauncherResultFrame({
  controller,
  controllerRef,
  activeResultFrame,
}: {
  controller?: LauncherController | null
  controllerRef?: RefObject<LauncherController | null>
  activeResultFrame: ResultFrame | null
}) {
  const [selectionState, setSelectionState] = useState<{
    frame: ResultFrame | null
    index: number
    choiceIds: Set<string>
  }>(() => ({ frame: activeResultFrame, index: 0, choiceIds: EMPTY_CHOICE_IDS }))

  const isCurrentFrame = selectionState.frame === activeResultFrame
  const resultSelectedIndex = isCurrentFrame ? selectionState.index : 0
  const selectedResultChoiceIds = isCurrentFrame ? selectionState.choiceIds : EMPTY_CHOICE_IDS

  const setResultSelectedIndex = useCallback((next: SetStateAction<number>) => {
    setSelectionState((prev) => {
      const baseIndex = prev.frame === activeResultFrame ? prev.index : 0
      const baseChoiceIds = prev.frame === activeResultFrame ? prev.choiceIds : EMPTY_CHOICE_IDS
      const resolved = typeof next === 'function' ? next(baseIndex) : next
      if (prev.frame === activeResultFrame && resolved === prev.index) return prev
      return { frame: activeResultFrame, index: resolved, choiceIds: baseChoiceIds }
    })
  }, [activeResultFrame])

  const getController = useCallback(
    () => controllerRef?.current ?? controller ?? null,
    [controller, controllerRef],
  )

  const activateResultChoice = useCallback((choice: LauncherResultChoice) => {
    void getController()?.activateChoice(choice)
  }, [getController])

  /** Host API: run a result/suggestion secondary action by id (plugin-defined). */
  const activateSecondaryAction = useCallback((choice: LauncherResultChoice, actionId: string) => {
    void getController()?.activateSecondary(choice, actionId)
  }, [getController])

  const toggleResultChoice = useCallback((choice: LauncherResultChoice, frame: ResultFrame) => {
    const activeController = getController()
    if (!activeController || activeController.getState().busy || activeController.getState().frames.at(-1) !== frame) return
    const selection = frame.output.selection
    if (selection?.type !== 'multi') {
      activateResultChoice(choice)
      return
    }
    setSelectionState((prev) => {
      const current = prev.frame === frame ? prev.choiceIds : EMPTY_CHOICE_IDS
      const baseIndex = prev.frame === frame ? prev.index : 0
      const next = new Set(current)
      if (next.has(choice.id)) {
        next.delete(choice.id)
      } else if (next.size < selection.max) {
        next.add(choice.id)
      }
      if (next.size >= selection.max) {
        const selectedChoices = frame.output.choices.filter((item) => next.has(item.id))
        queueMicrotask(() => { void getController()?.submitResultSelection(selectedChoices) })
      }
      return { frame, index: baseIndex, choiceIds: next }
    })
  }, [activateResultChoice, getController])

  return {
    resultSelectedIndex,
    setResultSelectedIndex,
    selectedResultChoiceIds,
    activateResultChoice,
    activateSecondaryAction,
    toggleResultChoice,
  }
}
