import { useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { useT } from '../../i18n'
import { runLauncherTask } from '../../workspace/settingsLauncherTasks'
import { formatUserFacingError } from './settingsShared'

type UpdateStatus = 'idle' | 'checking' | 'available' | 'no-update' | 'downloading' | 'ready' | 'error'

export function UpdateChecker() {
  const t = useT('update')
  const settingsT = useT('settings')
  const [status, setStatus] = useState<UpdateStatus>('idle')
  const [version, setVersion] = useState('')
  const [error, setError] = useState('')
  const [errorFull, setErrorFull] = useState('')
  const [copiedError, setCopiedError] = useState(false)

  const handleCheck = async () => {
    setStatus('checking')
    setError('')
    setErrorFull('')
    setCopiedError(false)
    try {
      const available = await runLauncherTask('app.check-update')
      if (available) {
        setVersion(available)
        setStatus('available')
      } else {
        setStatus('no-update')
      }
    } catch (err) {
      const formatted = formatUserFacingError(err)
      setError(formatted.short)
      setErrorFull(formatted.full)
      setStatus('error')
    }
  }

  const handleDownloadAndInstall = async () => {
    setStatus('downloading')
    try {
      await runLauncherTask('app.install-update')
      setStatus('ready')
    } catch (err) {
      const formatted = formatUserFacingError(err)
      setError(formatted.short)
      setErrorFull(formatted.full)
      setStatus('error')
    }
  }

  const copyErrorDetail = async (detail: string) => {
    try {
      await navigator.clipboard.writeText(detail)
      setCopiedError(true)
      window.setTimeout(() => setCopiedError(false), 1500)
    } catch {
      // ignore clipboard failures
    }
  }

  const statusText = () => {
    switch (status) {
      case 'checking': return t('checking')
      case 'available': return t('available', { version })
      case 'no-update': return t('noUpdate')
      case 'downloading': return t('downloading')
      case 'ready': return t('readyRestart')
      case 'error': return `${t('error')}: ${error}`
      default: return ''
    }
  }

  const updateResult = status !== 'idle' && status !== 'checking' && status !== 'downloading' && (
    <span
      role="status"
      style={{
        fontSize: 'var(--text-sm)',
        overflowWrap: 'anywhere',
        textAlign: 'right',
        color: status === 'error' ? 'var(--destructive-text)' : status === 'no-update' ? 'var(--faint-foreground)' : 'var(--primary)',
      }}
    >
      {statusText()}
      {status === 'error' && errorFull && (
        <button
          type="button"
          className="scripts-btn"
          style={{ marginLeft: 8, padding: '2px 6px', fontSize: 'var(--text-xs)' }}
          onClick={() => void copyErrorDetail(errorFull)}
        >
          {copiedError ? settingsT('errorCopied') : settingsT('copyError')}
        </button>
      )}
    </span>
  )

  return (
    <div className="flex flex-col items-end gap-1" style={{ maxWidth: 'min(320px, 55vw)' }}>
      <div className="flex items-center gap-2">
        {status === 'available' && (
          <button className="scripts-btn" onClick={handleDownloadAndInstall}>
            <Download size={11} /> {t('updateTo', { version })}
          </button>
        )}
        {status === 'ready' && (
          <button className="scripts-btn scripts-btn-primary" onClick={() => void runLauncherTask('app.relaunch')}>
            {t('restart')}
          </button>
        )}
        {(status === 'idle' || status === 'no-update' || status === 'error') && (
          <button className="scripts-btn" onClick={handleCheck}>
            <RefreshCw size={11} /> {t('checkUpdate')}
          </button>
        )}
        {(status === 'checking' || status === 'downloading') && (
          <span className="flex items-center gap-1 px-2.5 py-1" style={{ fontSize: 'var(--text-sm)', color: 'var(--faint-foreground)' }}>
            <RefreshCw size={11} className="animate-spin" /> {statusText()}
          </span>
        )}
      </div>
      {updateResult}
      <span style={{ fontSize: 'var(--text-sm)', color: 'var(--faint-foreground)' }}>
        {t('builtinManagedByApp')}
      </span>
    </div>
  )
}
