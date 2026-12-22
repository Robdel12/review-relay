import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

test('polls new author and reviewer links, remembers deliveries, and archives merged PRs', {
  timeout: 25_000,
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'review-relay-poll-'));
  let app, origin;
  t.after(() => rm(temp, { recursive: true, force: true }));
  const fixture = join(temp, 'github.json');
  const deliveries = join(temp, 'deliveries.jsonl');
  const gh = join(temp, 'gh');
  const codex = join(temp, 'codex');
  const repo = 'example/example';
  const authorChat = randomUUID();
  const reviewerChat = randomUUID();
  const claudeAuthor = randomUUID();
  const claudeReviewer = randomUUID();
  const cli = new URL('../cli.js', import.meta.url);
  const runCLI = (args, input, env = {}) =>
    execFileSync(process.execPath, [cli.pathname, ...args], {
      encoding: 'utf8',
      input,
      env: { ...process.env, REVIEW_RELAY_PORT: new URL(origin).port, ...env },
    }).trim();
  const hook = (session, event, input = {}) =>
    runCLI(
      ['hook', 'claude'],
      JSON.stringify({
        session_id: session,
        hook_event_name: event,
        ...input,
      }),
    );
  // Runs the listener hook the way Claude Code does and reports how it ended.
  const listen = (session) => {
    const child = spawn(process.execPath, [cli.pathname, 'hook', 'claude-listen'], {
      env: { ...process.env, REVIEW_RELAY_PORT: new URL(origin).port },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.stdin.end(
      JSON.stringify({ session_id: session, hook_event_name: 'Stop', stop_hook_active: false }),
    );
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    return once(child, 'exit').then(([code]) => ({ code, stderr }));
  };
  const listening = (session) => (view) =>
    view.links.some((link) => link.thread === session && link.listening);
  const legacy = join(temp, 'legacy.json');
  const authorURL = `https://github.com/${repo}/pull/1`;
  await writeFile(
    legacy,
    JSON.stringify({
      [`${repo}#1`]: {
        repo,
        number: 1,
        login: 'rob',
        role: 'author',
        thread: authorChat,
        status: 'open',
        seen: ['review/7'],
      },
    }),
  );
  const pull = (number, requested_reviewers = []) => ({
    number,
    state: 'open',
    head: { sha: 'a'.repeat(40) },
    requested_reviewers,
  });
  const github = {
    pulls: { 1: pull(1), 2: pull(2), 3: pull(3), 4: pull(4), 5: pull(5), 7: pull(7), 9: pull(9) },
    timeline: { 1: [], 2: [], 3: [], 4: [], 5: [], 7: [], 9: [] },
    comments: { 1: [], 3: [], 5: [], 7: [], 9: [] },
    reviews: { 2: [], 4: [] },
  };
  async function publish() {
    const swap = `${fixture}.tmp`;
    await writeFile(swap, JSON.stringify(github));
    await rename(swap, fixture);
  }
  await publish();

  await writeFile(
    gh,
    `#!${process.execPath}
const f = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(fixture)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'pr') {
  const number = Number(args[2].split('/').at(-1));
  const heads = { 5: 'stack-checked-out', 7: 'stack-branch-only', 9: 'feature' };
  console.log(JSON.stringify({ title: 'Example #' + number, state: 'OPEN', headRefName: heads[number] || 'feature',
    createdAt: new Date().toISOString(), author: { login: number % 2 === 1 ? 'rob' : 'other' } }));
} else {
  const endpoint = args.includes('--jq') ? args[1] : args[3].split('?')[0];
  const parts = endpoint.split('/');
  const n = Number(parts[4]);
  const data = endpoint === 'user' ? { login: 'rob' } : parts[5] === 'timeline' ? [f.timeline[n]] :
    parts[5] === 'comments' ? [f.comments[n]] : parts[5] === 'reviews' ? [f.reviews[n] ?? []] : f.pulls[n];
  console.log(args.includes('--jq') ? data.login : JSON.stringify(data));
}
`,
    { mode: 0o700 },
  );
  await writeFile(
    codex,
    `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(deliveries)}, JSON.stringify({
  chat: args[args.indexOf('--thread') + 1], message: args[args.indexOf('--message') + 1],
  resume: args.includes('--resume')
}) + '\\n');
`,
    { mode: 0o700 },
  );

  async function start() {
    app = spawn(process.execPath, [new URL('../app.js', import.meta.url).pathname], {
      env: {
        ...process.env,
        CODEX_HOME: join(temp, 'codex-home'),
        CLAUDE_CONFIG_DIR: join(temp, 'claude-home'),
        REVIEW_RELAY_PORT: '0',
        REVIEW_RELAY_STATE_DIR: join(temp, 'state'),
        REVIEW_RELAY_LEGACY: legacy,
        REVIEW_RELAY_GH: gh,
        REVIEW_RELAY_CODEX: codex,
        REVIEW_RELAY_OPEN: '/usr/bin/true',
        REVIEW_RELAY_NOTIFIER: join(temp, 'disabled-notifier'),
        REVIEW_RELAY_BATCH_MS: '100',
        REVIEW_RELAY_POLL_MS: '150',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: app.stdout });
    try {
      const [line] = await Promise.race([
        once(lines, 'line', { signal: t.signal }),
        once(app, 'exit', { signal: t.signal }).then(([code]) => {
          throw new Error(`App exited before listening: ${code}`);
        }),
      ]);
      const address = /^Review Relay is available at (http:\/\/127\.0\.0\.1:[1-9]\d*)$/.exec(line);
      assert.ok(address, line);
      origin = address[1];
    } finally {
      lines.close();
    }
  }
  async function stop() {
    if (!app.pid || app.exitCode !== null || app.signalCode !== null) {
      app = null;
      return;
    }
    const exited = once(app, 'exit');
    app.kill();
    await exited;
    app = null;
  }
  async function link(url, chat) {
    const response = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ pr: url, chat }),
    });
    assert.equal(response.status, 200, await response.text());
  }
  async function waitFor(predicate) {
    const connection = new AbortController();
    const response = await fetch(`${origin}/stream`, {
      signal: AbortSignal.any([t.signal, connection.signal]),
    });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Dashboard stream ended');
        buffer += value;
        while (true) {
          const end = buffer.indexOf('\n\n');
          if (end < 0) break;
          const view = JSON.parse(buffer.slice(6, end));
          buffer = buffer.slice(end + 2);
          if (predicate(view)) return view;
        }
      }
    } finally {
      connection.abort();
      reader.releaseLock();
    }
  }

  try {
    await start();
    const state = await fetch(`${origin}/api/state`);
    assert.equal(state.status, 200);
    assert.match(state.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    await state.json();
    const untrusted = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://example.test' },
      body: JSON.stringify({ pr: authorURL, chat: authorChat }),
    });
    assert.equal(untrusted.status, 403);
    await untrusted.json();
    const malformed = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: '{',
    });
    assert.equal(malformed.status, 400);
    await malformed.json();
    await link(authorURL, authorChat);
    await link(`https://github.com/${repo}/pull/2`, reviewerChat);
    execFileSync('/usr/bin/git', ['init', '--quiet', '-b', 'feature', temp]);
    execFileSync('/usr/bin/git', [
      '-C',
      temp,
      'remote',
      'add',
      'origin',
      `https://github.com/${repo}.git`,
    ]);
    const newPR = hook(claudeAuthor, 'PostToolUse', {
      cwd: temp,
      tool_name: 'Bash',
      tool_input: { command: 'gh pr create' },
      tool_response: { stdout: `https://github.com/${repo}/pull/3` },
    });
    assert.match(JSON.parse(newPR).systemMessage, /linked #3/);
    const settings = await fetch(`${origin}/api/review-discovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ provider: 'off', skill: 'review-checklist' }),
    });
    assert.ok(settings.ok, await settings.text());
    const reviewing = hook(claudeReviewer, 'UserPromptSubmit', {
      prompt: `/review-checklist https://github.com/${repo}/pull/4`,
    });
    assert.match(JSON.parse(reviewing).systemMessage, /linked #4/);
    const git = (...args) => execFileSync('/usr/bin/git', ['-C', temp, ...args]);
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'Start stack',
    );
    const stacked = join(temp, 'stacked checkout');
    git('worktree', 'add', '--quiet', '-b', 'stack-checked-out', stacked);
    git('branch', 'stack-branch-only');
    const batch = runCLI(
      ['hook'],
      JSON.stringify({
        session_id: authorChat,
        hook_event_name: 'PostToolUse',
        cwd: temp,
        tool_name: 'Bash',
        tool_input: {
          command: [
            'first=$(gh pr create --head stack-checked-out) || exit $?',
            'second=$(gh pr create --head stack-branch-only) || exit $?',
            'printf "%s\\n" "$first" "$second"',
          ].join('\n'),
        },
        tool_response: [
          `https://github.com/${repo}/pull/5`,
          `https://github.com/${repo}/pull/7`,
          `Stack already contains https://github.com/${repo}/pull/9`,
        ].join('\n'),
      }),
    );
    assert.match(batch, /linked #5/);
    assert.match(batch, /linked #7/);
    const subagentPR = runCLI(
      ['hook'],
      JSON.stringify({
        session_id: authorChat,
        agent_id: randomUUID(),
        hook_event_name: 'PostToolUse',
        cwd: temp,
        tool_name: 'Bash',
        tool_input: { command: 'gh pr create' },
        tool_response: { stdout: `https://github.com/${repo}/pull/9` },
      }),
    );
    assert.match(subagentPR, /linked #9/);
    const initial = await waitFor((view) => view.links.length >= 7 && view.delivery.lastPoll);
    const stackLinks = initial.links
      .filter((link) => [5, 7, 9].includes(link.number))
      .sort((a, b) => a.number - b.number);
    assert.deepEqual(
      stackLinks.map((link) => [link.number, link.thread, link.worktree]),
      [
        [5, authorChat, await realpath(stacked)],
        [7, authorChat, null],
        [9, authorChat, await realpath(temp)],
      ],
    );
    assert.match(
      runCLI(['link', `https://github.com/${repo}/pull/4`], '', {
        CLAUDE_CODE_SESSION_ID: claudeReviewer,
      }),
      new RegExp(`#4 reviewer .* claude:${claudeReviewer}`),
    );
    assert.equal(initial.delivery.mode, 'polling');
    assert.equal(initial.relay.status, 'unpaired');
    const cutover = await fetch(`${origin}/api/cutover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: '{}',
    });
    assert.equal(cutover.status, 409);
    const timestamp = new Date().toISOString();
    const review = (id) => ({
      id,
      event: 'reviewed',
      state: 'changes_requested',
      submitted_at: timestamp,
      user: { login: 'colleague' },
    });
    github.timeline[1].push(
      review(7),
      review(12),
      { ...review(13), state: 'approved', body: 'Looks good to me.' },
      { ...review(14), state: 'commented', body: 'Please cover the empty case.' },
    );
    github.pulls[1].draft = true;
    github.timeline[2].push({
      id: 18,
      event: 'review_requested',
      requested_reviewer: { login: 'rob' },
      created_at: timestamp,
    });
    github.pulls[2].requested_reviewers.push({ login: 'rob' });
    github.pulls[2].draft = true;
    github.timeline[3].push(review(30));
    github.timeline[4].push({
      id: 40,
      event: 'review_requested',
      requested_reviewer: { login: 'rob' },
      created_at: timestamp,
    });
    github.pulls[4].requested_reviewers.push({ login: 'rob' });
    await publish();
    const hasEvent = (view, number, kind, status) =>
      view.events.some(
        (event) => event.number === number && event.kind === kind && event.status === status,
      );
    await waitFor(
      (view) =>
        hasEvent(view, 1, 'changes', 'queued') &&
        hasEvent(view, 1, 'review', 'queued') &&
        hasEvent(view, 2, 'requested', 'queued') &&
        // No listener is connected, so Claude chats get their feedback when they next ask.
        hasEvent(view, 3, 'changes', 'queued') &&
        hasEvent(view, 4, 'requested', 'queued'),
    );
    const conversation = (id, body, fields) => ({
      id,
      event: 'commented',
      created_at: timestamp,
      user: { login: 'colleague' },
      author_association: 'MEMBER',
      body,
      ...fields,
    });
    github.timeline[1].push(
      conversation(21, 'Thanks for the update.'),
      conversation(22, 'Ship it.\n\n## REVISE\nAn old verdict quoted below the summary.'),
      conversation(23, '# REVISE\n\nA change from an outside commenter.', {
        author_association: 'NONE',
      }),
      conversation(24, '# REVISE\n\nA bot’s comment.', {
        user: { login: 'automation[bot]', type: 'Bot' },
      }),
      conversation(25, '# REVISE\n\nMy own note.', { user: { login: 'rob' } }),
      conversation(26, '# REVISE\n\n## Findings\nCover the empty case.'),
    );
    github.timeline[2].push(conversation(27, '# REVISE\n\nReviewer chats ignore this.'));
    await publish();
    await waitFor((view) => hasEvent(view, 1, 'conversation-review', 'queued'));
    github.reviews[2].push({
      user: { login: 'rob' },
      state: 'COMMENTED',
      submitted_at: new Date(Date.parse(timestamp) + 1_000).toISOString(),
      commit_id: github.pulls[2].head.sha,
    });
    github.comments[1].push({
      id: 15,
      created_at: new Date().toISOString(),
      user: { login: 'colleague' },
    });
    await publish();
    const beforeNewCommits = await waitFor((view) => hasEvent(view, 1, 'comment', 'queued'));
    assert.deepEqual(
      beforeNewCommits.events.filter((event) => event.number === 2).map((event) => event.kind),
      ['requested'],
    );
    await stop();
    const newHead = 'b'.repeat(40);
    github.pulls[2].head.sha = newHead;
    github.comments[1].push({
      id: 16,
      created_at: new Date().toISOString(),
      user: { login: 'colleague' },
    });
    await publish();
    await start();
    await waitFor(
      (view) =>
        hasEvent(view, 2, 'review-updated', 'queued') &&
        view.events.filter(
          (event) => event.number === 1 && event.kind === 'comment' && event.status === 'queued',
        ).length === 2,
    );
    github.pulls[1] = {
      ...pull(1),
      state: 'closed',
      merged: true,
      closed_at: new Date().toISOString(),
    };
    await publish();
    const final = await waitFor((view) =>
      view.links.some((link) => link.number === 1 && link.status === 'merged'),
    );
    assert.equal(final.links.find((link) => link.number === 2).status, 'open');
    const rows = (await readFile(deliveries, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(rows.every((row) => row.chat === authorChat || row.chat === reviewerChat));
    assert.ok(
      rows.every((row) => !row.resume),
      'Follow-ups must leave resume to the chat owner.',
    );
    const authorFollowUps = rows.filter((row) => row.chat === authorChat).map((row) => row.message);
    const authorMessages = authorFollowUps.join('\n');
    assert.match(
      authorMessages,
      /Once the focused tests pass, commit the fixes and push them to the existing PR branch/,
    );
    assert.match(authorMessages, /Leave replies and thread resolutions for me/);
    assert.match(
      authorMessages,
      /say whether you pushed a fix and who you asked to review it again/,
    );
    const changesContext = authorFollowUps.find((message) =>
      message.includes('#pullrequestreview-12'),
    );
    assert.match(
      changesContext,
      /clean worktree on the PR’s head branch or a local branch tracking it/,
    );
    assert.match(changesContext, /exact head SHA before applying fixes and running focused tests/);
    const conversationContext = authorFollowUps.find((message) =>
      message.includes('#issuecomment-26'),
    );
    assert.match(conversationContext, /Leave draft PRs in draft/);
    assert.match(
      conversationContext,
      /confirm the PR is open and its head matches the commit you pushed/,
    );
    for (const reference of [
      '#pullrequestreview-12',
      '#pullrequestreview-14',
      '#issuecomment-26',
      '#discussion_r15',
    ]) {
      const message = authorFollowUps.find((followUp) => followUp.includes(reference));
      assert.match(
        message,
        /After pushing the verified fix.*Use gh to request re-review on GitHub only from the authors of the linked feedback you fixed/,
      );
      assert.match(message, /Skip pending requests.*already approved the new head/);
      assert.match(message, /Verify the requests on GitHub/);
    }
    assert.doesNotMatch(authorMessages, /Leave review requests for me/);
    const feedbackLinks = Array.from(
      authorMessages.matchAll(/#(?:pullrequestreview-\d+|discussion_r\d+|issuecomment-\d+)/g),
      (match) => match[0],
    );
    assert.deepEqual(feedbackLinks.sort(), [
      '#discussion_r15',
      '#discussion_r16',
      '#issuecomment-26',
      '#pullrequestreview-12',
      '#pullrequestreview-14',
    ]);
    const reviewerMessages = rows.filter((row) => row.chat === reviewerChat);
    assert.equal(reviewerMessages.length, 2);
    assert.match(reviewerMessages[0].message, /Keep the review read-only/);
    assert.match(reviewerMessages[0].message, /Lead with your recommendation in bold/);
    assert.match(
      reviewerMessages[0].message,
      /\*\*Approve\*\*.*\*\*Request changes\*\*.*\*\*Hold off\*\*/,
    );
    assert.match(reviewerMessages[0].message, /Ask me before making any GitHub write/);
    assert.doesNotMatch(reviewerMessages[0].message, /Review Relay/);
    assert.match(reviewerMessages[1].message, /New commits landed.*my review is still requested/);
    assert.match(reviewerMessages[1].message, /Skip waiting for CI or polling it/);
    assert.ok(reviewerMessages[1].message.includes(newHead.slice(0, 12)));
    assert.match(reviewerMessages[1].message, /Compare against the last reviewed commit/);
    const retry = (event) =>
      fetch(`${origin}/api/retry/${event.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ status: event.status, sentAt: event.sentAt }),
      });
    const closedDelivery = final.events.find(
      (event) => event.number === 1 && event.kind === 'changes',
    );
    assert.equal(closedDelivery.canRetry, false);
    assert.equal((await retry(closedDelivery)).status, 409);
    const codexDelivery = final.events.find(
      (event) => event.number === 2 && event.kind === 'requested',
    );
    assert.equal(codexDelivery.canRetry, true);
    assert.ok(codexDelivery.sentAt >= codexDelivery.received);
    const responses = await Promise.all([retry(codexDelivery), retry(codexDelivery)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const resent = await waitFor((view) =>
      view.events.some(
        (event) =>
          event.id === codexDelivery.id &&
          event.status === 'queued' &&
          event.sentAt > codexDelivery.sentAt,
      ),
    );
    const codexMessages = (await readFile(deliveries, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(codexMessages.slice(rows.length), [reviewerMessages[0]]);

    assert.equal(hook(randomUUID(), 'SessionStart'), '');
    assert.equal(hook(claudeAuthor, 'SessionStart'), '');
    // A session that starts with feedback waiting gets woken with it right away.
    const authorWake = await listen(claudeAuthor);
    assert.equal(authorWake.code, 2);
    assert.match(authorWake.stderr, /^Review Relay delivered new GitHub activity/);
    assert.match(authorWake.stderr, /\/pull\/3#pullrequestreview-30/);
    assert.doesNotMatch(authorWake.stderr, /\/pull\/4/);
    assert.ok(
      authorWake.stderr.includes(
        `Check the linked path ${JSON.stringify(await realpath(temp))} first.`,
      ),
    );
    assert.match(
      authorWake.stderr,
      /create an isolated worktree at the PR head.*Leave local changes alone/,
    );
    assert.match(
      authorWake.stderr,
      /Once the focused tests pass, commit the fixes and push them to the existing PR branch/,
    );
    assert.match(authorWake.stderr, /Use gh to request re-review on GitHub/);
    assert.equal(hook(claudeAuthor, 'UserPromptSubmit', { prompt: 'Continue' }), '');
    const reviewContext = JSON.parse(
      hook(claudeReviewer, 'UserPromptSubmit', { prompt: 'Continue' }),
    ).hookSpecificOutput;
    assert.match(reviewContext.additionalContext, /\/pull\/4.*Keep the review read-only/s);
    const delivered = await waitFor(
      (view) => view.events.filter((event) => event.status === 'delivered').length === 2,
    );
    const claudeDelivery = delivered.events.find(
      (event) => event.number === 4 && event.kind === 'requested',
    );
    assert.equal(claudeDelivery.canRetry, true);
    assert.ok(claudeDelivery.sentAt >= claudeDelivery.received);
    // A newer listener for the same session replaces the older one.
    const replaced = listen(claudeReviewer);
    await waitFor(listening(claudeReviewer));
    const waiting = listen(claudeReviewer);
    assert.deepEqual(await replaced, { code: 0, stderr: '' });
    await waitFor(listening(claudeReviewer));
    // Requeued feedback wakes the idle session that is waiting for it.
    assert.equal((await retry(claudeDelivery)).status, 200);
    const reviewerWake = await waiting;
    assert.equal(reviewerWake.code, 2);
    assert.ok(
      reviewerWake.stderr.endsWith(
        reviewContext.additionalContext.split('\n\n').slice(1).join('\n\n'),
      ),
    );
    await waitFor((view) => !listening(claudeReviewer)(view));
    await waitFor((view) =>
      view.events.some(
        (event) =>
          event.id === claudeDelivery.id &&
          event.status === 'delivered' &&
          event.sentAt > claudeDelivery.sentAt,
      ),
    );

    const setPolling = (minutes) =>
      fetch(`${origin}/api/polling`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ minutes }),
      });
    assert.equal((await setPolling(0)).status, 400);
    assert.equal((await setPolling(2.5)).status, 400);
    assert.equal((await setPolling(2)).status, 200);
    await waitFor((view) => view.delivery.interval === 120_000);
    await stop();
    await start();
    const restarted = await waitFor((view) => view.delivery.lastPoll);
    assert.equal(restarted.delivery.interval, 120_000);
    assert.equal(restarted.delivery.mode, 'polling');
    assert.equal(
      restarted.events.find((event) => event.id === codexDelivery.id).sentAt,
      resent.events.find((event) => event.id === codexDelivery.id).sentAt,
    );
    const reviewerLink = restarted.links.find((link) => link.number === 2);
    const stopWatching = await fetch(`${origin}/api/links/${reviewerLink.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: '{}',
    });
    assert.equal(stopWatching.status, 200);
    const history = await waitFor((view) =>
      view.links.some((link) => link.number === 2 && link.status === 'stopped'),
    );
    assert.equal(history.links.find((link) => link.number === 2).thread, reviewerChat);

    assert.equal((await setPolling(1)).status, 200);
    const singleReviewer = randomUUID();
    const sharedReviewer = randomUUID();
    for (const [number, thread] of [
      [10, singleReviewer],
      [12, sharedReviewer],
      [14, sharedReviewer],
    ]) {
      github.pulls[number] = pull(number);
      github.timeline[number] = [];
      await publish();
      await link(`https://github.com/${repo}/pull/${number}`, thread);
    }
    for (const number of [4, 10, 12]) {
      github.pulls[number] = {
        ...pull(number),
        state: 'closed',
        merged: true,
        closed_at: new Date().toISOString(),
      };
    }
    await publish();
    await stop();
    await start();
    const merged = await waitFor(
      (view) =>
        hasEvent(view, 4, 'archive-ready', 'queued') &&
        hasEvent(view, 10, 'archive-ready', 'queued') &&
        hasEvent(view, 12, 'merged', 'archived'),
    );
    assert.deepEqual(
      merged.events
        .filter(({ kind }) => kind === 'archive-ready')
        .map(({ number }) => number)
        .sort((a, b) => a - b),
      [4, 10],
    );
    assert.equal(merged.links.find(({ number }) => number === 14).status, 'open');
    const archivePrompts = (await readFile(deliveries, 'utf8'))
      .trim()
      .split('\n')
      .map(JSON.parse)
      .filter(({ message }) => message.startsWith('GitHub merged'));
    assert.equal(archivePrompts.length, 1);
    assert.equal(archivePrompts[0].chat, singleReviewer);
    assert.match(archivePrompts[0].message, /okay to archive.*Leave the chat open for me/);
    const archiveWake = await listen(claudeReviewer);
    assert.equal(archiveWake.code, 2);
    assert.match(archiveWake.stderr, /GitHub merged .*\/pull\/4.*okay to archive/);
    assert.equal(hook(claudeReviewer, 'UserPromptSubmit', { prompt: 'Continue' }), '');
  } finally {
    if (app) await stop();
  }
});
