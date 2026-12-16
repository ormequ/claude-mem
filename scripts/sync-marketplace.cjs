#!/usr/bin/env node

const { execSync } = require('child_process');
const { existsSync, readFileSync, readdirSync, rmSync, statSync, copyFileSync } = require('fs');
const path = require('path');
const os = require('os');
const { mirrorDirectory } = require('./mirror-dir.cjs');

// Duplicated from SkillSelection.ts because this is a .cjs script and that is TS with no
// per-file build artifact to require. `tests/integration/skill-selection.test.ts` parses these
// two literals and asserts they equal the TS constants — a "keep in sync" comment on its own
// already drifted once: harness-review was added to the TS default set and never reached here,
// so it was missing from every install while the source said it shipped.
const DEFAULT_CLAUDE_MEM_SKILLS = [
  'mem-search', 'smart-explore', 'learn-codebase', 'how-it-works',
  'timeline-report', 'weekly-digests', 'standup', 'pathfinder',
  'knowledge-agent', 'harness-review',
];
const COMPACT_CLAUDE_MEM_SKILLS = ['knowledge-agent', 'mem-search', 'pathfinder', 'timeline-report', 'harness-review'];

// Mirror resolveClaudeMemSkillSet() in SkillSelection.ts.
function resolveSkillSet() {
  const explicit = process.env.CLAUDE_MEM_SKILL_SET?.trim().toLowerCase();
  if (explicit === 'default' || explicit === 'compact' || explicit === 'full') return explicit;
  if (process.env.CLAUDE_MEM_INSTALL_ALL_SKILLS?.trim().toLowerCase() === 'true') return 'full';
  return 'default';
}

// Mirror resolveClaudeMemExtraSkills() in SkillSelection.ts.
function resolveExtraSkills() {
  const configured = process.env.CLAUDE_MEM_INSTALL_EXTRA_SKILLS ?? '';
  return [...new Set(configured.split(',').map((skill) => skill.trim()).filter(Boolean))];
}

// Resolve and validate the installed skill names without mutating the directory.
function resolveAllowedSkills(skillsDir) {
  const set = resolveSkillSet();
  const extras = resolveExtraSkills();
  const available = readdirSync(skillsDir)
    .sort()
    .filter((entry) => statSync(path.join(skillsDir, entry)).isDirectory());
  const availableSet = new Set(available);
  const unknown = extras.filter((skill) => !availableSet.has(skill));
  if (unknown.length > 0) {
    if (unknown.length === 1) {
      throw new Error(
        `Unknown Claude-Mem extra skill: ${unknown[0]}. Available bundled skills: ${available.join(', ')}`,
      );
    }
    throw new Error(
      `Unknown Claude-Mem extra skills: ${unknown.join(', ')}. Available bundled skills: ${available.join(', ')}`,
    );
  }

  if (set === 'full') return null;

  const preset = set === 'compact' ? COMPACT_CLAUDE_MEM_SKILLS : DEFAULT_CLAUDE_MEM_SKILLS;
  return new Set([...preset, ...extras]);
}

// Mirror `npx claude-mem install` skill filtering: dev sync copies plugin/ wholesale,
// so without this the marketplace/cache get all skills (e.g. /design-is) regardless.
function filterSkills(skillsDir) {
  if (!existsSync(skillsDir)) return;

  const allowed = resolveAllowedSkills(skillsDir);
  if (allowed === null) return;

  for (const entry of readdirSync(skillsDir)) {
    const entryPath = path.join(skillsDir, entry);
    if (statSync(entryPath).isDirectory() && !allowed.has(entry)) {
      rmSync(entryPath, { recursive: true, force: true });
    }
  }
}

const INSTALLED_PATH = path.join(os.homedir(), '.claude', 'plugins', 'marketplaces', 'ormequ');
const CACHE_BASE_PATH = path.join(os.homedir(), '.claude', 'plugins', 'cache', 'ormequ', 'claude-mem');

const BASE_EXCLUDES = [
  '.git',
  'bun.lock',
  'package-lock.json',
  'scripts/package.json',
  'scripts/node_modules',
  '/services/sync-hub',
];

// Lifecycle scripts stay off, as in every other install path. Bun already runs
// them only for the packages in trustedDependencies; here that means building
// native tree-sitter grammars nobody loads, and tree-sitter-cli downloading its
// own executable. The worker downloads that executable instead, checked against
// a pinned checksum, so it is missing from a new cache folder until the next
// worker start (src/services/worker/tree-sitter-cli-provisioning.ts).
const BUN_INSTALL_COMMAND = 'bun install --ignore-scripts';

function getCurrentBranch() {
  try {
    if (!existsSync(path.join(INSTALLED_PATH, '.git'))) {
      return null;
    }
    return execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: INSTALLED_PATH,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe']
    }).trim();
  } catch {
    return null;
  }
}

