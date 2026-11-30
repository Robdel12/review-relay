import { parseChat, parsePR } from '../../../protocol.js';
import { InputError } from './input-error.js';

export function createApproval({ store, github }) {
  const inFlight = new Set();

  return async function approve({ pr, chat, head }) {
    const fields = parsePR(pr);
    const session = parseChat(chat);
    if (!fields || !session) throw new InputError('Pass a GitHub PR URL and a linked chat.');

    function authorize() {
      return store.transaction(async (rows) => {
        if (!(await rows.approveCleanReviews())) {
          throw new InputError('Automatic clean-review approvals are off.', 403);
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

    const key = `${fields.repo}#${fields.number}`;
    if (inFlight.has(key)) throw new InputError('An approval is already in progress.', 409);
    inFlight.add(key);
    try {
      const link = await authorize();
      return await github.approveReview(link, head.toLowerCase(), async () => {
        if ((await authorize()).id !== link.id) {
          throw new InputError('The review link changed. Check it before approving.', 409);
        }
      });
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(
        'Could not confirm the approval. Check GitHub before trying again.',
        502,
      );
    } finally {
      inFlight.delete(key);
    }
  };
}
