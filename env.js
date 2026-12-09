export function relayEnv(env, name) {
  return env[`REVIEW_RELAY_${name}`] ?? env[`PR_CHAT_${name}`];
}
