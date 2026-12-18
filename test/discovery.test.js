import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startReviewRelay } from '../api/runtime.js';

test('starts fresh review chats, links the actual agent session, and remembers launches', {
  timeout: 30_000,
}, async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rr-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = 'example/example';
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', directory, ...args]);
  git('init', '--quiet');
  git('remote', 'add', 'origin', `https://github.com/${repo}.git`);

  const fixture = join(directory, 'github.json');
  const gh = join(directory, 'gh');
  const codex = join(directory, 'codex');
  const claude = join(directory, 'claude');
  const skill = join(directory, 'SKILL.md');
  const codexHome = join(directory, 'codex-home');
  const claudeHome = join(directory, 'claude-home');
  const skillName = 'review-checklist';
  const customCodexSkill = join(codexHome, 'skills', skillName, 'SKILL.md');
  const customClaudeSkill = join(claudeHome, 'skills', skillName, 'SKILL.md');
  for (const path of [customCodexSkill, customClaudeSkill]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '# Custom review skill\n');
  }
  const claudeLog = join(directory, 'claude.json');
  const codexLog = join(directory, 'codex.jsonl');
  const noticeLog = join(directory, 'notices.jsonl');
  const writeLog = join(directory, 'github-writes.txt');
  const head = 'a'.repeat(40);
  await writeFile(writeLog, '');
  const opener = join(directory, 'open');
  const openLog = join(directory, 'opened.jsonl');
  const notifier = join(directory, 'notifier');
  const codexId = randomUUID();
  const fallbackId = randomUUID();
  const failedId = randomUUID();
  const rpcLog = join(directory, 'codex-rpc.jsonl');
  const projectId = 'example-project';
  await writeFile(rpcLog, '');
  const claudeId = randomUUID();
  const attachId = claudeId.slice(0, 8);
  const github = {};
  async function publish() {
    const next = `${fixture}.next`;
    await writeFile(next, JSON.stringify(github));
    await rename(next, fixture);
  }
  function request(number, at, { previous = false, team = false } = {}) {
    const reviewer = { login: 'rob' };
    github[number] = {
      pull: {
        title: `Test PR ${number}`,
        number,
        state: 'open',
        user: { login: 'someone' },
        head: { sha: head },
        requested_reviewers: team ? [] : [reviewer],
      },
      timeline: [
        ...(previous
          ? [{ event: 'reviewed', user: reviewer, submitted_at: new Date(at - 1000).toISOString() }]
          : []),
        {
          id: number * 100 + (github[number]?.timeline.length ?? 0),
          event: 'review_requested',
          ...(team ? { requested_team: { slug: 'dev' } } : { requested_reviewer: reviewer }),
          created_at: new Date(at).toISOString(),
        },
      ],
    };
  }
  const executable = (path, source) =>
    writeFile(path, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  request(1, Date.now() - 100_000);
  await publish();
  await Promise.all([
    writeFile(skill, '# Test review skill\n'),
    executable(
      gh,
      `
      const { appendFileSync, readFileSync } = require('node:fs');
      const fixture = JSON.parse(readFileSync(${JSON.stringify(fixture)}, 'utf8'));
      const [, , command, flag, host, endpoint, ...args] = process.argv;
      if (command !== 'api' || flag !== '--hostname' || host !== 'github.com') process.exit(1);
      if (args.includes('--method') || args.includes('--raw-field') || args.includes('--field')) {
        appendFileSync(${JSON.stringify(writeLog)}, endpoint + '\\n');
        process.exit(5);
      }
      if (endpoint === 'user' && args.includes('--jq')) {
        console.log(process.env.RELAY_TEST_CLI_LOGIN ?? 'Rob');
        process.exit(0);
      }
      let body;
      if (endpoint === 'user') body = { login: 'rob' };
      if (endpoint.startsWith('search/issues?q=')) {
        if (fixture.searchUnavailable) process.exit(4);
        const q = new URLSearchParams(endpoint.split('?')[1]).get('q');
        if (!q.includes('repo:example/example') || !q.includes('review-requested:rob')) process.exit(2);
        body = { items: Object.keys(fixture).map((key) => ({ number: Number(key) })) };
      }
      const pr = endpoint.startsWith('repos/') ? endpoint.split('/')[4].split('?')[0] : null;
      if (pr && fixture[pr]) body = endpoint.includes('/timeline') ? fixture[pr].timeline : fixture[pr].pull;
      if (pr && endpoint.includes('/reviews')) body = fixture[pr]?.reviews ?? [];
      if (!body) process.exit(3);
      console.log(JSON.stringify(args.includes('--slurp') ? [body] : body));
    `,
    ),
    executable(
      claude,
      `
      const { appendFileSync } = require('node:fs');
      const args = process.argv.slice(2);
      if (args[0] === '--bg') {
        appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(args) + '\\n');
        console.error('backgrounded · ${attachId}');
        console.error('  claude attach ${attachId}    open in this terminal');
      } else if (args.join(' ') === 'agents --json --all') {
        console.log(JSON.stringify([{ id: '${attachId}', kind: 'background', cwd: process.cwd(), sessionId: '${claudeId}' }]));
      } else process.exit(1);
    `,
    ),
    executable(
      opener,
      `
      const { appendFileSync } = require('node:fs');
      appendFileSync(${JSON.stringify(openLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
      `,
    ),
    executable(
      notifier,
      `
      const { appendFileSync } = require('node:fs');
      appendFileSync(${JSON.stringify(noticeLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    `,
    ),
    executable(
      codex,
      `
      const { appendFileSync, readFileSync } = require('node:fs');
      const { createInterface } = require('node:readline');
      const args = process.argv.slice(2);
      if (args[0] === 'queue') {
        appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(args) + '\\n');
      } else if (args.join(' ') === 'app-server --listen stdio://') {
        if (process.env.CODEX_HOME !== ${JSON.stringify(codexHome)}) process.exit(2);
        const file = ${JSON.stringify(rpcLog)};
        const log = (row) => appendFileSync(file, JSON.stringify({ pid: process.pid, ...row }) + '\\n');
        const readLog = () => readFileSync(file, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse);
        const threads = ${JSON.stringify([codexId, fallbackId, failedId])};
        const results = {
          initialize: () => ({}),
          'project/list': () => ({
            data: [
              { id: 'unrelated', roots: [{ path: '/another/checkout' }] },
              { id: '${projectId}', roots: [{ path: process.cwd() }] },
            ],
            nextCursor: null,
          }),
          'thread/start': () => ({
            thread: { id: threads[readLog().filter((row) => row.method === 'thread/start').length] },
          }),
          'thread/name/set': () => ({}),
          'thread/read': ({ threadId }) => {
            const creator = readLog().find((row) => row.method === 'thread/name/set' && row.params.threadId === threadId);
            const closed = readLog().some((row) => row.pid === creator?.pid && row.method === 'closed');
            if (!closed) throw new Error('thread still has an active writer');
            return { thread: { id: threadId } };
          },
          'thread/queue/add': () => ({ queuedSubmission: {} }),
          'thread/queue/list': ({ threadId }) => {
            const opened = readFileSync(${JSON.stringify(openLog)}, 'utf8')
              .trim().split('\\n').map(JSON.parse)
              .filter((args) => args.includes('codex://threads/' + threadId));
            const queued = readLog().find((row) =>
              row.method === 'thread/queue/add' && row.params.threadId === threadId
            );
            const pending = threadId === '${codexId}' && opened.length < 2 && queued;
            return {
              data: pending ? [{ clientUserMessageId: queued.params.clientUserMessageId }] : [],
              nextCursor: null,
            };
          },
        };
        createInterface({ input: process.stdin })
          .on('line', (line) => {
            const message = JSON.parse(line);
            if (message.id === undefined) { log(message); return; }
            const firstProjectLookup = message.method === 'project/list' && !readLog().some((row) => row.method === 'project/list');
            const failedQueue = message.method === 'thread/queue/add' && message.params.threadId === '${failedId}';
            if (firstProjectLookup || failedQueue) {
              log(message);
              console.log(JSON.stringify({ id: message.id, error: { code: -32603, message: 'Temporarily unavailable' } }));
              return;
            }
            const result = results[message.method](message.params);
            log(message);
            console.log(JSON.stringify({ id: message.id, result }));
          })
          .on('close', () => {
            log({ method: 'closed' });
            if (readLog().some((row) =>
              row.pid === process.pid && row.method === 'thread/name/set' &&
              row.params.threadId === '${codexId}'
            )) {
              setInterval(() => {}, 10_000);
            }
          });
      } else process.exit(1);
    `,
    ),
  ]);

  async function waitForOpen(thread, count = 1) {
    const changes = watch(directory);
    try {
      const command = JSON.stringify(['-g', `codex://threads/${thread}`]);
      for (;;) {
        const cancel = new AbortController();
        const signal = AbortSignal.any([t.signal, cancel.signal]);
        const changed = once(changes, 'change', { signal }).catch((error) => {
          if (!cancel.signal.aborted) throw error;
        });
        try {
          const log = await readFile(openLog, 'utf8').catch(() => '');
          if (log.split('\n').filter((line) => line === command).length >= count) break;
          await changed;
        } finally {
          cancel.abort();
        }
      }
    } finally {
      changes.close();
    }
  }

  const requests = async () => (await readFile(rpcLog, 'utf8')).trim().split('\n').map(JSON.parse);
  const env = {
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    REVIEW_RELAY_PORT: '0',
    REVIEW_RELAY_STATE_DIR: join(directory, 'state'),
    REVIEW_RELAY_LEGACY: join(directory, 'no-legacy'),
    REVIEW_RELAY_NOTIFIER: notifier,
    REVIEW_RELAY_OPEN: opener,
    REVIEW_RELAY_POLL_MS: '150',
    REVIEW_RELAY_BATCH_MS: '100',
    REVIEW_RELAY_GH: gh,
    REVIEW_RELAY_CODEX: codex,
    REVIEW_RELAY_CODEX_REVIEW_SKILL: skill,
    REVIEW_RELAY_CLAUDE: claude,
  };
  let app = await startReviewRelay(env);
  const runCLI = promisify(execFile);
  function checkReview(pr, head, event, variables = {}) {
    return runCLI(
      process.execPath,
      [new URL('../cli.js', import.meta.url).pathname, 'check-review', pr, head, event],
      {
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          REVIEW_RELAY_PORT: new URL(app.origin).port,
          CODEX_THREAD_ID: codexId,
          CLAUDE_CODE_SESSION_ID: '',
          ...variables,
        },
      },
    );
  }
  t.after(() => app?.stop('test'));
  async function post(path, body, status = 200) {
    const response = await fetch(`${app.origin}${path}`, {
      signal: t.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.origin },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  async function snapshot() {
    const response = await fetch(`${app.origin}/api/state`, { signal: t.signal });
    assert.equal(response.status, 200);
    return response.json();
  }

  async function waitFor(accept) {
    const cancel = new AbortController();
    const response = await fetch(`${app.origin}/stream`, {
      signal: AbortSignal.any([t.signal, cancel.signal]),
    });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        assert.ok(!done, 'Dashboard closed');
        buffer += value;
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const view = JSON.parse(buffer.slice(6, end));
          buffer = buffer.slice(end + 2);
          if (accept(view)) return view;
        }
      }
    } finally {
      cancel.abort();
      reader.releaseLock();
    }
  }

  const initial = await waitFor(() => true);
  assert.equal(initial.reviewDiscovery, null);
  assert.equal(initial.reviewSkill, 'pull-request-review');
  assert.equal(initial.approveCleanReviews, false);
  assert.equal(initial.postChangesRequested, false);
  await post('/api/review-discovery', { provider: 'off', skill: '../review' }, 400);
  await post('/api/review-discovery', { provider: 'codex', cwd: '.' }, 400);
  await post(
    '/api/review-discovery',
    { provider: 'codex', cwd: directory, repo: 'example/other' },
    400,
  );
  github.searchUnavailable = true;
  await publish();
  await post('/api/review-discovery', {
    provider: 'codex',
    cwd: directory,
    repo: 'Example/Example',
  });
  await waitFor((view) => view.reviewDiscovery?.error);
  assert.equal((await snapshot()).reviewDiscovery.error, true);
  delete github.searchUnavailable;
  await publish();
  const enabled = await waitFor(
    (view) => view.reviewDiscovery?.lastCheck && !view.reviewDiscovery.error,
  );
  const recovered = (await snapshot()).reviewDiscovery;
  assert.equal(recovered.error, false);
  assert.ok(recovered.lastCheck >= enabled.reviewDiscovery.lastCheck);
  assert.deepEqual(enabled.links, []);
  assert.equal(enabled.reviewDiscovery.repo, repo);

  const timestamp = Date.now();
  request(2, timestamp);
  github[2].pull.draft = true;
  request(3, timestamp, { previous: true });
  request(4, timestamp, { team: true });
  await publish();
  const codexView = await waitFor((view) => view.links.some(({ number }) => number === 2));
  assert.deepEqual(
    codexView.links.map(({ number, role, provider, thread }) => [number, role, provider, thread]),
    [[2, 'reviewer', 'codex', codexId]],
  );
  const newReview = codexView.events.find((event) => event.kind === 'review-queued');
  assert.ok(newReview);
  assert.equal(newReview.number, 2);
  assert.equal(newReview.thread, codexId);
  assert.equal(newReview.status, 'linked');
  assert.equal(newReview.canRetry, false);
  await post(`/api/retry/${newReview.id}`, {}, 409);
  const first = await requests();
  assert.equal(first.filter(({ method }) => method === 'project/list').length, 2);
  assert.equal(first.filter(({ method }) => method === 'thread/start').length, 1);
  const created = first.find(({ method }) => method === 'thread/start');
  assert.deepEqual(
    first.slice(first.findIndex((row) => row.pid === created.pid)).map(({ method }) => method),
    [
      'initialize',
      'initialized',
      'project/list',
      'thread/start',
      'thread/name/set',
      'closed',
      'initialize',
      'initialized',
      'thread/read',
      'thread/queue/add',
      'closed',
    ],
  );
  const named = first.find(({ method }) => method === 'thread/name/set');
  const firstPrompt = first.find(({ method }) => method === 'thread/queue/add');
  assert.deepEqual(created.params, {
    cwd: directory,
    model: 'gpt-6.2-sol',
    projectId,
    historyMode: 'paginated',
  });
  assert.equal(named.params.name, '🔎 PR: Test PR 2 (#2)');
  assert.notEqual(firstPrompt.pid, created.pid);
  assert.equal(firstPrompt.params.threadId, codexId);
  const firstMessage = firstPrompt.params.input[0].text;
  assert.match(firstMessage, /\$pull-request-review.*\/pull\/2.*read-only/s);
  assert.doesNotMatch(firstMessage, /I authorize|check-review/);
  assert.match(firstMessage, /Lead with your recommendation in bold/);
  assert.match(firstMessage, /Review the current PR head, including drafts.*Skip waiting for CI/);
  assert.match(firstMessage, /merge conditions separately under \*\*Before merge\*\*/);
  assert.doesNotMatch(firstMessage, /Review Relay/);
  assert.deepEqual(firstPrompt.params.input[1], {
    type: 'skill',
    name: 'pull-request-review',
    path: skill,
  });

  await waitForOpen(codexId, 2);
  const afterWake = await requests();
  assert.ok(
    afterWake.some(
      ({ method, params }) => method === 'thread/queue/list' && params.threadId === codexId,
    ),
  );
  assert.equal(afterWake.filter(({ method }) => method === 'thread/queue/add').length, 1);

  const approval = { pr: `https://github.com/${repo}/pull/2`, head, chat: codexId };
  const changeRequest = { ...approval, event: 'REQUEST_CHANGES' };
  await post('/api/approval-check', approval, 403);
  await assert.rejects(
    checkReview(approval.pr, head, 'APPROVE'),
    /Automatic review approvals are off/,
  );
  await post('/api/review-discovery', {
    provider: 'codex',
    cwd: directory,
    skill: skillName,
    approveCleanReviews: true,
  });
  await post('/api/approval-check', { ...approval, chat: randomUUID() }, 409);
  await post('/api/approval-check', { ...approval, head: 'b'.repeat(40) }, 409);
  await post('/api/review-post-check', changeRequest, 403);
  assert.deepEqual(await post('/api/approval-check', approval), {
    login: 'rob',
    head,
    alreadyApproved: false,
  });
  assert.equal(
    (await checkReview(approval.pr, head, 'APPROVE')).stdout.trim(),
    `Ready to post with gh as Rob on ${head}`,
  );
  await assert.rejects(
    checkReview(approval.pr, head, 'APPROVE', { RELAY_TEST_CLI_LOGIN: 'someone' }),
    /active gh account differs/,
  );
  await assert.rejects(
    checkReview(approval.pr, 'b'.repeat(40), 'APPROVE'),
    /no longer open on the reviewed commit/,
  );
  await post('/api/approve', approval, 404);
  github[2].reviews = [{ id: 75, state: 'APPROVED', commit_id: head, user: { login: 'rob' } }];
  await publish();
  assert.deepEqual(await post('/api/approval-check', approval), {
    alreadyApproved: true,
    url: `${approval.pr}#pullrequestreview-75`,
  });
  assert.equal(
    (await checkReview(approval.pr, head, 'APPROVE')).stdout.trim(),
    `Already posted on GitHub at ${approval.pr}#pullrequestreview-75`,
  );
  const updated = await waitFor((view) => view.reviewSkill === skillName);
  assert.equal(updated.reviewDiscovery.since, enabled.reviewDiscovery.since);
  request(2, Date.now());
  await publish();
  await waitFor((view) =>
    view.events.some(({ number, status }) => number === 2 && status === 'queued'),
  );
  await waitForOpen(codexId, 3);
  const queued = JSON.parse(await readFile(codexLog, 'utf8'));
  assert.deepEqual(queued.slice(0, 3), ['queue', '--thread', codexId]);
  const followUp = queued[queued.indexOf('--message') + 1];
  assert.ok(followUp.includes(customCodexSkill));
  assert.match(followUp, /review-checklist skill.*GitHub is the source of truth.*Use gh/);
  assert.match(followUp, /I authorize one GitHub approval \(event APPROVE\).*suggestions optional/);
  assert.doesNotMatch(followUp, /zero findings|event REQUEST_CHANGES/);
  assert.match(followUp, /use gh to verify the active GitHub account is rob.*reviewed SHA/);
  assert.match(followUp, /GitHub still requests your review directly/);
  assert.doesNotMatch(followUp, /curl|check-review|review-post-check|127\.0\.0\.1/);
  assert.match(
    followUp,
    /gh api to POST the review directly to GitHub.*\/pulls\/2\/reviews.*commit_id/,
  );
  assert.match(followUp, /Before requesting a GitHub write.*full reviewed SHA/);
  assert.match(followUp, /Wait if the sandbox asks for confirmation/);
  assert.match(followUp, /If it denies the write, stop and report why/);
  assert.match(followUp, /This review was prepared and posted by an LLM on my behalf/);
  assert.match(followUp, /This message relays GitHub activity/);
  assert.match(followUp, /say whether you posted and link the confirmed GitHub review/);
  assert.doesNotMatch(followUp, /pr-chat|Review Relay/);
  await post(`/api/links/${codexView.links[0].id}`, {});
  await post('/api/review-discovery', {
    provider: 'claude',
    cwd: directory,
    approveCleanReviews: false,
    postChangesRequested: true,
  });

  const claudeEnabled = await waitFor((view) => view.reviewDiscovery?.provider === 'claude');
  request(2, Date.now());
  request(5, Date.now());
  github[5].pull.draft = true;
  await publish();
  const after = await waitFor(
    (view) =>
      view.reviewDiscovery?.lastCheck > claudeEnabled.reviewDiscovery.since &&
      view.links.some(({ number }) => number === 5),
  );
  assert.deepEqual(
    after.links.map(({ number, status }) => [number, status]),
    [
      [5, 'open'],
      [2, 'stopped'],
    ],
  );
  assert.equal(after.links[0].thread, claudeId);
  assert.equal(after.links[0].attach_id, attachId);
  const args = JSON.parse(await readFile(claudeLog, 'utf8'));
  assert.deepEqual(args.slice(0, 6), [
    '--bg',
    '--name',
    '🔎 PR: Test PR 5 (#5)',
    '--model',
    'claude-opus-5-5',
    '--',
  ]);
  assert.match(args[6], /review-checklist.*\/pull\/5.*GitHub is the source of truth.*Use gh/);
  assert.match(
    args[6],
    /\*\*Request changes\*\* for a verified merge blocker, I authorize one GitHub changes-requested review \(event REQUEST_CHANGES\)/,
  );
  assert.match(
    args[6],
    /gh api to POST the review directly to GitHub.*\/pulls\/5\/reviews.*commit_id/,
  );
  assert.match(args[6], /This review was prepared and posted by an LLM on my behalf/);
  assert.match(args[6], /Lead with your recommendation in bold.*say whether you posted/);
  assert.match(args[6], /use gh to verify the active GitHub account is rob.*reviewed SHA/);
  assert.doesNotMatch(args[6], /event APPROVE|check-review|review-post-check|127\.0\.0\.1/);
  assert.doesNotMatch(args[6], /pr-chat|Review Relay/);
  assert.ok(args[6].includes(customClaudeSkill));

  const changes = {
    pr: `https://github.com/${repo}/pull/5`,
    head,
    chat: `claude:${claudeId}`,
    event: 'REQUEST_CHANGES',
  };
  await post('/api/review-post-check', { ...changes, event: 'APPROVE' }, 403);
  await post('/api/review-post-check', { ...changes, chat: claudeId }, 409);
  assert.deepEqual(await post('/api/review-post-check', changes), {
    login: 'rob',
    head,
    alreadyPosted: false,
  });
  assert.equal(
    (
      await checkReview(changes.pr, head, changes.event, { CLAUDE_CODE_SESSION_ID: claudeId })
    ).stdout.trim(),
    `Ready to post with gh as Rob on ${head}`,
  );
  github[5].reviews = [
    { id: 76, state: 'CHANGES_REQUESTED', commit_id: head, user: { login: 'rob' } },
  ];
  await publish();
  assert.deepEqual(await post('/api/review-post-check', changes), {
    alreadyPosted: true,
    url: `${changes.pr}#pullrequestreview-76`,
  });
  const nextHead = 'b'.repeat(40);
  github[5].pull.head.sha = nextHead;
  await publish();
  await post('/api/review-post-check', changes, 409);
  assert.deepEqual(await post('/api/review-post-check', { ...changes, head: nextHead }), {
    login: 'rob',
    head: nextHead,
    alreadyPosted: false,
  });
  github[5].reviews.push({
    id: 77,
    state: 'APPROVED',
    commit_id: nextHead,
    user: { login: 'rob' },
  });
  await publish();
  await post('/api/review-post-check', { ...changes, head: nextHead }, 409);
  await post('/api/review-discovery', {
    provider: 'claude',
    cwd: directory,
    postChangesRequested: false,
  });
  await post('/api/review-post-check', { ...changes, head: nextHead }, 403);

  await post('/api/review-discovery', {
    provider: 'codex',
    cwd: directory,
    skill: 'missing-review-skill',
    approveCleanReviews: false,
  });
  request(6, Date.now());
  await publish();
  const fallback = await waitFor((view) => view.links.some(({ thread }) => thread === fallbackId));
  const fallbackInput = (await requests()).findLast(({ method }) => method === 'thread/queue/add')
    .params.input;
  assert.equal(fallbackInput.length, 1);
  assert.match(fallbackInput[0].text, /^Please review .*\/pull\/6.*read-only/s);
  assert.match(
    fallbackInput[0].text,
    /\*\*Approve\*\* if you would merge the PR as written.*optional.*\*\*Request changes\*\* only for a verified issue worth stopping the merge.*\*\*Hold off\*\*/,
  );
  assert.doesNotMatch(fallbackInput[0].text, /check-review|gh api to POST/);
  await waitForOpen(fallbackId);

  await app.stop('test restart');
  app = await startReviewRelay(env);
  const restarted = await waitFor((view) => view.reviewDiscovery?.lastCheck);
  assert.deepEqual(restarted.links, fallback.links);
  assert.equal(restarted.reviewSkill, 'missing-review-skill');
  assert.equal(restarted.approveCleanReviews, false);
  assert.equal(restarted.postChangesRequested, false);
  await post(
    '/api/approval-check',
    { pr: `https://github.com/${repo}/pull/6`, head, chat: fallbackId },
    403,
  );
  assert.equal(await readFile(writeLog, 'utf8'), '');
  const opened = (await readFile(openLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(opened, [
    ['-g', `codex://threads/${codexId}`],
    ['-g', `codex://threads/${codexId}`],
    ['-g', `codex://threads/${codexId}`],
    ['-g', `codex://threads/${fallbackId}`],
  ]);
  assert.equal(restarted.events.find((event) => event.id === newReview.id).thread, codexId);
  const notices = (await readFile(noticeLog, 'utf8')).trim().split('\n').map(JSON.parse);
  const newChatNotice = notices.find((args) => args.includes(`codex://threads/${codexId}`));
  assert.ok(newChatNotice?.includes('Queued in Codex. Follow along in the linked chat.'));
  assert.equal((await requests()).filter(({ method }) => method === 'thread/queue/add').length, 2);
  assert.equal((await readFile(claudeLog, 'utf8')).trim().split('\n').length, 1);

  request(7, Date.now());
  await publish();
  const failed = await waitFor((view) => view.reviewDiscovery?.unresolved?.number === 7);
  assert.equal(failed.reviewDiscovery.unresolved.status, 'failed');
  assert.ok(failed.links.every(({ number }) => number !== 7));
  await app.stop('restart after ambiguous launch');
  app = await startReviewRelay(env);
  const stillFailed = await waitFor((view) => view.reviewDiscovery?.lastCheck);
  assert.equal(stillFailed.reviewDiscovery.unresolved.number, 7);
  assert.equal((await requests()).filter(({ method }) => method === 'thread/start').length, 3);
  assert.equal((await requests()).filter(({ method }) => method === 'thread/queue/add').length, 3);

  await post('/api/review-discovery', { provider: 'off', skill: ' ' });
  const disabled = await waitFor((view) => !view.reviewDiscovery);
  assert.equal(disabled.reviewSkill, 'pull-request-review');
});
