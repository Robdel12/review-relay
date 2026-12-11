const $ = (id) => document.getElementById(id);
const activity = {
  comment: 'Inline feedback',
  review: 'New review',
  changes: 'Changes requested',
  requested: 'Review requested',
  'review-updated': 'New commits to re-review',
  'conversation-review': 'Revisions requested in a comment',
  'review-started': 'Open new review chat',
  'review-queued': 'Open new review chat',
  merged: 'Pull request merged',
  'archive-ready': 'Review chat ready to archive',
  closed: 'Pull request closed',
};
const dates = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const linkRole = { author: 'Yours', reviewer: 'Reviewed' };
const relayLabels = {
  unpaired: 'Relay not paired',
  connecting: 'Connecting',
  offline: 'Relay offline',
  connected: 'Relay connected',
};
const statusLabels = {
  pending: 'Waiting',
  queued: 'Queued in Codex',
  linked: 'Linked',
  delivered: 'Handed to Claude Code',
  failed: 'Failed',
  skipped: 'Skipped',
  archived: 'Archived',
  stopped: 'Unplugged',
  merged: 'Merged',
  closed: 'Closed',
};

function node(tag, name, content) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  if (content) element.textContent = content;
  return element;
}

function anchor(url, content, name) {
  const element = node('a', name, content);
  element.href = url;
  return element;
}

function claudeCommandButton(link, label, style) {
  const button = node('button', style, label);
  button.type = 'button';
  const verb = link.attach_id ? 'attach' : 'resume';
  button.setAttribute('aria-label', `Copy Claude Code ${verb} command for PR #${link.number}`);
  button.addEventListener('click', async () => {
    const command = link.attach_id
      ? `claude attach ${link.attach_id}`
      : `claude --resume ${link.thread}`;
    try {
      await navigator.clipboard.writeText(command);
      toast('Claude Code command copied.');
    } catch {
      toast(command);
    }
  });
  return button;
}

async function save(path, data) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? result.error);
  return result;
}

let toastTimer;
function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.hidden = true;
  }, 4500);
}

function chatAction(item, label, className) {
  if (item.provider === 'claude') return claudeCommandButton(item, label, className);
  return anchor(`codex://threads/${item.thread}`, label, className);
}

function cord(plugged) {
  const [d, cy] = plugged
    ? ['M3 14 C 22 0, 40 28, 62 14', '14']
    : ['M3 8 C 16 32, 42 32, 54 22', '8'];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'cord');
  svg.setAttribute('viewBox', '0 0 64 28');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', d);
  const end = document.createElementNS(svg.namespaceURI, 'circle');
  end.setAttribute('cx', '3');
  end.setAttribute('cy', cy);
  end.setAttribute('r', '3.5');
  svg.append(end, path);
  return svg;
}

function row(link, mode, entering) {
  const open = link.status === 'open';
  const line = node('article', 'pr-row');
  line.dataset.provider = link.provider;
  if (entering !== undefined) {
    line.classList.add('entering');
    line.style.setProperty('--i', entering);
  }
  const title = node('div');
  title.append(
    anchor(
      `https://github.com/${link.repo}/pull/${link.number}`,
      link.title || `Pull request #${link.number}`,
      'pr-title',
    ),
  );
  const metadata = node('div', 'meta');
  metadata.append(node('span', 'pr-number', `#${link.number}`), node('span', null, link.repo));
  const waiting = open && mode === 'push' && !link.subscribed;
  if (!open || waiting) {
    const state = node('span', 'state', waiting ? 'Waiting for relay' : statusLabels[link.status]);
    state.dataset.status = waiting ? 'waiting' : link.status;
    metadata.append(state);
  }
  if (!open && link.role) metadata.append(node('span', null, linkRole[link.role]));
  title.append(metadata);
  const actions = node('div', 'pr-options');
  actions.append(cord(open));
  const claude = link.provider === 'claude';
  const label = claude ? `Copy ${link.attach_id ? 'attach' : 'resume'} command` : 'Open in Codex';
  const chat = chatAction(link, label, 'jack');
  if (!claude) chat.setAttribute('aria-label', `Open Codex chat for PR #${link.number}`);
  actions.append(chat);
  if (open) {
    const stop = node('button', 'unplug', 'Unplug');
    stop.type = 'button';
    stop.title = 'Stop watching this PR';
    stop.setAttribute('aria-label', `Stop watching PR #${link.number}`);
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      try {
        await save(`/api/links/${link.id}`, {});
        toast(`Unplugged #${link.number}. It won’t send updates anymore.`);
      } catch (error) {
        stop.disabled = false;
        toast(error.message);
      }
    });
    metadata.append(stop);
  }
  line.append(title, actions);
  return line;
}

const days = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  month: 'short',
  day: 'numeric',
});
const times = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function dayLabeler() {
  const date = new Date();
  const today = date.toDateString();
  date.setDate(date.getDate() - 1);
  const yesterday = date.toDateString();
  return (timestamp) => {
    const day = new Date(timestamp).toDateString();
    if (day === today) return 'Today';
    if (day === yesterday) return 'Yesterday';
    return days.format(timestamp);
  };
}

