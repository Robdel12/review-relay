#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { relayEnv } from './env.js';
import { init } from './init.js';
import {
  chatReference,
  defaultReviewSkill,
  githubRepoFromRemote,
  parseChat,
  parsePR,
  uuid,
} from './protocol.js';

const port = relayEnv(process.env, 'PORT');
const origin = `http://127.0.0.1:${port || 4317}`;
const urlPattern = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?![\w/])/gi;

async function api(path, body, timeout = 24_000) {
  const options = body
    ? {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { Origin: origin, 'Content-Type': 'application/json' },
      }
    : {};
  let response;
  try {
    response = await fetch(origin + path, { ...options, signal: AbortSignal.timeout(timeout) });
  } catch {
    throw new Error('Review Relay is unavailable. Run review-relay start.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message ?? data.error);
  return data;
}

function checkout(cwd, args) {
  if (typeof cwd !== 'string') return '';
  try {
    return execFileSync('/usr/bin/git', ['-C', cwd, ...args], {
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function prFromPrompt(prompt, cwd) {
  const urls = [...new Set(prompt.match(urlPattern) ?? [])];
  if (urls.length === 1 && parsePR(urls[0])) return urls[0];
  if (urls.length) return null;
  const numbers = [
    ...new Set([...prompt.matchAll(/(?:\bPR\s*#?|#)\s*([1-9]\d*)\b/gi)].map((match) => match[1])),
  ];
  if (numbers.length !== 1) return null;
  const repo = githubRepoFromRemote(checkout(cwd, ['remote', 'get-url', 'origin']));
  return repo ? `https://github.com/${repo}/pull/${numbers[0]}` : null;
}

async function linksFromReviewPrompt({ prompt, cwd }, chat) {
  if (typeof prompt !== 'string') return [];
  const mentions = [...prompt.matchAll(/(?:^|[\s([`])[$/]([a-z0-9][a-z0-9_-]*)/gi)];
  if (!mentions.length) return [];
  const pr = prFromPrompt(prompt, cwd);
  if (!pr) return [];
  const { skill } = await api('/api/review-skill', undefined, 1200).catch(() => ({
    skill: defaultReviewSkill,
  }));
  return mentions.some(([, name]) => name.toLowerCase() === skill.toLowerCase())
    ? [{ pr, chat, expect: 'reviewer' }]
    : [];
}

function linksFromPRCreation(input, chat) {
  const { command, workdir, cwd } = input.tool_input ?? {};
  if (
    input.tool_name !== 'Bash' ||
    typeof command !== 'string' ||
    !/(?:^|[\s;&|()])(?:\/opt\/homebrew\/bin\/)?gh\s+pr\s+create(?:\s|[;)]|$)/.test(command)
  )
    return [];

  const response = input.tool_response;
  const text = typeof response === 'string' ? response : (response?.stdout ?? response?.output);
  const output = typeof text === 'string' ? text : JSON.stringify(response ?? '');
  const urls = [...new Set(output.match(urlPattern) ?? [])].filter((url) => parsePR(url));
  const opened =
    urls.length <= 1
      ? urls
      : [
          ...new Set(
            output
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => parsePR(line)),
          ),
        ];
  const worktree = checkout(workdir ?? cwd ?? input.cwd, ['rev-parse', '--show-toplevel']);
  return worktree
    ? opened.map((pr) => ({ pr, chat, expect: 'author', auto: 'opened', worktree }))
    : [];
}

function hookLinks(input, provider) {
  const chat = chatReference({ provider, thread: input.session_id });
  switch (input.hook_event_name) {
    case 'UserPromptSubmit':
      return linksFromReviewPrompt(input, chat);
    case 'PostToolUse':
      return linksFromPRCreation(input, chat);
    default:
      return [];
  }
}

// Reads a hook's input when it names a valid session.
async function readHookInput() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 2_000_000) return null;
  }
  try {
    const input = JSON.parse(raw);
    return typeof input?.session_id === 'string' && uuid.test(input.session_id) ? input : null;
  } catch {
    return null;
  }
}

// Picks up the feedback waiting for a Claude Code session, as text for Claude.
async function claudeFeedback(session, instruction, timeout) {
  const { messages } = await api('/api/claude/feedback', { session }, timeout).catch(() => ({
    messages: [],
  }));
  if (!messages.length) return '';
  return [
    `Review Relay delivered new GitHub activity for the PR linked to this chat. ${instruction}`,
    ...messages,
  ].join('\n\n');
}

async function hook(provider = 'codex') {
  const input = await readHookInput();
  if (!input) return;
  const event = input.hook_event_name;
  // Codex keeps the parent chat in session_id and puts the child in agent_id.
  if (
    input.agent_id &&
    (provider !== 'codex' ||
      event !== 'PostToolUse' ||
      input.session_id.toLowerCase() === String(input.agent_id).toLowerCase())
  ) {
    return;
  }
  const links = await hookLinks(input, provider);
  const output = {};
  if (links.length) {
    const messages = await Promise.all(
      links.map(async (fields) => {
        try {
          const result = await api('/api/links', fields);
          return result.status === 'open'
            ? `Review Relay linked #${result.number} to this session.`
            : `Review Relay recorded #${result.number} as ${result.status}.`;
        } catch (error) {
          return `Review Relay could not link #${parsePR(fields.pr).number}. ${error.message}`;
        }
      }),
    );
    output.systemMessage = messages.join('\n');
  }
  // The listener delivers feedback to idle chats. This catches anything still waiting when
  // the user sends a prompt first.
  if (provider === 'claude' && event === 'UserPromptSubmit') {
    const additionalContext = await claudeFeedback(
      input.session_id,
      'Handle it in this turn alongside the user’s request. If it conflicts with what they asked, tell them it’s waiting.',
      1200,
    );
    if (additionalContext) {
      output.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext };
    }
  }
  if (Object.keys(output).length) console.log(JSON.stringify(output));
}

// Runs as an asyncRewake hook for the life of a Claude Code session. Review Relay writes to
// the stream when feedback is waiting. Exiting with code 2 hands the feedback to Claude and
// wakes the session.
async function listen() {
  const input = await readHookInput();
  if (!input || input.agent_id) return;
  const parent = process.ppid;
  const response = await fetch(`${origin}/api/claude/listen?session=${input.session_id}`).catch(
    () => null,
  );
  if (!response?.ok) return;
  for await (const _signal of response.body) {
    // Claude Code exited without stopping this hook. Leave the feedback for the next session.
    if (process.ppid !== parent) return;
    const feedback = await claudeFeedback(
      input.session_id,
      'Work through it now, then summarize what you did.',
    );
    if (!feedback) continue;
    process.stderr.write(feedback);
    process.exitCode = 2;
    return;
  }
}

function activeChat() {
  return process.env.CLAUDE_CODE_SESSION_ID
    ? `claude:${process.env.CLAUDE_CODE_SESSION_ID}`
    : process.env.CODEX_THREAD_ID;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'hook' && args[0] === 'claude-listen') return listen();
  if (command === 'hook' && (args.length === 0 || args[0] === 'claude')) return hook(args[0]);
  if (command === 'init') return init(args[0] ?? 'both', port);
  if (command === 'start') return import('./app.js');
  if (command === 'list') {
    const data = await api('/api/state');
    for (const link of data.links) {
      console.log(
        `${link.status.padEnd(8)} ${link.role.padEnd(8)} https://github.com/${link.repo}/pull/${link.number}  ${chatReference(link)}`,
      );
    }
    return;
  }
  if (command === 'link') {
    const {
      positionals: [pr, chat],
      values,
    } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        thread: { type: 'string' },
        worktree: { type: 'string' },
        expect: { type: 'string' },
      },
    });
    const session = values.thread ?? chat ?? activeChat();
    if (!parseChat(session))
      throw new Error(
        'Run this from a linked agent or pass a Codex chat link or claude:<session-id>.',
      );
    const result = await api('/api/links', {
      pr,
      chat: session,
      worktree: values.worktree,
      expect: values.expect,
    });
    console.log(`#${result.number} ${result.role} • ${result.status} • ${chatReference(result)}`);
    return;
  }
  // Older review messages can still call this check.
  if (command === 'check-review') {
    const {
      positionals: [pr, head, event, ...extra],
      values: { thread },
    } = parseArgs({ args, allowPositionals: true, options: { thread: { type: 'string' } } });
    if (
      extra.length ||
      !parsePR(pr) ||
      !/^[a-f0-9]{40}$/i.test(head) ||
      !['APPROVE', 'REQUEST_CHANGES'].includes(event)
    ) {
      throw new Error(
        'Usage: review-relay check-review <PR URL> <reviewed SHA> <APPROVE|REQUEST_CHANGES> [--thread <session reference>]',
      );
    }
    const chat = thread ?? activeChat();
    if (!parseChat(chat)) {
      throw new Error('Run this from the linked chat or pass its reference with --thread.');
    }
    const result = await api('/api/review-post-check', { pr, chat, head, event });
    if (result.alreadyPosted === true && typeof result.url === 'string' && result.url) {
      console.log(`Already posted on GitHub at ${result.url}`);
      return;
    }
    if (result.alreadyPosted !== false || result.head !== head.toLowerCase() || !result.login) {
      throw new Error('Could not verify the account and reviewed commit.');
    }
    let login;
    try {
      login = execFileSync('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      throw new Error('Could not verify the active gh account in this chat.');
    }
    if (login.toLowerCase() !== result.login) {
      throw new Error('The active gh account differs from the linked reviewer.');
    }
    console.log(`Ready to post with gh as ${login} on ${result.head}`);
    return;
  }
  if (command === 'approve') {
    throw new Error(
      'This command was retired. Requeue the follow-up to get the current instructions for approving directly on GitHub.',
    );
  }
  if (command === 'unlink') {
    const pr = parsePR(args[0]);
    if (!pr) throw new Error('Pass the linked PR URL.');
    const state = await api('/api/state');
    const link = state.links.find(
      (link) => link.repo === pr.repo && link.number === pr.number && link.status === 'open',
    );
    if (!link) throw new Error('This PR has no active link.');
    await api(`/api/links/${link.id}`, {});
    console.log(`Stopped #${pr.number}.`);
    return;
  }
  if (command === 'cutover') {
    await api('/api/cutover', {});
    console.log('Switched this app from polling to push.');
    return;
  }
  if (command === 'dashboard') {
    console.log(origin);
    return;
  }
  console.log(
    'review-relay init [codex|claude|both]\nreview-relay start\nreview-relay link <PR URL> [session reference] [--worktree <path>]\nreview-relay unlink <PR URL>\nreview-relay list\nreview-relay dashboard\nreview-relay cutover',
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
