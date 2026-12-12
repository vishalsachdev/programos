// Run separately from the agent host. Initialization is local only.
import { graphBearerToken } from '../../src/foundry-auth.js';
import { graphSettings, GraphReader, notificationServer } from './reader.js';

process.umask(0o077);
const config = graphSettings(process.env);
const initialize = process.argv[2] === '--initialize';
if (process.argv.length !== (initialize ? 3 : 2))
  throw new Error('Expected --initialize or no arguments');
const reader = new GraphReader(config, {
  initialize,
  fetch,
  now: Date.now,
  token: () => graphBearerToken(config.auth),
});
if (initialize) {
  reader.close();
  console.log('Initialized private Graph reader state. No requests made.');
} else {
  // Serialize subscription updates, synchronization and delivery. Coalesce
  // concurrent notices, including a wakeup received while a page is in flight.
  let running = false,
    requested = false;
  async function wake() {
    requested = true;
    if (running) return;
    running = true;
    try {
      while (requested) {
        requested = false;
        await reader.tick();
      }
    } finally {
      running = false;
    }
  }
  // Graph validates the URL during subscription creation.
  notificationServer(reader, wake).listen(8788, '127.0.0.1', () => {
    setInterval(wake, 60000);
    void wake();
  });
}
