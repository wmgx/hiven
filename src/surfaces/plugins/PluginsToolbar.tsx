import { ChevronDown, Plus, Search, X } from 'lucide-react'
import { t, type Locale } from '../../i18n'
import { Menu } from '../../ui/Menu'

export type PluginKindFilter = 'all' | 'builtin' | 'installed' | 'dev'

export function PluginsToolbar({
  locale,
  query,
  onQueryChange,
  directoryLoading,
  kindFilter,
  onKindFilterChange,
  filterCounts,
  hasDevPlugins,
  onOpenRemote,
  onInstallZip,
  onInstallDirectory,
}: {
  locale: Locale
  query: string
  onQueryChange: (value: string) => void
  directoryLoading: boolean
  kindFilter: PluginKindFilter
  onKindFilterChange: (filter: PluginKindFilter) => void
  filterCounts: { all: number; builtin: number; installed: number; dev: number }
  hasDevPlugins: boolean
  onOpenRemote: () => void
  onInstallZip: () => void
  onInstallDirectory: () => void
}) {
  const filters = [
    { id: 'all' as const, label: t(locale, 'scripts.filterAll'), count: filterCounts.all },
    { id: 'builtin' as const, label: t(locale, 'scripts.filterBuiltin'), count: filterCounts.builtin },
    { id: 'installed' as const, label: t(locale, 'scripts.filterInstalled'), count: filterCounts.installed },
    ...(hasDevPlugins ? [{ id: 'dev' as const, label: t(locale, 'scripts.filterDev'), count: filterCounts.dev }] : []),
  ]

  return (
    <>
      <div className="plugins-toolbar">
        <div className="plugins-search">
          <Search size={14} className="plugins-search-icon" />
          <input
            className="plugins-search-input"
            type="text"
            placeholder={t(locale, 'scripts.searchPlaceholder')}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="plugins-search-clear"
              onClick={() => onQueryChange('')}
              aria-label={t(locale, 'scripts.clearSearch')}
              title={t(locale, 'scripts.clearSearch')}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <Menu
          align="end"
          trigger={
            <button data-testid="plugin-new-button" type="button" className="btn primary split" aria-label={t(locale, 'scripts.addPlugin')}>
              <Plus className="bi" size={13} aria-hidden="true" />{t(locale, 'scripts.addPlugin')}<ChevronDown className="chev" size={12} aria-hidden="true" />
            </button>
          }
          items={[
            { key: 'github', label: t(locale, 'scripts.importGithub'), onSelect: onOpenRemote },
            { key: 'zip', label: t(locale, 'scripts.importZip'), onSelect: onInstallZip },
            { key: 'folder', label: t(locale, 'scripts.importFolder'), onSelect: onInstallDirectory },
          ]}
        />
      </div>

      {!directoryLoading && (
        <div className="plugins-filter-bar" role="tablist" aria-label={t(locale, 'scripts.title')}>
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={kindFilter === item.id}
              className={`plugins-filter-pill${kindFilter === item.id ? ' is-active' : ''}`}
              onClick={() => onKindFilterChange(item.id)}
            >
              <span>{item.label}</span>
              <span className="plugins-filter-count">{item.count}</span>
            </button>
          ))}
        </div>
      )}
    </>
  )
}