function eventRow(event) {
  const line = node('article', 'activity-line');
  line.dataset.status = event.status;
  const claude = event.provider === 'claude';
  line.append(chatAction(event, activity[event.kind], 'event-label'));
  const title = titles.get(`${event.repo}#${event.number}`);
  const pr = node('div', 'event-pr', title ? `#${event.number} ${title}` : `#${event.number}`);
  if (title) pr.title = title;
  line.append(pr);
  const status =
    event.status === 'pending'
      ? claude
        ? 'Waiting for Claude Code'
        : event.sentAt
          ? 'Requeueing'
          : 'Waiting'
      : event.kind === 'review-queued'
        ? 'Queued in Codex'
        : (statusLabels[event.status] ?? event.status);
  const metadata = node('div', 'meta');
  const statusText = node('span', 'event-status', status);
  if (event.sentAt) statusText.title = `Last sent ${dates.format(event.sentAt)}`;
  const time = node('time', null, times.format(event.received));
  time.dateTime = new Date(event.received).toISOString();
  time.title = dates.format(event.received);
  metadata.append(time, statusText);
  if (event.canRetry) {
    const label = event.status === 'failed' ? 'Retry' : 'Requeue';
    const retry = node('button', 'text-button', label);
    retry.type = 'button';
    retry.setAttribute(
      'aria-label',
      `${label} ${activity[event.kind].toLowerCase()} for PR #${event.number}`,
    );
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      try {
        await save(`/api/retry/${event.id}`, { status: event.status, sentAt: event.sentAt });
        toast(`Delivery requested for #${event.number}.`);
      } catch (error) {
        retry.disabled = false;
        toast(error.message);
      }
    });
    metadata.append(retry);
  }
  line.append(metadata);
  return line;
}

let titles = new Map();
let titlesKey;

function renderEvents(events) {
  if (!events.length) {
    $('events').replaceChildren(
      node('p', 'empty', 'Nothing sent yet. New reviews and feedback will show up here.'),
    );
    return;
  }
  const dayLabel = dayLabeler();
  let previous;
  const lines = events.flatMap((event) => {
    const label = dayLabel(event.received);
    const line = eventRow(event);
    if (label === previous) return [line];
    previous = label;
    return [node('h3', 'day', label), line];
  });
  $('events').replaceChildren(...lines);
}

let state;
const shown = new Set();
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function summary(reviewing, authored) {
  if (!reviewing && !authored) return 'All quiet. Nothing is plugged in right now.';
  if (!authored) return `You’re reviewing ${plural(reviewing, 'pull request', 'pull requests')}.`;
  if (!reviewing) return `You have ${plural(authored, 'pull request', 'pull requests')} open.`;
  return `You’re reviewing ${plural(reviewing, 'PR', 'PRs')} and have ${authored} of your own open.`;
}

function fillLane(id, links, mode, entering, empty) {
  $(id).replaceChildren(
    ...(links.length
      ? links.map((link) => row(link, mode, shown.has(link.id) ? undefined : entering.next++))
      : [node('p', 'empty', empty)]),
  );
}

function renderLinks(links, mode) {
  const live = links.filter((link) => link.status === 'open');
  const archived = links.filter((link) => link.status !== 'open');
  const reviewing = live.filter((link) => link.role === 'reviewer');
  const authored = live.filter((link) => link.role === 'author');
  const entering = { next: 0 };
  $('summary').textContent = summary(reviewing.length, authored.length);
  $('review-count').textContent = reviewing.length;
  $('author-count').textContent = authored.length;
  $('archive-count').textContent = archived.length;
  $('archive').hidden = !archived.length;
  fillLane(
    'review-links',
    reviewing,
    mode,
    entering,
    'Nothing to review. New review requests land here.',
  );
  fillLane(
    'author-links',
    authored,
    mode,
    entering,
    'None of your PRs are linked. Use Link a PR, or run /review-relay in a chat.',
  );
  $('archived-links').replaceChildren(...archived.map((link) => row(link, mode)));
  for (const link of live) shown.add(link.id);
}

function discoveryMessage(review) {
  if (!review) return '';
  if (review.unresolved) {
    return `Check PR #${review.unresolved.number} in your agent. Review Relay couldn't confirm its chat started.`;
  }
  if (review.error) {
    return 'Check your GitHub login and repository checkout. Review Relay will retry.';
  }
  return `Watching ${review.repo} for requests to @${review.login}.`;
}

function deliveryMessage({ delivery, relay, links }) {
  if (delivery.mode === 'polling') {
    return delivery.error ? 'Check your gh login. Review Relay will retry.' : '';
  }
  if (relay.status === 'unpaired') return 'Pair a Cloudflare relay to receive GitHub events.';
  if (relay.status === 'offline') return 'The relay will reconnect automatically.';
  if (relay.status !== 'connected') return '';
  if (!relay.lastWebhook) return 'Waiting for the first signed GitHub delivery.';
  if (links.some((link) => link.status === 'open' && link.repo !== relay.repo)) {
    return 'Some PRs belong to a repository outside this relay.';
  }
  return '';
}

