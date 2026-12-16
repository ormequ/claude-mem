import type { Database } from 'bun:sqlite';
import { OBSERVER_SESSIONS_PROJECT } from '../../shared/paths.js';
import { projectReadKeys, projectScopeSql, scopedProjects } from './project-read-keys.js';

export interface SearchProjectScope {
  project?: string;
  projects?: string[];
  viewerSearch?: boolean;
}

/** Match the viewer timeline's exclusion when the project picker is unscoped. */
export function searchProjectScopeSql(alias: string, scope: SearchProjectScope, options: { includeMerged: boolean }) {
  const projects = scopedProjects(scope);
  if (projects.length > 0) return projectScopeSql(alias, projects, options);
  if (scope.viewerSearch) return { sql: `${alias}.project != ?`, params: [OBSERVER_SESSIONS_PROJECT] };
  return undefined;
}

export function promptSearchProjectScopeSql(db: Database, scope: SearchProjectScope) {
  // Viewer callers supply direct keys for observations and summaries. Prompts
  // use the session's original key and need the full merge scope of their feed.
  const projects = scope.viewerSearch ? projectReadKeys(db, scopedProjects(scope)) : scope.projects;
  // FORK: sdk_sessions carries the adoption pointer, so a parent scope reaches
  // the prompts of the worktrees adopted into it.
  return searchProjectScopeSql('s', { ...scope, projects }, { includeMerged: true });
}
