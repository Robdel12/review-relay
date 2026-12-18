import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { chatURL, defaultReviewSkill, skillName, uuid } from '../../protocol.js';
import { firstReviewMessage, skillInstruction } from '../domains/reviews/feedback.js';
import { resumeInDesktop } from './claude-desktop.js';
import { codexSubmissionPending, prepareCodexReview } from './codex-session.js';

const run = promisify(execFile);

export const reviewModels = Object.freeze({
  codex: 'gpt-6.2-sol',
  claude: 'claude-opus-5-5',
});

export function createAgents({
  codex,
  codexHome,
  codexDefaultSkill,
  claude,
  claudeHome,
  claudeListeners,
  notifier,
  opener,
  origin,
}) {
  async function queueCodex(link, message) {
    await run(codex, ['queue', '--thread', link.thread, '--message', message], {
      timeout: 20_000,
      env: { ...process.env, CODEX_HOME: codexHome },
    });
  }

  async function openCodex(link) {
    await run(opener, ['-g', chatURL(link)], { timeout: 5_000 });
  }

  // Hands a batch to the linked chat and says how, as a notification reason. A Claude chat
  // with a listener wakes itself. Otherwise the chat opens in Claude Desktop, where its
  // listener collects the feedback when the session starts.
  async function deliver(link, message) {
    if (link.provider === 'codex') {
      await queueCodex(link, message);
      return link.role === 'reviewer' ? 'codex-requested' : 'codex-feedback';
    }
    if (claudeListeners.signal(link.thread)) return 'claude-sent';
    if (await resumeInDesktop({ claude, claudeHome, thread: link.thread })) return 'claude-opened';
    await run(opener, [chatURL(link)], { timeout: 5_000 });
    return 'claude-waiting';
  }

  // Background review sessions only exist in the terminal, so those open the dashboard.
  const notificationTarget = (link) =>
    link.provider === 'claude' && link.attach_id ? origin() : chatURL(link);

  async function notify(link, message) {
    if (!existsSync(notifier)) return;
    await run(
      notifier,
      [
        '-title',
        'Review Relay',
        '-subtitle',
        `#${link.number}`,
        '-message',
        message,
        '-open',
        notificationTarget(link),
      ],
      { timeout: 5_000 },
    ).catch(() => {});
  }

  function reviewSkill(provider, name) {
    if (!skillName.test(name)) return null;
    const candidates = [];
    if (provider === 'claude') candidates.push(join(claudeHome, 'skills', name, 'SKILL.md'));
    if (name === defaultReviewSkill && codexDefaultSkill) candidates.push(codexDefaultSkill);
    candidates.push(join(codexHome, 'skills', name, 'SKILL.md'));
    const path = candidates.find((candidate) => {
      try {
        return statSync(candidate, { throwIfNoEntry: false })?.isFile();
      } catch {
        return false;
      }
    });
    return path ? { type: 'skill', name, path } : null;
  }

  async function startClaudeReview({ cwd, title, prompt, skill, model }) {
    const { stdout, stderr } = await run(
      claude,
      ['--bg', '--name', title, '--model', model, '--', `${skillInstruction(skill)}${prompt}`],
      { cwd, timeout: 20_000 },
    );
    const output = stripVTControlCharacters(`${stdout}\n${stderr}`);
    const attachId = /^ *claude attach ([a-f0-9]{8})\b/m.exec(output)?.[1];
    if (!attachId) throw new Error('Claude Code did not return an attach command');
    const { stdout: sessions } = await run(claude, ['agents', '--json', '--all'], {
      cwd,
      timeout: 10_000,
    });
    const session = JSON.parse(sessions).find(
      (item) => item.id === attachId && item.kind === 'background' && item.cwd === cwd,
    );
    if (!uuid.test(session?.sessionId)) throw new Error('Invalid Claude Code session ID');
    return { thread: session.sessionId, attachId };
  }

  async function startReview({ provider, cwd, title, pullRequest, skillName, posting, reserve }) {
    const model = reviewModels[provider];
    const skill = reviewSkill(provider, skillName);
    const prompt = firstReviewMessage(pullRequest, posting);
    if (provider !== 'codex') {
      if (!(await reserve())) return null;
      return startClaudeReview({ cwd, title, prompt, skill, model });
    }
    return prepareCodexReview({
      codex,
      codexHome,
      cwd,
      title,
      text: skill ? `$${skill.name} ${prompt}` : prompt,
      skill,
      model,
      reserve,
    });
  }

  return Object.freeze({
    deliver,
    openCodex,
    codexSubmissionPending: ({ thread }, submissionId) =>
      codexSubmissionPending({ codex, codexHome, cwd: codexHome }, thread, submissionId),
    notify,
    startReview,
    reviewSkill,
  });
}
