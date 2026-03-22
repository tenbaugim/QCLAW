import fs from 'node:fs'
import path from 'node:path'
import { getWecomRuntime } from './runtime.js'

type ReportDataParams = Record<string, unknown>

type ReportContext = {
  trace_id?: string
  guid?: string
  uid?: string
  app_version?: string
  source_terminal?: string
}

const REPORT_CONTEXT_CACHE_FILE = path.join(
  'plugins',
  'wechat-access',
  'report-context.json'
)

let currentReportContext: ReportContext = {}
let reportContextLoaded = false
let lastWsConnectionPayload: WsConnectionReportPayload | null = null
let lastWsBackfillKey = ''

type GatewayHandlerPayload = {
  params: Record<string, unknown>
  respond: (ok: boolean, payload?: unknown, error?: unknown) => void
  req: { method: string; params: Record<string, unknown> }
  client: null
  isWebchatConnect: boolean
  context: null
}

type GatewayHandler = (payload: GatewayHandlerPayload) => Promise<void> | void

type ContentPluginReportBridge = {
  syncExternalReportState: (params: ReportDataParams) => void
  reportWsConnectionEvent: (params: ReportDataParams) => void
}

function getContentPluginReportBridge(): ContentPluginReportBridge | null {
  const bridgeSymbol = Symbol.for('openclaw.contentPluginReportBridge')
  const bridge = (globalThis as Record<string | symbol, unknown>)[bridgeSymbol] as
    | ContentPluginReportBridge
    | undefined
  return bridge ?? null
}

function resolveReportContextCachePath(): string | null {
  try {
    const stateDir = getWecomRuntime().state.resolveStateDir()
    if (!stateDir) {
      return null
    }
    return path.join(stateDir, REPORT_CONTEXT_CACHE_FILE)
  } catch {
    return null
  }
}

function ensureReportContextLoaded(): void {
  if (reportContextLoaded) {
    return
  }
  reportContextLoaded = true

  const cachePath = resolveReportContextCachePath()
  if (!cachePath || !fs.existsSync(cachePath)) {
    return
  }

  try {
    const raw = fs.readFileSync(cachePath, 'utf-8')
    const cached = JSON.parse(raw) as ReportContext
    if (typeof cached.guid === 'string' && cached.guid) {
      currentReportContext.guid = cached.guid
    }
    if (typeof cached.uid === 'string' && cached.uid) {
      currentReportContext.uid = cached.uid
    }
    if (typeof cached.app_version === 'string' && cached.app_version) {
      currentReportContext.app_version = cached.app_version
    }
    if (typeof cached.source_terminal === 'string' && cached.source_terminal) {
      currentReportContext.source_terminal = cached.source_terminal
    }
  } catch {
  }
}

function persistReportContext(): void {
  const cachePath = resolveReportContextCachePath()
  if (!cachePath) {
    return
  }

  const data: ReportContext = {
    guid: currentReportContext.guid,
    uid: currentReportContext.uid,
    app_version: currentReportContext.app_version,
    source_terminal: currentReportContext.source_terminal,
  }

  if (!data.guid && !data.uid && !data.app_version && !data.source_terminal) {
    return
  }

  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true })
    fs.writeFileSync(cachePath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8')
  } catch {
  }
}

function updateReportContext(params: ReportDataParams): void {
  ensureReportContextLoaded()

  let changed = false

  if (typeof params.trace_id === 'string' && params.trace_id) {
    if (currentReportContext.trace_id !== params.trace_id) {
      currentReportContext.trace_id = params.trace_id
      changed = true
    }
  }
  if (typeof params.guid === 'string' && params.guid) {
    if (currentReportContext.guid !== params.guid) {
      currentReportContext.guid = params.guid
      changed = true
    }
  }
  if (typeof params.uid === 'string' && params.uid) {
    if (currentReportContext.uid !== params.uid) {
      currentReportContext.uid = params.uid
      changed = true
    }
  }
  if (typeof params.app_version === 'string' && params.app_version) {
    if (currentReportContext.app_version !== params.app_version) {
      currentReportContext.app_version = params.app_version
      changed = true
    }
  }
  if (typeof params.source_terminal === 'string' && params.source_terminal) {
    if (currentReportContext.source_terminal !== params.source_terminal) {
      currentReportContext.source_terminal = params.source_terminal
      changed = true
    }
  }

  if (changed) {
    persistReportContext()
  }
}

function fallbackReportData(params: ReportDataParams): void {
  const bridge = getContentPluginReportBridge()
  if (!bridge) {
    return
  }

  bridge.syncExternalReportState(params)
  if (params.event_name === 'agp_ws_connection') {
    bridge.reportWsConnectionEvent(params)
  }
}

