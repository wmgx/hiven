import { lazy, Suspense, useRef } from 'react'
import { DialogTitle, HostModal } from '../ui/dialog'
import { t, type Locale } from '../../i18n'
import { SurfaceShell } from './SurfaceShell'

const LazyAiSubscriptionsContent = lazy(() =>
  import('../../surfaces/settings/AiServicesSection').then((module) => ({ default: module.AiSubscriptionsContent })),
)

/** This overlay leaves the plugin component in its existing React position. */
export function PluginAppSettingsDialog({ locale, onClose }: { locale: Locale; onClose: () => void }) {
  const popupRef = useRef<HTMLDivElement>(null)
  return (
    <HostModal
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      popupRef={popupRef}
      initialFocus={popupRef}
      style={{
        width: 'min(780px, calc(100vw - 24px))',
        height: 'min(680px, calc(100vh - 24px))',
      }}
    >
      <DialogTitle className="sr-only">{t(locale, 'systemSettings.aiSubscriptions')}</DialogTitle>
      <SurfaceShell
        title={t(locale, 'systemSettings.aiSubscriptions')}
        icon="sparkles"
        onBack={onClose}
        onClose={onClose}
      >
        <Suspense fallback={null}>
          <LazyAiSubscriptionsContent />
        </Suspense>
      </SurfaceShell>
    </HostModal>
  )
}