function getGitignoreExcludes(basePath) {
  const gitignorePath = path.join(basePath, '.gitignore');
  if (!existsSync(gitignorePath)) return [];

  const syncManagedFiles = new Set();

  const lines = readFileSync(gitignorePath, 'utf-8').split('\n');
  return lines
    .map(line => line.trim())
    .filter(line =>
      line &&
      !line.startsWith('#') &&
      !line.startsWith('!') &&
      !syncManagedFiles.has(line)
    );
}

function getMarketplaceExcludes(rootDir) {
  return [...BASE_EXCLUDES, ...getGitignoreExcludes(rootDir)];
}

function mirrorMarketplace(rootDir, installedPath) {
  const exclude = getMarketplaceExcludes(rootDir);
  const stats = mirrorDirectory(rootDir, installedPath, { exclude });
  // These release bundles are generated under ignored directories. Sync only
  // their explicit subtrees, keeping the rest of dist and ignored data excluded.
  for (const relativePath of ['dist/pi-extension', 'dsh/lib']) {
    const source = path.join(rootDir, relativePath);
    if (!existsSync(source)) continue;
    const bundle = mirrorDirectory(source, path.join(installedPath, relativePath), { exclude });
    for (const key of ['copied', 'metadata', 'deleted']) stats[key] += bundle[key];
  }
  return stats;
}

function getPluginVersion() {
  try {
    const pluginJsonPath = path.join(__dirname, '..', 'plugin', '.claude-plugin', 'plugin.json');
    const pluginJson = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));
    return pluginJson.version;
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', 'Failed to read plugin version:', error.message);
    process.exit(1);
  }
}

function parseWorkerPort(rawPort) {
  const port = Number.parseInt(String(rawPort ?? ''), 10);
  return Number.isFinite(port) && port > 0 ? port : null;
}

