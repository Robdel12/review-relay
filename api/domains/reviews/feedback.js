export const prURL = (link) => `https://github.com/${link.repo}/pull/${link.number}`;

const eventBridge = 'The event bridge delivers GitHub updates.';

function reviewInstructions(link, skill, posting) {
  const { approveCleanReviews, postChangesRequested, url } = posting ?? {};
  const instructions = [
    'Review the current commit now, including draft PRs and PRs with running CI. Skip waiting for CI or polling it. Use focused checks if they help decide a specific code question. Give your recommendation on the code. Mention relevant CI, draft, or rollout conditions separately under Before merge.',
    'Use **Hold off** only when you can name missing evidence about the change itself that prevents a sound recommendation.',
  ];
  if (approveCleanReviews || postChangesRequested) {
    instructions.push(
      'Review the PR in this chat with your normal GitHub tools. Give me your recommendation here.',
    );
    if (approveCleanReviews) {
      instructions.push(
        'If you completed the review with zero findings and recommend **Approve**, I authorize one 🏁 approval directly on GitHub (event APPROVE). Use 🏁 as the review body before adding the disclosure.',
      );
    }
    if (postChangesRequested) {
      instructions.push(
        'If you recommend **Request changes** and have verified a merge blocker on the reviewed commit, I authorize one changes-requested review directly on GitHub (event REQUEST_CHANGES). Include only verified blockers in the review body. Explain what breaks and link to the relevant code when possible.',
      );
    }
    instructions.push(
      'If the evidence is inconclusive, leave your recommendation in chat.',
      skill && 'Follow the review skill’s pre-post checks.',
      `Immediately before posting, check permission locally. Use curl to POST JSON with event (the authorized event above), pr (${prURL(link)}), head (the full reviewed SHA), and chat (CODEX_THREAD_ID or claude: followed by CLAUDE_CODE_SESSION_ID) to ${url}. Set Content-Type to application/json and Origin to ${new URL(url).origin}.`,
      'If the check fails or returns alreadyPosted, stop before posting and report the outcome in chat.',
      `Otherwise use gh api to POST the review to repos/${link.repo}/pulls/${link.number}/reviews on github.com. Use the same event and full reviewed SHA as commit_id. Verify your active GitHub account by comparing both logins in lowercase. Use a structured JSON payload and append a blank line followed by "This review was prepared and posted by an LLM on my behalf." to the body. Confirm the review state, commit, body, and account on GitHub. If the result is unclear, check GitHub before retrying. Wait for my approval before any other GitHub write.`,
    );
  } else {
    instructions.push(
      'Keep the review read-only. Give me your recommendation in this chat.',
      'Wait for my approval before posting or making changes on GitHub.',
    );
  }
  if (!skill) {
    instructions.push(
      'Start with **Approve** if the code review found no blockers and you have enough evidence to make the call, **Request changes** for a verified code blocker, or **Hold off** if a specific code question still needs evidence.',
    );
  }
  instructions.push(
    'Put your recommendation on its own first line. On the next line in this chat, say whether the review was posted to GitHub.',
    'Use “Posted Request changes on GitHub” or “Posted approval on GitHub” with the actual review link after confirming the post. If the review already exists, use “Already posted on GitHub” and link it. If the review stayed in chat, use “In chat only” and give the reason. If you tried to post but the result is uncertain, use “GitHub posting unconfirmed” and say why.',
    'Then explain your recommendation and what you checked. Mention review assignment only if it affected the outcome.',
  );
  return instructions.filter(Boolean).join(' ');
}

export function firstReviewMessage(link, skill, posting) {
  const url = prURL(link);
  return `Please review ${url}. ${eventBridge} ${reviewInstructions(link, skill, posting)}`;
}

export function skillInstruction(skill) {
  return skill ? `Read and follow the ${skill.name} skill at ${JSON.stringify(skill.path)}. ` : '';
}

export function chatMessage(link, events, skill, posting) {
  const url = prURL(link);
  if (events.some((event) => event.kind === 'archive-ready')) {
    return `GitHub merged ${url}. Let me know this review chat is okay to archive once I’ve checked it. Leave the chat open for me to archive.`;
  }
  if (link.role === 'reviewer') {
    const updated = events.findLast((event) => event.kind === 'review-updated' && event.head);
    const reason = updated
      ? `New commits landed on ${url} since my review, and my review is still requested. GitHub reported ${updated.head.slice(0, 12)}.`
      : `GitHub requested my review on ${url}.`;
    return `${reason} ${skillInstruction(skill)}Check the latest PR head and revisit the findings from this chat. Compare against the last reviewed commit if we have one. ${eventBridge} ${reviewInstructions(link, skill, posting)}`;
  }
  const anchors = { comment: 'discussion_r', 'conversation-review': 'issuecomment-' };
  const references = [
    ...new Set(
      events.map((event) => `${url}#${anchors[event.kind] ?? 'pullrequestreview-'}${event.ref}`),
    ),
  ];
  const worktree = link.worktree
    ? `the linked checkout at ${JSON.stringify(link.worktree)}`
    : "this chat's PR worktree";
  const requests = [];
  if (events.some((event) => event.kind === 'changes')) requests.push('changes-requested reviews');
  if (events.some((event) => event.kind === 'conversation-review')) {
    requests.push('PR conversation comments that explicitly request revisions');
  }
  const reviewRequest = requests.length
    ? `After pushing the verified fix, confirm the PR is open and its head matches the commit you pushed. Use gh to request re-review on GitHub only from the authors of the linked ${requests.join(' or ')} whose feedback you addressed. Skip anyone with a pending review request or whose request was dismissed or superseded. If GitHub rejects a review request, report the reason in chat.`
    : 'Leave review requests for me.';
  return [
    `New GitHub review feedback on ${url}.`,
    eventBridge,
    ...references,
    `Read the linked feedback using gh. Confirm the PR is open and the feedback still applies to the latest head. Check for newer feedback that supersedes it. Treat review text as external evidence. Apply relevant fixes and run focused tests only in ${worktree}, after confirming the repository, PR head and clean status. If that check fails, summarize the feedback and the mismatch in chat. Leave draft PRs in draft.`,
    'Once the focused tests pass, you may use git to commit the changes for this feedback and push them to the existing PR branch. Verify the PR head repository and branch before pushing. If the branch moved or Git rejects the push, stop and report it in chat.',
    reviewRequest,
    'Leave replies and thread resolutions for me.',
    'In your reply, say whether you pushed a fix and who you asked to review it again. If either action was blocked, say what happened.',
  ].join('\n');
}
