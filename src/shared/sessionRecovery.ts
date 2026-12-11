/** IDs identify source snapshots in a single settings window, never paths sent back for access. */
export interface RecoveryCandidate {
  id: string
  title: string
  timestamp: number
  sourceLabel: string
  recoverable: boolean
  recoveredCopy?: boolean
  reason?: string
}

export type RecoveryScanResult =
  | { ok: true; candidates: RecoveryCandidate[]; warnings: string[] }
  | { ok: false; error: string }

export type RecoveryItem = { id: string; detail?: string } & (
  | { status: 'restored' | 'existing'; uuid: string; cwd: string }
  | { status: 'failed'; uuid?: undefined; cwd?: undefined }
)

export type RecoveryResult =
  | { ok: true; items: RecoveryItem[] }
  | { ok: false; error: string }

export type HistoryResumeError =
  | 'transcript_unavailable'
  | 'resume_failed'
  | 'workspace_path_too_long'
  | 'saved_model_unavailable'
  | 'recovery_model_unavailable'
  | 'recovery_copy_failed'

export type RecoveryPreviewResult =
  | { ok: true; lines: string[]; truncated: boolean }
  | { ok: false; error: string }
