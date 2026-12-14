import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('init installs both agents without replacing existing hooks, settings or a custom skill', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-relay-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const codex = join(dir, 'codex settings');
  const claude = join(dir, "claude's settings");
  const hooks = join(codex, 'hooks.json');
  const settings = join(claude, 'settings.json');
  const personal = join(codex, 'skills', 'review-relay', 'SKILL.md');
  const installed = join(claude, 'skills', 'review-relay', 'SKILL.md');
  const env = {
    ...process.env,
    CODEX_HOME: codex,
    CLAUDE_CONFIG_DIR: claude,
    REVIEW_RELAY_PORT: '1',
  };
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const original = { hooks: [{ type: 'command', command: 'echo existing' }] };
  const trusted = { type: 'command', command: '/local/bin/pr-chat hook', async: true };
  const legacyPostToolUse = { matcher: '^Bash$', hooks: [trusted] };
  const managed = {
    hooks: [{ type: 'command', command: "PR_CHAT_INIT=1 '/path/to/cli.js' hook claude" }],
  };
  const oldPickup = {
    matcher: 'startup|resume',
    hooks: [
      {
        type: 'command',
        command: "REVIEW_RELAY_INIT=1 '/path/to/cli.js' hook claude",
        timeout: 25,
      },
    ],
  };
  await mkdir(join(codex, 'skills', 'review-relay'), { recursive: true });
  await mkdir(claude, { recursive: true });
  await writeFile(personal, 'My personal skill');
  await writeFile(
    hooks,
    JSON.stringify({ hooks: { UserPromptSubmit: [original], PostToolUse: [legacyPostToolUse] } }),
  );
  await writeFile(
    settings,
    JSON.stringify({
      theme: 'dark',
      hooks: { Stop: [original], UserPromptSubmit: [managed], SessionStart: [oldPickup] },
    }),
  );

  execFileSync(process.execPath, [cli, 'init'], { env });
  const codexConfig = await readFile(hooks, 'utf8');
  const claudeConfig = await readFile(settings, 'utf8');
  assert.equal(await readFile(personal, 'utf8'), 'My personal skill');
  assert.match(await readFile(installed, 'utf8'), /name: review-relay.*CLAUDE_CODE_SESSION_ID/s);
  assert.deepEqual(JSON.parse(codexConfig).hooks.UserPromptSubmit[0], original);
  assert.deepEqual(JSON.parse(codexConfig).hooks.PostToolUse, [legacyPostToolUse]);
  const { theme, hooks: claudeHooks } = JSON.parse(claudeConfig);
  assert.equal(theme, 'dark');
  assert.equal(claudeHooks.UserPromptSubmit.length, 1);
  assert.match(claudeHooks.UserPromptSubmit[0].hooks[0].command, /^REVIEW_RELAY_INIT=1 /);
  // The old SessionStart pickup becomes the listener, and Stop gets one after the user's hook.
  assert.equal(claudeHooks.SessionStart.length, 1);
  assert.equal(claudeHooks.Stop.length, 2);
  assert.deepEqual(claudeHooks.Stop[0], original);
  for (const handler of [claudeHooks.SessionStart[0].hooks[0], claudeHooks.Stop[1].hooks[0]]) {
    assert.deepEqual(Object.keys(handler).sort(), ['asyncRewake', 'command', 'timeout', 'type']);
    assert.equal(handler.asyncRewake, true);
    assert.equal(handler.timeout, 604_800);
    assert.match(handler.command, /^REVIEW_RELAY_INIT=1 .* hook claude-listen$/);
    assert.equal(
      execFileSync('/bin/sh', ['-c', handler.command], { input: '{}', encoding: 'utf8' }),
      '',
    );
  }

  execFileSync(process.execPath, [cli, 'init'], { env });
  assert.equal(await readFile(hooks, 'utf8'), codexConfig);
  assert.equal(await readFile(settings, 'utf8'), claudeConfig);
});
