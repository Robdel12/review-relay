import { createHash } from 'node:crypto';
import { normalizeEvent } from '../../protocol.js';
import { hasDirectReviewRequest, latestDirectReviewRequest } from './review-requests.js';

const commitSha = /^[a-f0-9]{40}$/i;
const submittedStates = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'];

function deliveryId(linkId, key) {
  const hash = createHash('sha256').update(`${linkId}:${key}`).digest('hex');
  const suffix = [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join('-');
  return `${linkId}:${suffix}`;
}

export async function pollLink(link, api, previous = new Set()) {
  const endpoint = `repos/${link.repo}/pulls/${link.number}`;
  const pull = await api(endpoint);
  const envelope = { repository: { full_name: link.repo }, pull_request: pull };
  const result = [];
  function collect(type, action, key, time, fields) {
    const received = Date.parse(time);
    if (!Number.isFinite(received) || received < link.created || previous.has(key)) return;
    const event = normalizeEvent(type, { ...envelope, action, ...fields }, link);
    if (event) result.push({ ...event, id: deliveryId(link.id, key), link: link.id, received });
  }

  if (pull.state === 'closed') {
    const kind = pull.merged ? 'merged' : 'closed';
    return [
      {
        kind,
        id: deliveryId(link.id, kind),
        link: link.id,
        received: Date.parse(pull.closed_at) || Date.now(),
      },
    ];
  }
  const reviewing = link.role === 'reviewer';
  if (reviewing && (pull.draft || !hasDirectReviewRequest(pull, link.login))) return result;

  const timeline = await api(
    `repos/${link.repo}/issues/${link.number}/timeline?per_page=100`,
    true,
  );
  if (reviewing) {
    const request = latestDirectReviewRequest(timeline, link.login);
    if (!request) return result;
    const requestedAt = Date.parse(request.created_at);
    if (!Number.isFinite(requestedAt)) return result;

    const reviews = await api(`${endpoint}/reviews?per_page=100`, true);
    const current = await api(endpoint);
    if (current.state !== 'open' || current.draft || !hasDirectReviewRequest(current, link.login)) {
      return result;
    }
    const reviewsSinceRequest = reviews.filter(
      (review) =>
        review.user?.login?.toLowerCase() === link.login &&
        submittedStates.includes(review.state) &&
        Date.parse(review.submitted_at) > requestedAt &&
        commitSha.test(review.commit_id),
    );
    if (!reviewsSinceRequest.length) {
      collect('pull_request', 'review_requested', `request/${request.id}`, request.created_at, {
        pull_request: current,
        requested_reviewer: request.requested_reviewer,
      });
      return result;
    }

    const head = current.head?.sha;
    const reviewedSinceLinking = reviewsSinceRequest.some(
      (review) => Date.parse(review.submitted_at) >= link.created,
    );
    const headAlreadyReviewed = reviewsSinceRequest.some((review) => review.commit_id === head);
    if (commitSha.test(head) && reviewedSinceLinking && !headAlreadyReviewed) {
      result.push({
        kind: 'review-updated',
        head,
        id: deliveryId(link.id, `rereview/${request.id}/${head}`),
        link: link.id,
        received: Date.now(),
      });
    }
    return result;
  }
  for (const event of timeline) {
    if (event.event === 'reviewed' && typeof event.state === 'string') {
      collect('pull_request_review', 'submitted', `review/${event.id}`, event.submitted_at, {
        review: { ...event, state: event.state.toLowerCase() },
      });
    }
    if (event.event === 'commented') {
      collect('issue_comment', 'created', `conversation/${event.id}`, event.created_at, {
        issue: { ...pull, pull_request: {} },
        comment: event,
      });
    }
  }
  if (pull.draft) return result;
  const since = encodeURIComponent(new Date(link.created).toISOString());
  const comments = await api(`${endpoint}/comments?per_page=100&since=${since}`, true);
  for (const comment of comments) {
    collect('pull_request_review_comment', 'created', `comment/${comment.id}`, comment.created_at, {
      comment,
    });
  }
  return result;
}
