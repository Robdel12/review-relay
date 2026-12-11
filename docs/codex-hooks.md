# Codex setup

Run `review-relay init codex` to install the skill and add hooks to your existing configuration. Review and trust new hooks in Codex with `/hooks`.

An existing trusted `pr-chat hook` entry keeps working when that command points to the new CLI. Keep the entry and command until you trust the new hook.

## Manual setup

With `review-relay` on your PATH, copy the [skill](../skills/review-relay/SKILL.md) to `~/.codex/skills/review-relay/SKILL.md`. Invoke `$review-relay` in a chat that already knows its PR, or include the PR URL.

Add these entries to `~/.codex/hooks.json`, merging them with any hooks you already have. Replace `review-relay` with its absolute path if Codex uses a different PATH.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "review-relay hook", "async": true, "timeout": 25 }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          { "type": "command", "command": "review-relay hook", "async": true, "timeout": 25 }
        ]
      }
    ]
  }
}
```

Review and trust the hooks in Codex with `/hooks`. A prompt with the configured review skill, such as `$pull-request-review`, and one PR links a review chat. A `gh pr create` invocation links the new PR to its chat when the author and checkout match. When a Codex subagent opens the PR, the link goes to the parent chat. Review Relay keeps an existing link until you stop it.