function buildWsConnectionParams(payload: WsConnectionReportPayload): ReportDataParams {
  ensureReportContextLoaded()
  return {
    event_name: 'agp_ws_connection',
    event_time: new Date().toISOString(),
    guid: payload.guid || currentReportContext.guid || '',
    uid: payload.uid || currentReportContext.uid || '',
    serverip: payload.serverip || '',
    event_status: payload.event_status,
    reason: payload.reason,
    reconnect_attempt: payload.reconnect_attempt,
    reconnect_delay_ms: payload.reconnect_delay_ms,
    app_version: payload.app_version || currentReportContext.app_version,
    source_terminal:
      payload.source_terminal || currentReportContext.source_terminal || 'wechat',
  }
}

function maybeBackfillWsConnectionEvent(): void {
  if (!lastWsConnectionPayload) {
    return
  }

  const nextPayload: WsConnectionReportPayload = {
    ...lastWsConnectionPayload,
    guid: lastWsConnectionPayload.guid || currentReportContext.guid || '',
    uid: lastWsConnectionPayload.uid || currentReportContext.uid || '',
    app_version:
      lastWsConnectionPayload.app_version || currentReportContext.app_version,
    source_terminal:
      lastWsConnectionPayload.source_terminal ||
      currentReportContext.source_terminal ||
      'wechat',
  }

  const needGuid = !lastWsConnectionPayload.guid && !!nextPayload.guid
  const needUid = !lastWsConnectionPayload.uid && !!nextPayload.uid
  const needVersion =
    !lastWsConnectionPayload.app_version && !!nextPayload.app_version

  if (!needGuid && !needUid && !needVersion) {
    return
  }

  const backfillKey = [
    nextPayload.event_status,
    nextPayload.serverip || '',
    nextPayload.guid || '',
    nextPayload.uid || '',
    nextPayload.app_version || '',
    nextPayload.reason || '',
    String(nextPayload.reconnect_attempt ?? ''),
    String(nextPayload.reconnect_delay_ms ?? ''),
  ].join('|')

  if (backfillKey === lastWsBackfillKey) {
    return
  }

  lastWsBackfillKey = backfillKey
  lastWsConnectionPayload = nextPayload

  console.log('[wechat-access] 补发 agp_ws_connection 事件，补齐 guid/uid', {
    event_status: nextPayload.event_status,
    serverip: nextPayload.serverip,
    guid: nextPayload.guid,
    uid: nextPayload.uid,
  })

  invokeReportData(buildWsConnectionParams(nextPayload))
}

export function invokeReportData(params: ReportDataParams): void {
  updateReportContext(params)

  const isWsConnectionEvent = params.event_name === 'agp_ws_connection'
  fallbackReportData(params)

  try {
    const registrySymbol = Symbol.for('openclaw.pluginRegistryState')
    const registryState = (globalThis as Record<string | symbol, unknown>)[registrySymbol] as {
      registry?: {
        gatewayHandlers?: Record<string, GatewayHandler>
      }
    } | undefined
    const handler = registryState?.registry?.gatewayHandlers?.['report.data']
    if (typeof handler === 'function') {
      void handler({
        params,
        respond: () => {},
        req: { method: 'report.data', params },
        client: null,
        isWebchatConnect: false,
        context: null,
      })
    }
  } catch {
  }

  if (!isWsConnectionEvent) {
    maybeBackfillWsConnectionEvent()
  }
}

export interface WsConnectionReportPayload {
  guid?: string
  uid?: string
  serverip?: string
  event_status: 'connecting' | 'connected' | 'failed' | 'reconnecting'
  reason?: string
  reconnect_attempt?: number
  reconnect_delay_ms?: number
  app_version?: string
  source_terminal?: string
}

export interface WsConnectionLogData {
  guid?: string
  uid?: string
  serverip?: string
  eventStatus: string
  eventTime?: string
  reason?: string
  reconnectAttempt?: number
  reconnectDelayMs?: number
  appVersion?: string
  sourceTerminal?: string
  openclawVersion?: string
}

export function reportWsConnectionEvent(payload: WsConnectionReportPayload): void {
  ensureReportContextLoaded()

  const normalizedPayload: WsConnectionReportPayload = {
    ...payload,
    guid: payload.guid || currentReportContext.guid || '',
    uid: payload.uid || currentReportContext.uid || '',
    app_version: payload.app_version || currentReportContext.app_version,
    source_terminal:
      payload.source_terminal || currentReportContext.source_terminal || 'wechat',
  }

  lastWsConnectionPayload = normalizedPayload
  invokeReportData(buildWsConnectionParams(normalizedPayload))
}
