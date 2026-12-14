const ready = new TextEncoder().encode('data: ready\n\n');

// Each open Claude Code session keeps one listener hook connected. A newer listener for the
// same session replaces the older one, so a session never has more than one waiting.
export function createClaudeListeners() {
  const sessions = new Map();
  const watchers = new Set();
  const changed = () => {
    for (const watcher of watchers) watcher();
  };

  function drop(session, controller) {
    if (sessions.get(session) !== controller) return;
    sessions.delete(session);
    changed();
  }

  function close(controller) {
    try {
      controller.close();
    } catch {
      // The listener already disconnected.
    }
  }

  return Object.freeze({
    listen(session, signal) {
      const controllers = {};
      const stream = new ReadableStream({
        start(controller) {
          controllers.current = controller;
          const previous = sessions.get(session);
          sessions.set(session, controller);
          if (previous) close(previous);
          else changed();
        },
        cancel: () => drop(session, controllers.current),
      });
      signal?.addEventListener('abort', () => drop(session, controllers.current), { once: true });
      return stream;
    },
    listening: (session) => sessions.has(session),
    onChange: (watcher) => void watchers.add(watcher),
    signal(session) {
      const controller = sessions.get(session);
      if (!controller) return false;
      try {
        controller.enqueue(ready);
        return true;
      } catch {
        drop(session, controller);
        return false;
      }
    },
    close() {
      for (const controller of sessions.values()) close(controller);
      sessions.clear();
    },
  });
}
