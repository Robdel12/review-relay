export function hasDirectReviewRequest(pull, login) {
  return pull.requested_reviewers?.some((person) => person.login?.toLowerCase() === login);
}

export function latestDirectReviewRequest(timeline, login) {
  return timeline.findLast(
    (event) =>
      event.event === 'review_requested' &&
      event.requested_reviewer?.login?.toLowerCase() === login,
  );
}
