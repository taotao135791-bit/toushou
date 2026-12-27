export type DiagnosticsSeverity = 'error' | 'warn' | 'info'
export type DiagnosticsConfidence = 'high' | 'medium' | 'low'

export interface DiagnosticsCheck {
  id: string
  label: string
  status: 'ok' | 'warn' | 'error' | 'info'
  detail: string
}

export interface DiagnosticsCause {
  /** Stable rule id (e.g. TB-03) for rule-based causes. */
  id?: string
  title: string
  confidence: DiagnosticsConfidence
  evidence: string[]
  workarounds: string[]
  source: 'rule' | 'model'
}

export interface DiagnosticsModelInfo {
  used: boolean
  model?: string
  /** Human-readable Chinese reason when the model path was unavailable. */
  reason?: string
}

export interface DiagnosticsMessage {
  role: 'user' | 'assistant'
  content: string
  at: string
  source?: 'model' | 'fallback'
}

export interface DiagnosticsReport {
  reportId: string
  deviceId: string
  generatedAt: string
  appVersion: string
  platform: string
  checks: DiagnosticsCheck[]
  causes: DiagnosticsCause[]
  model: DiagnosticsModelInfo
  summary?: string
  questions: string[]
  /** Last follow-up conclusion: actionable advice, or recommend sending the report to the dev team. */
  verdict?: 'advice' | 'report'
  transcript: DiagnosticsMessage[]
}

export type DiagnosticsChatResult =
  | { ok: true; reply: string; report: DiagnosticsReport }
  | { ok: false; error: string }

/** Optional bridge facts gathered by the renderer from existing preload APIs, if that module exists. */
export interface DiagnosticsBridgeSnapshot {
  info?: {
    extensionPath?: string
    firefoxExtensionPath?: string
    hostPath?: string
    registered?: boolean
    connected?: boolean
    browsers?: Array<{ browser?: string; version?: string }>
  }
  setup?: Array<{ browser?: string; stagedVersion?: string; installed?: boolean; staged?: boolean }>
  environment?: { platform?: string; label?: string; supported?: boolean; planned?: boolean }
}

export type DiagnosticsSaveResult =
  | { ok: true; path: string }
  | { ok: false; error: string }
