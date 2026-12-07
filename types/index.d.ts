export type CheckpointCause = 'checkpoint' | 'safety-net' | 'cold-resume'

// prompt: the person's prompt a cold resume held back, sent after its compaction.
export type CheckpointPending = { cause: CheckpointCause; next: string | null; continues: boolean; prompt?: string }

export type CheckpointPolicy = {
  reminded: boolean
  remindedAtMs: number | null
  pending: CheckpointPending | null
  leftAt: number | null
  failedAt: number | null
}

declare module 'claude-code' {
  interface PluginState {
    // generation: the load of the mod's code that owns the session; a reload claims it.
    // continuation: the continuation a checkpoint's compaction earned that is not sent yet.
    // ledgerSeen: the ledger's mtime this session already has in context.
    checkpoint: { policy: CheckpointPolicy; generation: string; continuation: string | null; ledgerSeen: number }
  }
}
