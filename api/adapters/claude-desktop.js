import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { stripVTControlCharacters } from 'node:util';

async function transcriptDirectory(file) {
  if (!existsSync(file)) return null;
  const lines = createInterface({ input: createReadStream(file, { end: 1_000_000 }) });
  try {
    for await (const line of lines) {
      if (!line.includes('"cwd"')) continue;
      try {
        const { cwd } = JSON.parse(line);
        if (typeof cwd === 'string' && existsSync(cwd)) return cwd;
      } catch {
        // Skip partial lines.
      }
    }
  } finally {
    lines.close();
  }
  return null;
}

async function sessionDirectory(claudeHome, thread) {
  const projects = join(claudeHome, 'projects');
  for (const project of await readdir(projects).catch(() => [])) {
    const cwd = await transcriptDirectory(join(projects, project, `${thread}.jsonl`));
    if (cwd) return cwd;
  }
  return null;
}

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

// BSD script (macOS) takes the command as arguments; util-linux script takes one shell string.
const scriptArgs = (command) =>
  process.platform === 'darwin'
    ? ['-q', '/dev/null', ...command]
    : ['-q', '-e', '-c', command.map(shellQuote).join(' '), '/dev/null'];

// Moves a Claude Code session that isn't running into Claude Desktop. Claude Code refuses
// when the app or a terminal already has the session open, and this returns false.
export async function resumeInDesktop({ claude, claudeHome, thread }) {
  const cwd = await sessionDirectory(claudeHome, thread);
  if (!cwd) return false;
  // `claude --desktop` needs a terminal, so give it one with script(1). script itself needs
  // stdin to be a file rather than the socket execFile would give it.
  const child = spawn('script', scriptArgs([claude, '--desktop', '--resume', thread]), {
    cwd,
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const [output] = await Promise.all([text(child.stdout), once(child, 'close')]).catch(() => ['']);
  return /Opening session [a-f0-9-]+ in Claude Desktop/i.test(stripVTControlCharacters(output));
}
