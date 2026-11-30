// One file a second computer can download and run with plain Node: no repo, no npm install.
// Served by the dashboard as /connect/ai-usage.mjs (see packages/web/public/connect.sh), with
// /connect/manifest.json beside it for connected PCs to update themselves (src/update.ts). The
// manifest is signed at deploy (scripts/sign-cli-manifest.mjs), never here.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(pkgDir, '..', '..');
const outDir = path.join(pkgDir, '..', 'web', 'public', 'connect');

// The version is when the code in the file last changed, so a rebuild of the same code is the same
// version and PCs do not update for nothing. AI_USAGE_CLI_VERSION overrides it (tests).
function lastChange() {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct', '--', 'packages/cli', 'packages/collectors-local', 'packages/core'], { cwd: repoDir });
    return Number(String(out).trim()) || 0;
  } catch {
    return 0;
  }
}
const version = Number(process.env.AI_USAGE_CLI_VERSION) || lastChange() || Math.floor(Date.now() / 1000);

await esbuild.build({
  entryPoints: [path.join(pkgDir, 'src', 'cli.ts')],
  outfile: path.join(outDir, 'ai-usage.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  conditions: ['@ai-usage-widget/source'],
  legalComments: 'none',
  define: { __AI_USAGE_CLI_VERSION__: String(version) },
});
const body = fs.readFileSync(path.join(outDir, 'ai-usage.mjs'));
fs.rmSync(path.join(outDir, 'manifest.sig'), { force: true }); // a signature belongs to one manifest: signed again at deploy
fs.writeFileSync(
  path.join(outDir, 'manifest.json'),
  JSON.stringify({ version, sha256: crypto.createHash('sha256').update(body).digest('hex'), size: body.length }),
);
