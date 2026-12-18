import { z } from '@robdel12/cricket';
import { defineJob, localQueue, state } from '@robdel12/cricket/jobs';
import { uuid } from '../../../protocol.js';

export const wakeKey = 'wake';
const queue = localQueue({ name: 'review-relay' });
const wakeQueue = localQueue({ name: queue.name, coalesceKey: wakeKey });
const empty = z.strictObject({});
const codexWakeDelays = [5000, 15_000, 60_000];

export const pollReviews = defineJob({
  name: 'reviews.poll',
  input: empty,
  queue: wakeQueue,
  state: state.derived({ from: ['links', 'settings'] }),
  async run({ services: { reviews }, logger }) {
    const links = await reviews.beginPoll();
    if (!links.length) return;
    let error = false;
    try {
      const login = await reviews.github.login();
      for (const link of links) {
        try {
          if (login !== link.login) throw new Error('GitHub login changed');
          const old = reviews.legacy[`${link.repo}#${link.number}`];
          const sameWatch =
            old?.thread === link.thread && old.login === link.login && old.role === link.role;
          const events = await reviews.github.poll(link, new Set(sameWatch ? old.seen : []));
          await reviews.ingest(events);
        } catch {
          error = true;
          logger.warn('github.watch.check_failed', { number: link.number });
        }
      }
    } catch {
      error = true;
      logger.warn('github.login.check_failed');
    } finally {
      await reviews.finishPoll(error);
    }
  },
});

export const discoverReviews = defineJob({
  name: 'reviews.discover',
  input: empty,
  queue: wakeQueue,
  state: state.derived({ from: ['events', 'links', 'review_starts', 'settings'] }),
  async run({ services: { reviews }, logger, jobs }) {
    await reviews.discovery.run(logger, async ({ id, submissionId }) => {
      await jobs.enqueue(notifyAgent, { id, reason: 'review-started' });
      if (submissionId) {
        await jobs.enqueue(
          checkCodexStart,
          { id, submissionId, check: 0 },
          {
            runAt: new Date(Date.now() + codexWakeDelays[0]),
          },
        );
      }
    });
  },
});

export const dispatchFeedback = defineJob({
  name: 'reviews.deliver',
  input: empty,
  queue: wakeQueue,
  state: state.derived({ from: ['events', 'links', 'settings'] }),
  async run({ services: { reviews }, logger, jobs }) {
    try {
      for (;;) {
        const at = Date.now();
        const batch = await reviews.nextBatch(at);
        if (!batch) break;
        const { watch, events, eligible, message } = batch;
        if (!eligible) {
          await reviews.recordAttempt(watch.id, events, { type: 'cancelled' });
          continue;
        }
        let outcome;
        let reason;
        try {
          reason = await reviews.agents.deliver(watch, message);
          outcome = { type: 'accepted', at: Date.now() };
        } catch (error) {
          logger.warn(`${watch.provider}.delivery.failed`, {
            number: watch.number,
            code: error.code ?? error.name,
          });
          outcome = { type: 'rejected', at, timedOut: Boolean(error.killed) };
        }
        await reviews.recordAttempt(watch.id, events, outcome);
        if (outcome.type === 'accepted') {
          if (events[0].kind === 'archive-ready') reason = 'archive-ready';
          await jobs.enqueue(notifyAgent, { id: watch.id, reason });
        }
        reviews.changed();
      }
    } finally {
      await reviews.scheduleDelivery();
    }
  },
});

const notifications = Object.freeze({
  'archive-ready': 'The PR merged. Check the review chat when you’re ready to archive it.',
  'claude-sent': 'Sent to the linked Claude chat.',
  'claude-opened': 'Opened the linked Claude chat to pick it up.',
  'claude-waiting':
    'Feedback is waiting. Send any message in the linked Claude chat to pick it up.',
  'review-started': 'GitHub requested your review. Open Review Relay to attach to Claude Code.',
  'codex-requested': 'Your review was requested. Open the linked chat.',
  'codex-feedback': 'New feedback was queued. Open the linked chat.',
});

function codexNotice(reason, opened) {
  if (reason === 'archive-ready') return notifications[reason];
  if (opened) return 'Queued in Codex. Follow along in the linked chat.';
  return reason === 'review-started'
    ? 'Open the chat in Codex to start the queued review.'
    : notifications[reason];
}

export const notifyAgent = defineJob({
  name: 'reviews.notify',
  input: z.strictObject({ id: z.string().regex(uuid), reason: z.enum(Object.keys(notifications)) }),
  queue,
  state: state.derived({ from: ['links'] }),
  async run({ services: { reviews }, input, logger }) {
    const link = await reviews.watchForNotice(input.id);
    if (link?.status !== (input.reason === 'archive-ready' ? 'merged' : 'open')) return;
    if (link.provider !== 'codex') {
      await reviews.agents.notify(link, notifications[input.reason]);
      return;
    }
    const opened = await reviews.agents.openCodex(link).then(
      () => true,
      (error) => {
        logger.warn('codex.open.failed', { number: link.number, code: error.code ?? error.name });
        return false;
      },
    );
    await reviews.agents.notify(link, codexNotice(input.reason, opened));
  },
});

export const checkCodexStart = defineJob({
  name: 'reviews.checkCodexStart',
  input: z.strictObject({
    id: z.string().regex(uuid),
    submissionId: z.string().regex(uuid),
    check: z
      .number()
      .int()
      .min(0)
      .max(codexWakeDelays.length - 1),
  }),
  queue,
  state: state.derived({ from: ['links'] }),
  async run({ services: { reviews }, input, logger, jobs }) {
    const link = await reviews.watchForNotice(input.id);
    if (link?.status !== 'open' || link.provider !== 'codex') return;

    let pending;
    try {
      pending = await reviews.agents.codexSubmissionPending(link, input.submissionId);
    } catch (error) {
      logger.warn('codex.queue.check_failed', {
        number: link.number,
        code: error.code ?? error.name,
      });
    }
    if (pending === false || (await reviews.watchForNotice(input.id))?.status !== 'open') return;

    const nextCheck = input.check + 1;
    if (nextCheck === codexWakeDelays.length) {
      logger.warn('codex.review.start_unconfirmed', { number: link.number });
      await reviews.agents.notify(
        link,
        'Review start is unconfirmed. Open the linked chat to check.',
      );
      return;
    }

    if (pending) {
      try {
        await reviews.agents.openCodex(link);
      } catch (error) {
        logger.warn('codex.open.failed', { number: link.number, code: error.code ?? error.name });
      }
    }
    await jobs.enqueue(
      checkCodexStart,
      { ...input, check: nextCheck },
      {
        runAt: new Date(Date.now() + codexWakeDelays[nextCheck]),
      },
    );
  },
});
