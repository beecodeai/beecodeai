# Per-session Messages store and projection

Each active agent session has one SQLite `messages` file. `seq` is the only
ordering source for both history and realtime delivery.

## Durable rows

`kind` remains `raw | normalized`:

- `raw` is the complete fact-event record. Runtime facts are retained even
  when their `content_type` is unknown or they produce zero normalized rows.
- `raw/control_fact` is a strictly validated daemon fact. This run uses only
  `turn-ended` and `session-terminal`.
- `normalized` is the public projection (`sdk_message`, `user_prompt`, or
  `session_terminated`). Its `ref_seq` points to its source raw fact.

Terminal facts are two rows: `raw/control_fact(session-terminal)` followed by
`normalized/session_terminated`. The raw fact may contain an Error cause and
stack; the normalized wire row intentionally contains only public terminal
fields.

## Commit watermarks

Every append transaction returns `committedThrough`, its inclusive final seq.
The in-memory `MessageProjector` reads every row in
`(observedThrough, committedThrough]`, verifies contiguity and advances its
watermark only after each row's effect succeeds. Repeated or lower watermarks
are no-ops; a watermark beyond `maxSeq`, a gap, an invalid control fact, or an
unknown normalized schema fails explicitly.

The projector does not own Registry maps. It emits injected effects for raw
activity, normalized broadcast, turn completion, and terminal cleanup. Local
Runtime writes use the same append → watermark → projector path that a future
Worker notification will use.

History pagination reads normalized rows directly from this same file. It does
not use the live buffer; realtime and history therefore share durable content,
ordering, and `ref_seq` provenance.
