import { randomUUID } from 'node:crypto';
import { uuid } from '../../../protocol.js';
import { chatMessage } from './feedback.js';
import { InputError } from './input-error.js';
import { deliveryTransition } from './reviews.machine.js';
import { endWatch } from './watches.js';

const feedbackKinds = ['review', 'comment', 'changes', 'conversation-review'];
const kinds = new Set([...feedbackKinds, 'requested', 'review-updated', 'merged', 'closed']);

function incoming(event, ready) {
  if (
    !event ||
    !uuid.test(event.link) ||
    typeof event.id !== 'string' ||
    !event.id.startsWith(`${event.link}:`) ||
    !uuid.test(event.id.slice(37)) ||
    !kinds.has(event.kind) ||
    !Number.isSafeInteger(event.received)
  ) {
    return null;
  }
  return {
    id: event.id,
    link: event.link,
    kind: event.kind,
    ref: Number.isSafeInteger(event.ref) && event.ref > 0 ? event.ref : null,
    head: /^[a-f0-9]{40}$/i.test(event.head) ? event.head : null,
    received: event.received,
    ready,
    status: 'pending',
    attempts: 0,
    sent_at: null,
  };
}

async function canDeliver(rows, link, event) {
  if (event.kind !== 'archive-ready') return link.status === 'open';
  return link.status === 'merged' && link.role === 'reviewer' && (await rows.singlePRChat(link));
}

export function createInbox({ store, batchMs, changed, scheduleDelivery, notify, reviewSkill }) {
  async function formatMessage(rows, link, events) {
    const skill =
      link.role === 'reviewer' ? reviewSkill(link.provider, await rows.reviewSkill()) : null;
    return chatMessage(
      link,
      events,
      skill,
      link.role === 'reviewer' && (await rows.approveCleanReviews()),
    );
  }

  async function receive(batch, { fromRelay = false } = {}) {
    const { ids, alerts, archiveAlerts } = await store.transaction(async (rows) => {
      if (fromRelay && (await rows.deliveryMode()) !== 'push') {
        return {
          ids: batch.map((event) => event?.id).filter((id) => typeof id === 'string'),
          alerts: [],
          archiveAlerts: [],
        };
      }
      const ids = [];
      const unread = new Set();
      const archiveAlerts = [];
      for (const raw of batch) {
        const event = incoming(raw, Date.now() + batchMs);
        if (!event) continue;
        ids.push(event.id);
        const link = await rows.watch(event.link);
        if (link?.status !== 'open') continue;
        const terminal = event.kind === 'merged' || event.kind === 'closed';
        if (feedbackKinds.includes(event.kind) && !event.ref) continue;
        const status = terminal
          ? (await deliveryTransition(event, { type: 'archived' })).status
          : event.status;
        const firstUnread =
          !terminal && link.provider === 'claude' && !(await rows.pendingDelivery(link.id));
        if (!(await rows.addDelivery({ ...event, status }))) continue;
        if (firstUnread) unread.add(link.id);
        if (!terminal) {
          await rows.postponeNewDeliveries(event.ready, link.id);
          continue;
        }
        await endWatch(rows, link.id, event.kind, event.received);
        if (
          event.kind === 'merged' &&
          link.role === 'reviewer' &&
          (await rows.singlePRChat(link))
        ) {
          await rows.addDelivery({
            ...event,
            id: `${link.id}:${randomUUID()}`,
            kind: 'archive-ready',
            ready: Date.now(),
          });
          if (link.provider === 'claude') archiveAlerts.push(link.id);
        }
      }
      const alerts = [];
      for (const id of unread) {
        if ((await rows.watch(id)).status === 'open') alerts.push(id);
      }
      return { ids, alerts, archiveAlerts };
    });
    for (const id of alerts) notify(id, 'claude-feedback');
    for (const id of archiveAlerts) notify(id, 'archive-ready');
    return ids;
  }

  async function takeClaudeFeedback({ session }) {
    const messages = await store.transaction(async (rows) => {
      const entries = await rows.claudeDeliveries(session.toLowerCase());
      const messages = [];
      let length = 0;
      for (const [id, events] of Map.groupBy(entries, (entry) => entry.link)) {
        const link = await rows.watch(id);
        if (!(await canDeliver(rows, link, events[0]))) {
          for (const event of events) {
            await rows.setDelivery(
              event.id,
              await deliveryTransition(event, { type: 'cancelled' }),
            );
          }
          continue;
        }
        const message = await formatMessage(rows, link, events);
        length += message.length + 2;
        if (length > 8000) break;
        messages.push(message);
        const at = Date.now();
        for (const event of events) {
          await rows.setDelivery(
            event.id,
            await deliveryTransition(event, { type: 'delivered', at }),
          );
        }
      }
      return messages;
    });
    if (messages.length) changed();
    return { messages };
  }

  async function retryDelivery(id, input) {
    const target = await store.transaction(async (rows) => {
      const event = await rows.delivery(id);
      if (!event) throw new InputError('Delivery not found.', 404);
      const link = await rows.watch(event.link);
      if (!(await canDeliver(rows, link, event))) {
        throw new InputError('This delivery is no longer available for this chat.', 409);
      }
      if (
        input?.status !== undefined &&
        (input.status !== event.status || input.sentAt !== event.sent_at)
      ) {
        throw new InputError('This delivery changed. Check its latest status.', 409);
      }
      const next = await deliveryTransition(event, { type: 'retry', at: Date.now() });
      if (next.status === event.status) {
        throw new InputError('This delivery changed. Check its latest status.', 409);
      }
      await rows.setDelivery(id, next);
      return { link, archiveNote: event.kind === 'archive-ready' };
    });
    if (target.link.provider === 'claude') {
      notify(target.link.id, target.archiveNote ? 'archive-ready' : 'claude-requeued');
    }
    await scheduleDelivery();
    changed();
  }

  function nextBatch(at) {
    return store.transaction(async (rows) => {
      const id = await rows.nextCodexLink(at);
      if (!id) return null;
      const watch = await rows.watch(id);
      const events = await rows.readyDeliveries(id, at);
      const eligible = await canDeliver(rows, watch, events[0]);
      return {
        watch,
        events,
        eligible,
        message: eligible ? await formatMessage(rows, watch, events) : null,
      };
    });
  }

  function recordAttempt(id, batch, outcome) {
    return store.transaction(async (rows) => {
      const watch = await rows.watch(id);
      for (const { id } of batch) {
        const row = await rows.delivery(id);
        const event =
          outcome.type === 'rejected'
            ? { ...outcome, watchOpen: await canDeliver(rows, watch, row) }
            : outcome;
        await rows.setDelivery(id, await deliveryTransition(row, event));
      }
    });
  }

  return { receive, takeClaudeFeedback, retryDelivery, nextBatch, recordAttempt };
}
