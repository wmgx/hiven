import { useState } from 'react'
import { flushSync } from 'react-dom'
import { BrainCircuit, Settings, Puzzle } from 'lucide-react'
import { useT } from '../i18n'
import { SettingsContent } from '../surfaces/SettingsContent'
import { AiSubscriptionsContent } from '../surfaces/settings/AiServicesSection'
import { PluginsContent } from '../surfaces/PluginsContent'
import { isSettingsWindow, type SettingsTab as TabId } from '../workspace/settingsWindow'
import { PluginOwnWindowShortcut } from './pluginSurface/PluginOwnWindowShortcut'
import { moveSettingsToOwnWindow } from './launcher/moveSettingsToOwnWindow'
import './SystemSettingsSurface.css'

/** `request` changes each time someone asks for `initialTab` while settings are already open. */
export function SystemSettingsSurface({ initialTab = 'settings', request = 0 }: { initialTab?: TabId; request?: number }) {
  const [activeTab, setActiveTab] = useState<TabId>(initialTab)
  // Tabs stay mounted once visited so unsaved drafts survive switching tabs.
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<TabId>>(() => new Set([initialTab]))
  const [shownRequest, setShownRequest] = useState(request)
  const t = useT('systemSettings')
  if (request !== shownRequest) {
    setShownRequest(request)
    setActiveTab(initialTab)
    if (!visitedTabs.has(initialTab)) setVisitedTabs(new Set(visitedTabs).add(initialTab))
  }

  const tabs: { id: TabId; icon: React.ReactNode; label: string }[] = [
    { id: 'settings', icon: <Settings size={16} />, label: t('basicSettings') },
    { id: 'ai', icon: <BrainCircuit size={16} />, label: t('aiSubscriptions') },
    { id: 'plugins', icon: <Puzzle size={16} />, label: t('pluginManagement') },
  ]

  const selectTab = (tabId: TabId) => {
    if (tabId === activeTab) return
    setVisitedTabs((current) => (current.has(tabId) ? current : new Set(current).add(tabId)))
    const startViewTransition = (document as Document & {
      startViewTransition?: (update: () => void) => void
    }).startViewTransition
    if (!startViewTransition) {
      setActiveTab(tabId)
      return
    }
    startViewTransition.call(document, () => flushSync(() => setActiveTab(tabId)))
  }

  return (
    <div className={`system-settings-surface ${typeof document.startViewTransition === 'function' ? 'supports-view-transitions' : ''}`}>
      {!isSettingsWindow() && <PluginOwnWindowShortcut disabled={false} onKeep={() => moveSettingsToOwnWindow(activeTab)} />}
      <div className="system-settings-sidebar" data-launcher-scrollable>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`system-settings-tab ${activeTab === tab.id ? 'active' : ''}`}
            aria-label={tab.label}
            title={tab.label}
            onClick={() => selectTab(tab.id)}
          >
            <span className="system-settings-tab-icon">{tab.icon}</span>
            <span className="system-settings-tab-label">{tab.label}</span>
          </button>
        ))}
      </div>
      <div className="system-settings-content" data-launcher-scrollable>
        {visitedTabs.has('settings') && (
          <div className="system-settings-page" hidden={activeTab !== 'settings'}><SettingsContent /></div>
        )}
        {visitedTabs.has('ai') && (
          <div className="system-settings-page" hidden={activeTab !== 'ai'}><AiSubscriptionsContent /></div>
        )}
        {visitedTabs.has('plugins') && (
          <div className="system-settings-page" hidden={activeTab !== 'plugins'}><PluginsContent /></div>
        )}
      </div>
    </div>
  )
}
