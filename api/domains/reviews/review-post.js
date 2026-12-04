import { parseChat, parsePR } from '../../../protocol.js';
import { InputError } from './input-error.js';

export function createReviewPostCheck({ store, github }) {
  return async function checkReviewPost({ pr, chat, head, event }) {
    const fields = parsePR(pr);
    const session = parseChat(chat);
    if (!fields || !session) throw new InputError('Pass a GitHub PR URL and a linked chat.');

    function authorize() {
      return store.transaction(async (rows) => {
        if (event === 'APPROVE' && !(await rows.approveCleanReviews())) {
          throw new InputError('Automatic clean-review approvals are off.', 403);
        }
        if (event === 'REQUEST_CHANGES' && !(await rows.postChangesRequested())) {
          throw new InputError('Automatic change requests are off.', 403);
        }
        const link = await rows.openWatch(fields.repo, fields.number);
        if (
          link?.role !== 'reviewer' ||
          link.provider !== session.provider ||
          link.thread !== session.thread
        ) {
          throw new InputError('This chat needs an active reviewer link for the PR.', 409);
        }
        return link;
      });
    }

    try {
      const link = await authorize();
      const result = await github.checkReviewPost(link, head.toLowerCase(), event);
      if ((await authorize()).id !== link.id) {
        throw new InputError('The review link changed. Check it before posting.', 409);
      }
      return result;
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(
        'Could not check permission for the review. Check GitHub before posting.',
        502,
      );
    }
  };
}
