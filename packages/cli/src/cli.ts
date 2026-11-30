#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './index.js';
import { CLI_VERSION, installedCli, settleUpdateOnStart } from './update.js';

const argv = process.argv.slice(2);
// Git Bash's terminal is not UTF-8 by default (LANG=en_US): its marks become ASCII there, or they
// arrive as stray bytes that garble the line.
if (process.env.MSYSTEM && !/utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')) {
  const ascii: Record<string, string> = { '✓': '+', '✗': 'x', '→': '->', '·': '-', '…': '...' };
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(typeof chunk === 'string' ? chunk.replace(/[✓✗→·…]/g, (c) => ascii[c]!) : chunk, ...rest)) as typeof stream.write;
  }
}
// `--log <file>`: the Windows background task runs with no console; what it says is appended here.
const logAt = argv.indexOf('--log');
if (logAt >= 0 && argv[logAt + 1]) {
  const log = fs.createWriteStream(argv.splice(logAt, 2)[1]!, { flags: 'a' });
  process.stdout.write = process.stderr.write = log.write.bind(log) as typeof process.stdout.write;
}
// First, before anything that could fail: a just-updated CLI that keeps dying as the background
// job goes back to the version before it (update.ts).
const putBack =
  argv.includes('--live') && path.resolve(process.argv[1] ?? '') === installedCli(os.homedir()) ? settleUpdateOnStart(os.homedir()) : null;
if (putBack !== null) {
  process.stderr.write(`${new Date().toISOString()} Version ${CLI_VERSION} never synced; put version ${putBack} back. Restarting.\n`);
}
const exitCode = putBack !== null ? 0 : await runCli(argv);
process.exitCode = exitCode;
// `connect` hands the prompt back even when a first sync passed to the background is still reading
// logs here. Unref'd: a process with nothing left exits at once, without waiting for this.
if (argv[0] === 'connect') setTimeout(() => process.exit(exitCode), 1000).unref();
