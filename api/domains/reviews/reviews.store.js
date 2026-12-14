import { randomUUID } from 'node:crypto';
import { defaultReviewSkill, normalizeLink, uuid } from '../../../protocol.js';

const approvalKey = 'approve-clean-reviews';
const changesRequestedKey = 'post-changes-requested';
const reviewSkillKey = 'review-skill';
const deliveryModeKey = 'delivery-mode';
export const maxActiveWatches = 100;

function queries(db) {
  const settings = () => db('settings');
  const watches = () => db('links');
  const reviewStarts = () => db('review_starts');
  const deliveries = () => db('events');
  const activeWatches = () => watches().where({ status: 'open' });
  const pendingDeliveries = () => deliveries().where({ 'events.status': 'pending' });
  // Claude chats pick up feedback themselves, before or after Relay hands it over.
  const claudeFeedback = (thread) =>
    deliveries()
      .join('links', 'links.id', 'events.link')
      .where({ 'links.provider': 'claude', 'links.thread': thread })
      .whereIn('events.status', ['pending', 'queued'])
      .where((query) => {
        query.where('links.status', 'open').orWhere({
          'links.status': 'merged',
          'events.kind': 'archive-ready',
        });
      });

  const setting = async (key) => (await settings().where({ key }).first('value'))?.value;

  const set = (key, value) => settings().insert({ key, value }).onConflict('key').merge();

  const approveCleanReviews = async () => (await setting(approvalKey)) === '1';
  const postChangesRequested = async () => (await setting(changesRequestedKey)) === '1';
  const reviewPosting = async () => ({
    approveCleanReviews: await approveCleanReviews(),
    postChangesRequested: await postChangesRequested(),
  });

  return {
    setting,
    set,
    deliveryMode: async () => (await setting(deliveryModeKey)) ?? 'polling',
    setDeliveryMode: (mode) => set(deliveryModeKey, mode),
    reviewPosting,
    approveCleanReviews,
    setApproveCleanReviews: (enabled) => set(approvalKey, enabled ? '1' : '0'),
    postChangesRequested,
    setPostChangesRequested: (enabled) => set(changesRequestedKey, enabled ? '1' : '0'),
    reviewSkill: async () => (await setting(reviewSkillKey)) ?? defaultReviewSkill,
    setReviewSkill: (name) => set(reviewSkillKey, name),
    async trackedReview(fields) {
      return Boolean(
        (await watches().where(fields).first('id')) ||
          (await reviewStarts().where(fields).first('number')),
      );
    },
    addReviewStart: (start) => reviewStarts().insert(start),
    setReviewStart: (fields, status) => reviewStarts().where(fields).update({ status }),
    unresolvedReviewStart: async (repo) =>
      (await reviewStarts()
        .where({ repo })
        .whereIn('status', ['failed', 'starting'])
        .whereNotExists(
          watches()
            .whereColumn('links.repo', 'review_starts.repo')
            .whereColumn('links.number', 'review_starts.number'),
        )
        .orderBy('created', 'desc')
        .first('number', 'status')) ?? null,
    setAttachId: (id, attach_id) => watches().where({ id }).update({ attach_id }),
    addWatch: (watch) => watches().insert(watch).onConflict().ignore(),
    watch: (id) => watches().where({ id }).first(),
    async singlePRChat({ provider, thread, repo, number }) {
      const other = await watches()
        .where({ provider, thread })
        .whereNot((query) => query.where({ repo, number }))
        .first('id');
      return !other;
    },
    openWatch: (repo, number) => activeWatches().where({ repo, number }).first(),
    openWatches: () => activeWatches().orderBy('created', 'desc'),
    hasOpenWatches: async () => Boolean(await activeWatches().first('id')),
    async hasWatchCapacity() {
      const { count } = await activeWatches().count({ count: 'id' }).first();
      return count < maxActiveWatches;
    },
    matchingWatch: (repo, number, thread, provider, status) =>
      watches().where({ repo, number, thread, provider, status }).first(),
    updateWatch: (title, worktree, id) => watches().where({ id }).update({ title, worktree }),
    endWatch: (status, ended, id) => watches().where({ id }).update({ status, ended }),
    dashboardWatches: () => watches().orderByRaw("(status = 'open') DESC, created DESC").limit(100),
    dashboardDeliveries: () =>
      deliveries()
        .join('links', 'links.id', 'events.link')
        .select(
          'events.id',
          'events.kind',
          'events.status',
          'events.received',
          'events.sent_at as sentAt',
          'links.repo',
          'links.number',
          'links.thread',
          'links.attach_id',
          'links.role',
          'links.provider',
          'links.status as watchStatus',
        )
        .orderBy('events.received', 'desc')
        .limit(35),
    async addDelivery(event) {
      const inserted = await deliveries().insert(event).onConflict('id').ignore().returning('id');
      return inserted.length > 0;
    },
    postponeNewDeliveries: (ready, link) =>
      deliveries().where({ link, status: 'pending', attempts: 0 }).update({ ready }),
    delivery: (id) => deliveries().where({ id }).first(),
    setDelivery: (id, { status, attempts, ready, sentAt }) =>
      deliveries().where({ id }).update({ status, attempts, ready, sent_at: sentAt }),
    cancelableDeliveries: (link) =>
      deliveries().where({ link }).whereIn('status', ['pending', 'failed']),
    claudeDeliveries: (thread) =>
      claudeFeedback(thread).select('events.*').orderBy('events.received').limit(25),
    hasClaudeDelivery: async (thread) => Boolean(await claudeFeedback(thread).first('events.id')),
    async nextDeliveryDeadline() {
      const { ready } = await pendingDeliveries().min('events.ready as ready').first();
      return ready;
    },
    async nextDeliveryLink(now) {
      const event = await pendingDeliveries()
        .where('events.ready', '<=', now)
        .orderBy('events.ready')
        .first('events.link');
      return event?.link;
    },
    readyDeliveries: (link, now) =>
      deliveries()
        .where({ link, status: 'pending' })
        .where('ready', '<=', now)
        .orderBy('received')
        .limit(25),
  };
}

export function createReviewStore(db) {
  return {
    transaction: (action) => db.transaction((trx) => action(queries(trx))),
  };
}

export function importLegacyWatches(store, legacy) {
  return store.transaction(async (rows) => {
    if (await rows.setting('imported')) return;
    for (const entry of Object.values(legacy)) {
      const watch = normalizeLink({ ...entry, id: randomUUID() });
      if (!watch || !uuid.test(entry.thread)) continue;
      await rows.addWatch({
        ...watch,
        thread: entry.thread,
        title: null,
        worktree: entry.worktree ?? null,
        status: entry.status === 'open' ? 'open' : 'closed',
        created: Date.now(),
        ended: null,
        provider: 'codex',
      });
    }
    await rows.set('imported', '1');
  });
}
