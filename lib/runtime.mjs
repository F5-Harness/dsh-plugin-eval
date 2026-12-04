import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Locate an installed DeepSeek Harness. Checked in order:
 *   DSH_PACKAGE_DIR   the @deepseek-ai/dsh package folder
 *   %APPDATA%\npm\node_modules\@deepseek-ai\dsh   (npm install -g on Windows)
 *   `npm root -g`/@deepseek-ai/dsh
 * The plugin's `@deepseek-ai/*` imports are routed to this install, the way DSH itself provides them.
 * @returns {{ dir: string, version: string } | null}
 */
export function findDshRuntime(env = process.env) {
  const candidates = [];
  if (env.DSH_PACKAGE_DIR) candidates.push(() => env.DSH_PACKAGE_DIR);
  if (env.APPDATA) candidates.push(() => path.join(env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  candidates.push(() => {
    const npmRoot = spawnSync('npm root -g', { encoding: 'utf8', shell: true, windowsHide: true });
    return npmRoot.status === 0 && npmRoot.stdout.trim() ? path.join(npmRoot.stdout.trim(), '@deepseek-ai', 'dsh') : null;
  });

  for (const candidate of candidates) {
    const dir = candidate();
    if (!dir) continue;
    const manifest = path.join(dir, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (pkg.name !== '@deepseek-ai/dsh') continue;
    return { dir: path.resolve(dir), version: pkg.version };
  }
  return null;
}

/** The `semver` package DSH itself uses, so range checks match DSH's own compatibility decision. */
export function loadDshSemver(runtime) {
  for (const base of [runtime.dir, path.join(runtime.dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot')]) {
    try {
      return createRequire(path.join(base, 'package.json'))('semver');
    } catch {
      // try the next location
    }
  }
  return null;
}

/**
 * True when `version` satisfies `range` the way DSH evaluates `engines.dsh` (prereleases included).
 * @returns {boolean | null} null when the range is not a string or semver is unavailable
 */
export function satisfiesDsh(semver, version, range) {
  if (typeof range !== 'string' || range.trim() === '' || !semver) return null;
  return semver.satisfies(version, range, { includePrerelease: true });
}
