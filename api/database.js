import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayEnv } from '../env.js';

export function stateDirectory(env = process.env) {
  const directory = join(homedir(), '.local/state/review-relay');
  const legacy = join(homedir(), '.local/state/pr-chat');
  return (
    relayEnv(env, 'STATE_DIR') ||
    (!existsSync(directory) && existsSync(legacy) ? legacy : directory)
  );
}

export function reviewDatabase(directory) {
  return {
    client: 'better-sqlite3',
    connection: { filename: join(directory, 'inbox.sqlite') },
    useNullAsDefault: true,
    pool: {
      min: 1,
      max: 1,
      afterCreate(connection, done) {
        try {
          connection.pragma('journal_mode = WAL');
          connection.pragma('synchronous = FULL');
          connection.pragma('foreign_keys = ON');
        } catch (error) {
          return done(error, connection);
        }
        done(null, connection);
      },
    },
    migrations: { directory: fileURLToPath(new URL('./migrations/', import.meta.url)) },
  };
}

import { existsSync } from 'node:fs';
