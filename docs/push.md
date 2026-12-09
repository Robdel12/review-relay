# GitHub push delivery

Polling works with your existing GitHub login. The optional Cloudflare relay holds signed events while your Mac sleeps. Set it up for one GitHub repository.

For an existing deployment, keep its Worker name when publishing an update so the relay URL and stored events stay with that deployment.

1. Set `GITHUB_REPOSITORY` in `wrangler.jsonc` to `owner/repo` and deploy with Wrangler from an approved Cloudflare account.
2. Generate two separate values with `openssl rand -hex 32`. Use `wrangler secret put` to store them as `GITHUB_WEBHOOK_SECRET` and `BRIDGE_TOKEN`.
3. Have an owner install a GitHub App on the repository with **Pull requests** and **Issues** read access. Point the app’s webhook at `https://<relay-host>/github`, use the webhook secret, and subscribe to **Pull request**, **Pull request review**, **Pull request review comment**, and **Issue comment**. The last subscription covers revision verdicts posted in the PR conversation.
4. Open **Settings → Push relay** in Review Relay and enter the relay URL and bridge token.
5. After GitHub sends a signed delivery and all active links are subscribed, run `review-relay cutover`.

The relay stores PR and event IDs so it can replay deliveries. Chat IDs and worktree paths stay on your Mac. GitHub delivery history can be used to resend events that missed the relay.

Push delivers explicit review requests. Catching new commits after a submitted review while the original request remains open requires polling.
