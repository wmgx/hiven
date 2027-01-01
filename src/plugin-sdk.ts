export { definePlugin } from './workspace/definePlugin'
export { getPluginHostSdk } from './pluginHostSdk'
export {
  searchableFieldsMatch,
} from './workspace/searchRanking'
export type {
  SearchableFields,
} from './workspace/searchRanking'
export {
  visitFrecency,
  visitFrecencyFromSummary,
  classifyVisitPattern,
} from './workspace/launcher/visitFrecency'
export type {
  VisitPattern,
  VisitFrecencyEntry,
} from './workspace/launcher/visitFrecency'
export type {
  PluginHostSdk,
  PluginHostKits,
  PluginHostHooks,
  PluginHostI18n,
  DesktopTargetsHostApi,
  DesktopTargetProvider,
  DesktopBridgeEventDto,
  DesktopBridgeHistoryDto,
  DesktopBridgeTargetDto,
  DesktopBridgeSourceConfig,
  HivenEventBusApi,
  HivenHostEvents,
} from './pluginHostSdk'
export type { Locale } from './i18n'
export type { TranslateFunction } from './i18n'
export type { PluginT } from './i18n/pluginI18nRegistry'
export type {
  PluginDefinition,
  PluginHooksContribution,
  PluginStartupHookContext,
  PluginSettingsBodyProps,
  PluginSettingsContribution,
  PluginSettingsField,
  PluginSettingsHostApi,
  PluginSettingsModalBodyProps,
  PluginSettingsModalContribution,
  PluginSettingsModalField,
  PluginSettingsObjectListItemField,
  PluginSettingsSchema,
  PluginSettingsSection,
  // Plugin UI Surface types
  PluginUiSurfaceKind,
  PluginUiSurfaceContribution,
  PluginUiContribution,
  PluginSurfaceOpenContext,
  PluginSurfaceProps,
  PluginSurfaceAppearance,
  PluginSurfaceHostApi,
  PluginNotifyApi,
  PluginAiSendGate,
  PluginOutputActionsProps,
  PluginSurfaceTelemetry,
  PluginTelemetryDetails,
  PluginSurfaceSaveTextOptions,
  PluginSurfaceFeedbackOwner,
  PluginSurfaceSaveTextResult,
  PluginSurfaceSaveTextErrorName,
  PluginObjectBlockInput,
  // Plugin Background types
  PluginBackgroundContribution,
  PluginBackgroundContext,
  PluginBackgroundStop,
  // Plugin Permission types
  PluginPermission,
  PluginPermissionGrant,
  PluginPermissionSnapshot,
  // Plugin Storage types
  PluginPrivateStorageApi,
  PluginKvPageOptions,
  PluginKvPage,
  PluginKvGetManyEntry,
  PluginKvRelatedSearchOptions,
  PluginKvRelatedSearchPage,
  PluginKvArrayPageOptions,
  PluginKvArrayPage,
  PluginKvBatch,
  PluginBlobRef,
  PluginBlobSaveResult,
  PluginStoragePrunePolicy,
  // Plugin Network types
  PluginNetworkApi,
  PluginNetworkRequest,
  PluginNetworkResponse,
  // Plugin Shell types
  PluginShellApi,
  ShellRunOptions,
  ShellRunResult,
  // Plugin Settings change hook
  PluginSettingsChangeContext,
  // Plugin Clipboard types
  PluginClipboardApi,
  PluginClipboardImage,
  ClipboardChange,
  ClipboardWatchOptions,
  // Plugin Paste types
  PluginPasteApi,
  PluginPasteResult,
  // Bundled shortcut tasks
  PluginClipboardImageSaveContribution,
  PluginClipboardImageSaveContext,
  PluginBackgroundPasteQueue,
  PluginImageAnalysisApi,
  PluginImageAnalysisLine,
  PluginImageAnalysisResult,
  PasteQueueStatus,
} from './workspace/pluginTypes'
export type {
  LauncherSurfaceId,
  LauncherItemDisplay,
  LauncherBehavior,
  LauncherInputSpec,
  LauncherItemContribution,
  LauncherDynamicContext,
  LauncherDynamicItemProvider,
  LauncherExecutionContext,
  LauncherExecuteHandler,
  LauncherExecuteResult,
  LauncherSuggestContext,
  LauncherSuggestHandler,
  LauncherOutput,
  LauncherResultChoice,
  LauncherResultAction,
  LauncherResultActionHandler,
  DiscoveredApp,
  PluginAppsApi,
  PluginLauncherApi,
  PluginToolContribution,
  PluginToolContext,
  PluginToolAiSend,
  LauncherTextFormat,
  LauncherTextOptions,
  PluginToolImageInput,
  PluginToolResult,
  PluginToolSurfaces,
  PluginToolOutput,
  PanelActionContribution,
  PanelActionContext,
  PanelActionResult,
  PanelActionApi,
  TextInputMode,
  TextInputPolicy,
  ResolvedTextInput,
  TextRange,
  IconRef,
} from './workspace/launcher/types'
// Structural compare payload (transport only): DiffSourcePayload.
export type { DiffSourcePayload } from './workspace/diffTypes'
export type { RasterInfo } from './kits/raster'
export type {
  AiAgent,
  AiCapability,
  AiEvent,
  AiInput,
  AiPreflightReason,
  AiPreflightRequest,
  AiPreflightResult,
  AiProviderDescriptor,
  AiReasoningEffort,
  AiRequest,
  AiUsageMetric,
  AiUsageQuery,
  AiUsageRecord,
  PluginAiApi,
} from './workspace/ai/types'
export type { AiSendApproval, AiSendRequest } from './workspace/ai/sendGate'
export {
  AiTextStreamError,
  runAiTextStream,
  type AiTextStreamErrorCode,
  type AiTextStreamOptions,
} from './workspace/ai/textStream'