function detectInstalledVersion(buildVersion) {
  const dataDir = process.env.CLAUDE_MEM_DATA_DIR || path.join(os.homedir(), '.claude-mem');
  const settingsPath = path.join(dataDir, 'settings.json');
  let port = parseWorkerPort(process.env.CLAUDE_MEM_WORKER_PORT);
  if (!port && existsSync(settingsPath)) {
    try {
      const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
      const settingsPort = parseWorkerPort(s.CLAUDE_MEM_WORKER_PORT);
      if (settingsPort) port = settingsPort;
    } catch {}
  }
  if (!port) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 77;
    port = 37700 + (uid % 100);
  }
  let healthBody;
  try {
    healthBody = execSync(`curl -s --max-time 2 http://127.0.0.1:${port}/api/health`, {
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
  } catch {
    return null;
  }
  if (!healthBody) return null;
  let installedVersion;
  let installedPath;
  try {
    const j = JSON.parse(healthBody);
    installedVersion = j.version;
    installedPath = j.workerPath;
  } catch {
    return null;
  }
  if (!installedVersion || installedVersion === buildVersion) return null;
  return { installedVersion, installedPath };
}

// The dir Claude Code is PINNED to (installed_plugins.json), which is not necessarily the
// build's own dir nor the running worker's: Claude Code installs from the marketplace repo's
// default branch and repins on refresh (fork-notes/branch-layout.md). getActiveCacheVersion()
// can't catch it — it keys off a version mismatch, and a once-repaired pinned dir reports the fork version while its code and skills rot.
function getPinnedCacheVersion() {
  const manifest = path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json');
  if (!existsSync(manifest)) return null;
  try {
    const entries = JSON.parse(readFileSync(manifest, 'utf8'))?.plugins?.['claude-mem@ormequ'];
    const installPath = entries?.[0]?.installPath;
    if (!installPath || path.dirname(installPath) !== CACHE_BASE_PATH) return null;
    return existsSync(installPath) ? path.basename(installPath) : null;
  } catch {
    return null;
  }
}

function getActiveCacheVersion(installedPath) {
  if (!installedPath) return null;

  const cachePath = path.resolve(path.dirname(installedPath), '..');
  if (path.dirname(cachePath) !== CACHE_BASE_PATH || !existsSync(cachePath)) {
    return null;
  }

  return path.basename(cachePath);
}

function reportInstalledMismatch(installedMismatch) {
  console.log('');
  console.log('\x1b[33m%s\x1b[0m', 'Version mismatch detected:');
  console.log(`  Building:   ${getPluginVersion()}`);
  console.log(`  Installed:  ${installedMismatch.installedVersion}`);
  if (installedMismatch.installedPath) console.log(`  Worker path: ${installedMismatch.installedPath}`);
  console.log('');
  console.log('Claude Code is pinned to the installed version, so the worker loads from');
  console.log(`its cache dir. Mirroring this build into the installed-version cache so the`);
  console.log('worker restart picks up new code without a Claude Code session restart.');
  console.log('');
  console.log('\x1b[36m%s\x1b[0m', `For a formal version bump, run \`claude plugin update ormequ/claude-mem\``);
  console.log('\x1b[36m%s\x1b[0m', `and restart Claude Code so it loads the ${getPluginVersion()} cache dir.`);
  console.log('');
}

function main() {
  const branch = getCurrentBranch();
  const isForce = process.argv.includes('--force');

  if (branch && branch !== 'main' && !isForce) {
    console.log('');
    console.log('\x1b[33m%s\x1b[0m', `WARNING: Installed plugin is on beta branch: ${branch}`);
    console.log('\x1b[33m%s\x1b[0m', 'Running sync would overwrite beta code.');
    console.log('');
    console.log('Options:');
    console.log('  1. Use the claude-mem UI on the configured worker port to update beta');
    console.log('  2. Switch to stable in UI first, then run sync');
    console.log('  3. Force sync: npm run sync-marketplace:force');
    console.log('');
    process.exit(1);
  }

  const installedMismatch = detectInstalledVersion(getPluginVersion());
  if (installedMismatch) reportInstalledMismatch(installedMismatch);

  console.log('Syncing to marketplace...');
  try {
    const rootDir = path.join(__dirname, '..');
    resolveAllowedSkills(path.join(rootDir, 'plugin', 'skills'));

    const marketplace = mirrorMarketplace(rootDir, INSTALLED_PATH);
    console.log(`Marketplace: ${marketplace.copied} copied, ${marketplace.metadata} metadata reconciled, ${marketplace.deleted} stale removed`);

    console.log('Running bun install in marketplace...');
    execSync(BUN_INSTALL_COMMAND, { cwd: INSTALLED_PATH, stdio: 'inherit' });

    const version = getPluginVersion();
    // Claude Code normalizes semver build-metadata '+' to '-' in the cache dir name,
    // so the canonical loaded dir uses '-'. But installed_plugins.json has been seen
    // in the wild with the raw '+' installPath (cache-shadowing gotcha) — the '+' dir
    // is then the one Claude actually loads. Target the normalized dir always, plus
    // the raw '+' dir when it already exists on disk (i.e. some install points at it).
    // We don't create a '+' dir that doesn't exist, to avoid minting phantoms.
    const cacheVersionNames = new Set([version.replace(/\+/g, '-')]);
    if (existsSync(path.join(CACHE_BASE_PATH, version))) {
      cacheVersionNames.add(version);
    }
    const activeCacheVersion = getActiveCacheVersion(installedMismatch?.installedPath);
    if (activeCacheVersion) {
      cacheVersionNames.add(activeCacheVersion);
    }
    const pinnedCacheVersion = getPinnedCacheVersion();
    if (pinnedCacheVersion) {
      cacheVersionNames.add(pinnedCacheVersion);
    }

    const pluginDir = path.join(rootDir, 'plugin');
    // The gitignore excludes drop tracked-but-ignored files. plugin/.mcp.json is
    // force-tracked but matched by the root .gitignore `.mcp.json` line, so it never
    // reaches the copy — and without it Claude Code doesn't register the MCP server
    // when the marketplace points at this copy. Restore it explicitly.
    const mcpSrc = path.join(pluginDir, '.mcp.json');

    for (const cacheName of cacheVersionNames) {
      const cachePath = path.join(CACHE_BASE_PATH, cacheName);

      console.log(`Syncing to cache folder (${cacheName})...`);
      const cache = mirrorDirectory(pluginDir, cachePath, {
        exclude: ['.git', ...getGitignoreExcludes(pluginDir)]
      });
      console.log(`Cache: ${cache.copied} copied, ${cache.metadata} metadata reconciled, ${cache.deleted} stale removed`);

      console.log(`Running bun install in cache folder (${cacheName})...`);
      execSync(BUN_INSTALL_COMMAND, { cwd: cachePath, stdio: 'inherit' });

      filterSkills(path.join(cachePath, 'skills'));

      if (existsSync(mcpSrc)) {
        copyFileSync(mcpSrc, path.join(cachePath, '.mcp.json'));
      }
    }

    filterSkills(path.join(INSTALLED_PATH, 'plugin', 'skills'));
    if (existsSync(mcpSrc)) {
      copyFileSync(mcpSrc, path.join(INSTALLED_PATH, 'plugin', '.mcp.json'));
    }

    console.log('\x1b[32m%s\x1b[0m', 'Sync complete!');

  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', 'Sync failed:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { getGitignoreExcludes, getMarketplaceExcludes, mirrorMarketplace, INSTALLED_PATH, CACHE_BASE_PATH };
