/**
 * A PR/MR Markdown link enriched for the mobile wire protocol.
 *
 * These fields are derived while reading comments. They are never stored in
 * task_events and deliberately exclude mutable platform state.
 */
export interface PullRequestLink {
  /** Original Markdown anchor href, used to match exactly one rendered link. */
  href: string
  /** Daemon-normalized identity, including protocol and excluding query/hash. */
  canonical_url: string
  /** Adapter-controlled platform id; currently github or gitlab. */
  platform: string
  /** Git service instance, including port when present. */
  host: string
  /** Repository path within host, e.g. owner/repo or group/subgroup/project. */
  repository_path: string
  /** Platform-local positive PR/MR number. */
  number: number
  /** Last successfully recorded lifecycle state; absent until the first successful view. */
  state?: 'open' | 'closed' | 'merged'
  /** Local time of the last successful platform view; omitted together with state. */
  last_refreshed_at?: number
}
