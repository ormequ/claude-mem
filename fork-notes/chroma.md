# Chroma: gone since v17.11

Upstream removed Chroma. Vectors live in `claude-mem.db` (`search_vectors`), a local
embedding process writes them, and project scope (the adopt pointer included) is applied
in SQL at query time. Every fork delta on the Chroma path was deleted with it:
`ChromaMergeDrain`, the packed/reconciling backfill in `ChromaSync`, and the
`chroma_merge_synced_at` queue flag.

- Databases created by older fork builds still carry the `chroma_merge_synced_at`
  columns and their index. Nothing reads them; they are left in place.
- The model and its runtime are downloaded once into `~/.claude-mem/models/` and
  `~/.claude-mem/runtime/`; the first worker start then embeds the whole store in the
  background (`CLAUDE_MEM_EMBEDDING_BACKFILL_PAUSE_RATIO`, `CLAUDE_MEM_EMBEDDING_MAX_THREADS`,
  `CLAUDE_MEM_EMBEDDING_PROCESS_NICE` pace it). Keyword search works meanwhile.
- The old `~/.claude-mem/chroma/` directory is dead weight. `claude-mem cleanup --chroma`
  removes it; that is the owner's call, not part of an upgrade.
