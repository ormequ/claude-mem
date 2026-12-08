import { afterAll, afterEach, describe, expect, it, mock } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import * as realChromaMcpManager from '../../../src/services/sync/ChromaMcpManager.js';

const chromaCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
const realChromaMcpManagerSnapshot = { ...realChromaMcpManager };

mock.module('../../../src/services/sync/ChromaMcpManager.js', () => ({
  ChromaMcpManager: {
    getInstance: () => ({
      callTool: async (name: string, args: Record<string, unknown>) => {
        chromaCalls.push({ name, args });
        if (name === 'chroma_create_collection') return {};
        if (name === 'chroma_get_documents') {
          return {
            ids: ['summary_1_request'],
            metadatas: [{ sqlite_id: 1, doc_type: 'session_summary' }]
          };
        }
        return {};
      }
    })
  }
}));

import { adoptMergedWorktrees } from '../../../src/services/infrastructure/WorktreeAdoption.js';
import { SessionStore } from '../../../src/services/sqlite/SessionStore.js';
import { drainChromaMergeQueue } from '../../../src/services/sync/ChromaMergeDrain.js';

let tempRoot: string | undefined;
let mainRepoForCleanup: string | undefined;

afterEach(() => {
  chromaCalls.length = 0;
  if (mainRepoForCleanup && existsSync(mainRepoForCleanup)) {
    try { git(mainRepoForCleanup, 'worktree', 'remove', '--force', path.join(tempRoot!, 'summary-worktree')); } catch {}
  }
  if (tempRoot) {
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
  tempRoot = undefined;
  mainRepoForCleanup = undefined;
});

afterAll(() => {
  mock.module('../../../src/services/sync/ChromaMcpManager.js', () => realChromaMcpManagerSnapshot);
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

/** A parent repo with one worktree on branch `feature` that holds one session summary. */
function createRepoWithSummaryWorktree(): { mainRepo: string; dataDirectory: string; dbPath: string; summaryId: number } {
  tempRoot = mkdtempSync(path.join(tmpdir(), 'claude-mem-3331-'));
  const mainRepo = path.join(tempRoot, 'parent-repo');
  mainRepoForCleanup = mainRepo;
  const worktree = path.join(tempRoot, 'summary-worktree');
  const dataDirectory = path.join(tempRoot, 'data');
  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(dataDirectory);

  git(mainRepo, 'init', '-b', 'main');
  git(mainRepo, 'config', 'user.email', 'test@example.com');
  git(mainRepo, 'config', 'user.name', 'Test');
  writeFileSync(path.join(mainRepo, 'README.md'), 'base\n');
  git(mainRepo, 'add', 'README.md');
  git(mainRepo, 'commit', '-m', 'base');
  git(mainRepo, 'worktree', 'add', '-b', 'feature', worktree);

  const dbPath = path.join(dataDirectory, 'claude-mem.db');
  const store = new SessionStore(dbPath);
  const sdkSessionId = store.createSDKSession('content-summary', 'parent-repo/summary-worktree', 'prompt');
  store.ensureMemorySessionIdRegistered(sdkSessionId, 'summary-session');
  const summary = store.importSessionSummary({
    memory_session_id: 'summary-session',
    project: 'parent-repo/summary-worktree',
    request: 'summary only',
    investigated: null,
    learned: null,
    completed: null,
    next_steps: null,
    files_read: null,
    files_edited: null,
    notes: null,
    prompt_number: 1,
    discovery_tokens: 0,
    created_at: new Date(1_700_000_000_000).toISOString(),
    created_at_epoch: 1_700_000_000_000,
  });
  store.close();
  return { mainRepo, dataDirectory, dbPath, summaryId: summary.id };
}

function queueFlag(dbPath: string, summaryId: number): number | null {
  const verify = new SessionStore(dbPath);
  const row = verify.db.prepare('SELECT chroma_merge_synced_at FROM session_summaries WHERE id = ?')
    .get(summaryId) as { chroma_merge_synced_at: number | null };
  verify.close();
  return row.chroma_merge_synced_at;
}

/** Runs the worker's drain over the queue; `fail` makes every Chroma patch throw. */
async function drain(dbPath: string, fail = false): Promise<{ patched: number; ids: number[][] }> {
  const ids: number[][] = [];
  const store = new SessionStore(dbPath);
  try {
    const result = await drainChromaMergeQueue(store.db, {
      updateMergedIntoProject: async (targets) => {
        if (fail) throw new Error('chroma-mcp did not answer in time');
        ids.push(targets.map(target => target.sqliteId));
      },
    });
    return { patched: result.patched, ids };
  } finally {
    store.close();
  }
}

describe('worktree adoption Chroma hydration', () => {
  // FORK: adoption never opens a Chroma writer itself — the CLI adopt process
  // can't take the single-writer lock the worker holds. It queues each adopted
  // row (chroma_merge_synced_at = NULL) for the worker's ChromaMergeDrain, so
  // upstream's inline patch and its verified-digest re-read (#6466) are
  // replaced by the queue assertions below. See fork-notes/chroma.md.
  it('queues a session-summary document when the adopted worktree has no observations', async () => {
    const { mainRepo, dataDirectory, dbPath, summaryId } = createRepoWithSummaryWorktree();

    const result = await adoptMergedWorktrees({
      repoPath: mainRepo,
      dataDirectory,
      onlyBranch: 'feature'
    });

    const verify = new SessionStore(dbPath);
    const row = verify.db.prepare(
      'SELECT merged_into_project, chroma_merge_synced_at FROM session_summaries WHERE id = ?'
    ).get(summaryId) as { merged_into_project: string; chroma_merge_synced_at: number | null };
    verify.close();

    expect(result.adoptedObservations).toBe(0);
    expect(result.adoptedSummaries).toBe(1);
    expect(row.merged_into_project).toBe('parent-repo');
    expect(row.chroma_merge_synced_at).toBeNull();
    expect(result.chromaQueued).toBe(1);
    expect(chromaCalls).toEqual([]);
  }, 30_000);

  it('never reads Chroma, and re-runs do not re-queue a drained row', async () => {
    const { mainRepo, dataDirectory, dbPath, summaryId } = createRepoWithSummaryWorktree();
    git(mainRepo, 'merge', '--no-ff', '-m', 'merge feature', 'feature');

    const first = await adoptMergedWorktrees({ repoPath: mainRepo, dataDirectory });
    expect(first.chromaQueued).toBe(1);
    expect((await drain(dbPath)).ids).toEqual([[summaryId]]);
    expect(queueFlag(dbPath, summaryId)).not.toBeNull();

    const second = await adoptMergedWorktrees({ repoPath: mainRepo, dataDirectory });
    expect(second.adoptedSummaries).toBe(0);
    expect(second.chromaQueued).toBe(0);
    expect(queueFlag(dbPath, summaryId)).not.toBeNull();
    expect(chromaCalls).toEqual([]);
  }, 30_000);

  it('patches a row whose single-branch patch failed, though its branch is still unmerged', async () => {
    const { mainRepo, dataDirectory, dbPath, summaryId } = createRepoWithSummaryWorktree();

    const branchRun = await adoptMergedWorktrees({ repoPath: mainRepo, dataDirectory, onlyBranch: 'feature' });
    expect(branchRun.adoptedSummaries).toBe(1);
    expect((await drain(dbPath, true)).patched).toBe(0);
    expect(queueFlag(dbPath, summaryId)).toBeNull();

    // `feature` is a live, unmerged worktree: a plain run does not target it,
    // and the queued flag does not depend on it doing so.
    const plainRun = await adoptMergedWorktrees({ repoPath: mainRepo, dataDirectory });
    expect(plainRun.adoptedSummaries).toBe(0);

    const retried = await drain(dbPath);
    expect(retried.ids).toEqual([[summaryId]]);
    expect(queueFlag(dbPath, summaryId)).not.toBeNull();
  }, 30_000);

  it('does not point a worktree at itself when the project root override collapses both names', async () => {
    // CLAUDE_MEM_PROJECT_ROOT makes every checkout of an umbrella report the same
    // project name, so worktree and parent resolve identically. Adopting then
    // writes merged_into_project = project: invisible to reads, but it queues the
    // row for a Chroma patch that changes nothing, forever.
    tempRoot = mkdtempSync(path.join(tmpdir(), 'claude-mem-self-'));
    const mainRepo = path.join(tempRoot, 'parent-repo');
    mainRepoForCleanup = mainRepo;
    const worktree = path.join(tempRoot, 'summary-worktree');
    const dataDirectory = path.join(tempRoot, 'data');
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dataDirectory);

    git(mainRepo, 'init', '-b', 'main');
    git(mainRepo, 'config', 'user.email', 'test@example.com');
    git(mainRepo, 'config', 'user.name', 'Test');
    writeFileSync(path.join(mainRepo, 'README.md'), 'base\n');
    git(mainRepo, 'add', 'README.md');
    git(mainRepo, 'commit', '-m', 'base');
    git(mainRepo, 'worktree', 'add', '-b', 'feature', worktree);

    const dbPath = path.join(dataDirectory, 'claude-mem.db');
    const store = new SessionStore(dbPath);
    const sdkSessionId = store.createSDKSession('content-self', 'parent-repo', 'prompt');
    store.ensureMemorySessionIdRegistered(sdkSessionId, 'self-session');
    const summary = store.importSessionSummary({
      memory_session_id: 'self-session',
      project: 'parent-repo',
      request: 'umbrella work',
      investigated: null,
      learned: null,
      completed: null,
      next_steps: null,
      files_read: null,
      files_edited: null,
      notes: null,
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date(1_700_000_000_000).toISOString(),
      created_at_epoch: 1_700_000_000_000,
    });
    store.close();

    const previousRoot = process.env.CLAUDE_MEM_PROJECT_ROOT;
    process.env.CLAUDE_MEM_PROJECT_ROOT = mainRepo;
    let result;
    try {
      result = await adoptMergedWorktrees({
        repoPath: mainRepo,
        dataDirectory,
        onlyBranch: 'feature'
      });
    } finally {
      if (previousRoot === undefined) delete process.env.CLAUDE_MEM_PROJECT_ROOT;
      else process.env.CLAUDE_MEM_PROJECT_ROOT = previousRoot;
    }

    const verify = new SessionStore(dbPath);
    const row = verify.db.prepare(
      'SELECT merged_into_project FROM session_summaries WHERE id = ?'
    ).get(summary.id) as { merged_into_project: string | null };
    verify.close();

    expect(row.merged_into_project).toBeNull();
    expect(result.adoptedSummaries).toBe(0);
    expect(result.chromaQueued).toBe(0);
  });
});
