# Review Relay

I kept checking GitHub to see if a PR needed another look. The chat where I’d worked on it already had the context, so I built Review Relay to send GitHub activity there.

![Review Relay dashboard with example pull requests and delivery history](docs/dashboard.png)

## Get started

You’ll need macOS, Node 24+, a signed-in GitHub CLI, and either Codex Desktop or Claude Code. Run these from the checkout.

```sh
npm ci
npm link
review-relay init
REVIEW_RELAY_GH="$(command -v gh)" review-relay start
```

`review-relay init` adds hooks and a skill. Pass `codex` or `claude` to set up just one. In Codex, trust the hooks with `/hooks`. Then open the dashboard to see what’s linked. [Dashboard](http://127.0.0.1:4317) · [Manual Codex setup](docs/codex-hooks.md)

## Link a PR

Use `$review-relay` in Codex or `/review-relay <PR URL>` in Claude Code. You can also run `review-relay link <PR URL>` from the chat. From a terminal, pass the chat link or Claude session ID as a second argument, such as `claude:<session-id>`. Add `--worktree <path>` if the PR has its own checkout.

The hooks can link a PR you open with `gh pr create` or a review you start with your configured skill. To have Relay open chats for new review requests, pick an agent and a trusted local checkout in **Settings → Review chats**. Relay defaults to `pull-request-review` and falls back to a built-in prompt if the skill is missing. Open a new review chat from the delivery log or use **Copy attach command** for Claude Code.

## What lands in the chat

- **Your PRs.** Changes requested, comment-only reviews with a note, and inline feedback. A repo owner, member, or collaborator can also start a PR conversation comment with **Revise** or **Request changes** to kick off a follow-up. Approvals stay quiet.
- **PRs you review.** Direct review and re-review requests. Polling also catches new commits after you submit a review if GitHub still lists you as a requested reviewer.

Relay uses your `gh` login, checks every two minutes by default, and catches up on open PRs when your Mac is back online. Codex gets a queued message. In Claude Code, a listener hook keeps each open chat connected to Relay and wakes it when feedback arrives, even if it’s idle. If the chat isn’t running, Relay reopens it in the Claude desktop app so it can pick the feedback up. Notifications open the linked chat. Run `review-relay init claude` again after updating to install the listener. You can change the interval in the toolbar and use **Retry** or **Requeue** in the delivery log. [Optional GitHub webhooks](docs/push.md)

The agent reviews in the chat and uses Git and GitHub for any authorized actions. For your PRs, that can include pushing a fix and requesting re-review from someone whose requested changes it addressed. Use author watches with repos and reviewers you trust.

In **Settings → Review chats**, you can let the agent post a 🏁 approval with optional suggestions or request changes for a verified merge blocker. Each setting adds its permission to new review messages. The agent uses `gh` to check and post directly on GitHub, including on drafts.

## How a watch ends

Closing or merging the PR moves it to History. You can also stop watching from the dashboard or run `review-relay unlink <PR URL>`. When a PR merges, a reviewer chat linked to just that PR gets a note so you can check it and archive it.

```mermaid
flowchart LR
    Link["Link a PR to a chat"] --> Watch["Watch GitHub activity"]
    Fresh["New review request"] -->|"If enabled"| Link
    Watch -->|"Feedback or review request"| Chat["Queue a message in the chat"]
    Chat --> Watch
    Watch -->|"Merge, close, or stop watching"| History["Move the link to History"]
```

## Development

Relay runs locally with Cricket and SQLite. Run `npm run check` and `npm test` before pushing.