function renderDelivery(data) {
  const { delivery, relay } = data;
  const polling = delivery.mode === 'polling';
  const status = polling ? pollingLabel(delivery) : relayLabels[relay.status] || 'Checking relay';
  const control = $('settings-control');
  control.dataset.live = polling ? !delivery.error : relay.status === 'connected';
  control.setAttribute('aria-label', `Settings. ${status}`);
  control.title =
    polling && delivery.lastPoll ? `Last check ${dates.format(delivery.lastPoll)}` : 'Settings';
  $('relay-label').textContent = status;

  const message = deliveryMessage(data);
  const copy = $('setup-copy');
  $('setup').hidden = !message;
  $('setup-action').hidden = polling;
  if (copy.textContent !== message) copy.textContent = message;
}

function pollingLabel(delivery) {
  return delivery.error
    ? 'GitHub check failed'
    : `Checking every ${plural(Math.round(delivery.interval / 60000), 'minute', 'minutes')}`;
}

function render(data) {
  const { links, events, delivery, reviewDiscovery } = data;
  const linksChanged =
    state?.delivery.mode !== delivery.mode ||
    JSON.stringify(state?.links) !== JSON.stringify(links);
  const eventsChanged = JSON.stringify(state?.events) !== JSON.stringify(events);
  state = data;
  const discoveryStatus = $('discovery-status');
  const notice = discoveryMessage(reviewDiscovery);
  if (discoveryStatus.textContent !== notice) discoveryStatus.textContent = notice;
  const lastCheck = $('discovery-last-check');
  lastCheck.hidden = !reviewDiscovery?.lastCheck;
  lastCheck.textContent = lastCheck.hidden
    ? ''
    : `Last checked ${dates.format(reviewDiscovery.lastCheck)}.`;
  if (linksChanged) renderLinks(links, delivery.mode);
  const nextTitlesKey = JSON.stringify(links.map((link) => [link.repo, link.number, link.title]));
  const titlesChanged = nextTitlesKey !== titlesKey;
  if (titlesChanged) {
    titlesKey = nextTitlesKey;
    titles = new Map(links.map((link) => [`${link.repo}#${link.number}`, link.title]));
  }
  if (eventsChanged || titlesChanged) renderEvents(events);
  renderDelivery(data);
}

$('new-link').addEventListener('click', () => $('link-dialog').showModal());

function syncDiscoveryFields() {
  const enabled = $('review-provider').value !== 'off';
  $('review-checkout').hidden = !enabled;
  $('review-cwd').required = enabled;
  $('review-cwd').disabled = !enabled;
  $('review-repo').disabled = !enabled;
}
$('review-provider').addEventListener('change', syncDiscoveryFields);

function openSettings(showRelay = false) {
  $('poll-minutes').value = state ? Math.round(state.delivery.interval / 60000) : '';
  $('relay-form').elements.url.value = state?.relay.url ?? '';
  $('relay-options').open = showRelay;
  $('review-provider').value = state?.reviewDiscovery?.provider ?? 'off';
  $('review-cwd').value = state?.reviewDiscovery?.cwd ?? '';
  $('review-repo').value = state?.reviewDiscovery?.repo ?? '';
  $('review-skill').value = state?.reviewSkill ?? '';
  $('approve-clean-reviews').checked = state?.approveCleanReviews ?? false;
  $('post-changes-requested').checked = state?.postChangesRequested ?? false;
  $('discovery-options').open = !showRelay && Boolean(state?.reviewDiscovery);
  syncDiscoveryFields();
  $('settings-dialog').showModal();
}
$('settings-control').addEventListener('click', () => openSettings());
$('setup-action').addEventListener('click', () => {
  openSettings(true);
  $('relay-form').elements.url.focus();
});
for (const button of document.querySelectorAll('[data-close]'))
  button.addEventListener('click', () => button.closest('dialog').close());

function form(id, target, message, values = (form) => Object.fromEntries(new FormData(form))) {
  const form = $(id);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    const feedback = form.querySelector('.error');
    feedback.textContent = '';
    button.disabled = true;
    try {
      await save(target, values(form));
      form.reset();
      if (id === 'link-form') $('link-options').open = false;
      form.closest('dialog').close();
      toast(message);
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
form('link-form', '/api/links', 'Pull request linked.');
form('poll-form', '/api/polling', 'Polling interval saved.', (form) => ({
  minutes: form.elements.minutes.valueAsNumber,
}));
form('discovery-form', '/api/review-discovery', 'Review chat settings saved.', (form) => ({
  ...Object.fromEntries(new FormData(form)),
  approveCleanReviews: form.elements.approveCleanReviews.checked,
  postChangesRequested: form.elements.postChangesRequested.checked,
}));
form('relay-form', '/api/pair', 'Connecting to the relay.');
const stream = new EventSource('/stream');
stream.onmessage = (event) => render(JSON.parse(event.data));
stream.onerror = () => {
  $('settings-control').dataset.live = false;
  $('settings-control').setAttribute('aria-label', 'Settings. Local app disconnected');
  $('relay-label').textContent = 'Local app disconnected';
};
