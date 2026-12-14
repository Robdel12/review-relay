import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resumeInDesktop } from '../api/adapters/claude-desktop.js';
import { chatURL } from '../protocol.js';

test('moves a Claude Code session into the desktop app unless something already has it open', async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'review-relay-desktop-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const claudeHome = join(temp, 'claude-home');
  const project = join(temp, 'project');
  const log = join(temp, 'calls.jsonl');
  const claude = join(temp, 'claude');
  const closed = randomUUID();
  const running = randomUUID();
  await mkdir(join(claudeHome, 'projects', '-project'), { recursive: true });
  await mkdir(project);
  for (const session of [closed, running]) {
    await writeFile(
      join(claudeHome, 'projects', '-project', `${session}.jsonl`),
      `{"type":"summary"}\n{"partial":\n${JSON.stringify({ type: 'user', cwd: project, sessionId: session })}\n`,
    );
  }
  const record = (name) => `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  name: ${JSON.stringify(name)}, args: process.argv.slice(2), cwd: process.cwd(), tty: process.stdout.isTTY === true,
}) + '\\n');
const id = process.argv.at(-1);
if (${JSON.stringify(name)} === 'claude')
  console.log(id === ${JSON.stringify(running)}
    ? 'Session ' + id + ' is open in another terminal. Run /desktop there instead.'
    : '\\x1b[1mOpening session ' + id + ' in Claude Desktop\\x1b[0m');
`;
  await writeFile(claude, record('claude'), { mode: 0o700 });
  const resume = (thread) => resumeInDesktop({ claude, claudeHome, thread });

  assert.equal(await resume(closed), true);
  assert.equal(await resume(running), false);
  // Without a transcript there's no folder to resume in, so Claude Code never runs.
  assert.equal(await resume(randomUUID()), false);

  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls, [
    { name: 'claude', args: ['--desktop', '--resume', closed], cwd: project, tty: true },
    { name: 'claude', args: ['--desktop', '--resume', running], cwd: project, tty: true },
  ]);
  assert.equal(
    chatURL({ provider: 'claude', thread: closed }),
    `claude://claude.ai/epitaxy/local_${closed}`,
  );
});
