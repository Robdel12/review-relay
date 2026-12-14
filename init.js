import { randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const skill = new URL('./skills/review-relay/SKILL.md', import.meta.url);
const listenArgs = 'hook claude-listen';
// Claude Code stops a hook at its timeout. Stop hooks start a fresh listener after every turn.
const listenSeconds = 7 * 24 * 60 * 60;
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function readSettings(path) {
  try {
    const file = realpathSync(path);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (
      data === null ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      ('hooks' in data &&
        (data.hooks === null || typeof data.hooks !== 'object' || Array.isArray(data.hooks)))
    ) {
      throw new Error('Invalid settings');
    }
    return { file, data };
  } catch (error) {
    if (error.code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false }))
      return { file: path, data: {} };
    throw new Error(`Could not read ${path}. Fix the JSON settings and rerun init.`, {
      cause: error,
    });
  }
}

function plan(agent, port) {
  const codex = agent === 'codex';
  const directory = codex
    ? process.env.CODEX_HOME || join(homedir(), '.codex')
    : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const { file, data } = readSettings(join(directory, codex ? 'hooks.json' : 'settings.json'));
  const hookArgs = codex ? 'hook' : 'hook claude';
  const prefix = 'REVIEW_RELAY_INIT=1 ';
  const oldPrefix = 'PR_CHAT_INIT=1 ';
  const portAssignment = port ? `REVIEW_RELAY_PORT=${shellQuote(port)} ` : '';
  const command = (args) =>
    `${prefix}${portAssignment}${shellQuote(process.execPath)} ${shellQuote(cli)} ${args}`;
  const hook = (args, options) => ({
    args,
    handler: { type: 'command', command: command(args), ...options },
  });
  const relayHook = (handler, args) => {
    const previous = handler?.command;
    return (
      handler?.type === 'command' &&
      typeof previous === 'string' &&
      (((previous.startsWith(prefix) || previous.startsWith(oldPrefix)) &&
        previous.endsWith(` ${args}`)) ||
        (codex && /(?:^|\/)pr-chat['"]? hook$/.test(previous)))
    );
  };
  const events = [
    {
      name: 'UserPromptSubmit',
      ...hook(hookArgs, { timeout: 25, ...(codex ? { async: true } : {}) }),
    },
    { name: 'PostToolUse', matcher: '^Bash$', ...hook(hookArgs, { timeout: 25, async: true }) },
  ];
  if (!codex) {
    const listener = hook(listenArgs, { timeout: listenSeconds, asyncRewake: true });
    // Older installs picked up feedback in a SessionStart hook, so that hook becomes the listener.
    events.push(
      { name: 'SessionStart', replaces: hookArgs, ...listener },
      { name: 'Stop', ...listener },
    );
  }
  let changed = false;
  data.hooks ??= {};
  for (const event of events) {
    data.hooks[event.name] ??= [];
    const groups = data.hooks[event.name];
    if (!Array.isArray(groups) || groups.some((group) => !Array.isArray(group?.hooks))) {
      throw new Error(
        `Could not merge ${event.name} in ${file}. Check the hook settings and rerun init.`,
      );
    }
    const hooks = groups.flatMap((group) => group.hooks);
    const existing =
      hooks.find((handler) => relayHook(handler, event.args)) ??
      (event.replaces ? hooks.find((handler) => relayHook(handler, event.replaces)) : undefined);
    if (existing) {
      // Leave hooks from older Codex installs for the user to trust or replace.
      if (codex && !existing.command.startsWith(prefix)) continue;
      if (!isDeepStrictEqual(existing, event.handler)) {
        for (const key of Object.keys(existing)) delete existing[key];
        Object.assign(existing, event.handler);
        changed = true;
      }
      continue;
    }
    groups.push({ ...(event.matcher ? { matcher: event.matcher } : {}), hooks: [event.handler] });
    changed = true;
  }
  return { file, data, changed, skillFile: join(directory, 'skills', 'review-relay', 'SKILL.md') };
}

function writeSettings(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function init(target, port) {
  if (!['codex', 'claude', 'both'].includes(target))
    throw new Error('Usage: review-relay init [codex|claude|both]');
  const agents = target === 'both' ? ['codex', 'claude'] : [target];
  for (const { file, data, changed, skillFile } of agents.map((agent) => plan(agent, port))) {
    if (changed) writeSettings(file, data);
    console.log(`${changed ? 'Configured' : 'Already configured'} ${file}`);
    mkdirSync(dirname(skillFile), { recursive: true, mode: 0o700 });
    try {
      copyFileSync(skill, skillFile, constants.COPYFILE_EXCL);
      console.log(`Installed ${skillFile}`);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      console.log(`Kept existing ${skillFile}`);
    }
  }
  console.log('Run review-relay start if Review Relay is offline.');
  if (agents.includes('codex')) console.log('Open /hooks in Codex to review and trust new hooks.');
  if (agents.includes('claude'))
    console.log('Open or resume Claude Code and use /review-relay <PR URL> to link it.');
}
