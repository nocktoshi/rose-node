/**
 * Connect to the mainnet backbone and capture one of each gossip kind
 * (%heard-block, %heard-tx) to test/fixtures/ as raw jam bytes, for use as
 * golden vectors in primitives tests. Run against the built dist:
 *
 *   node scripts/capture-gossip.mjs
 */
import {cue, untas} from '@nockchain/rose-ts';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  createSwarm,
  dialAddrs,
  REALNET_BACKBONE_NODES,
  registerReqRes,
  resolveBootstrap,
} from '../dist/network/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', 'test', 'fixtures');
mkdirSync(fixtures, {recursive: true});

const want = new Map([
  ['heard-block', 'heard-block.jam'],
  ['heard-tx', 'heard-tx.jam'],
]);
const captured = new Set();

const tagOf = message => {
  try {
    const noun = cue(message);
    return Array.isArray(noun) ? untas(noun[0]) : null;
  } catch {
    return null;
  }
};

const node = await createSwarm({identityPath: join(fixtures, '..', '..', 'data', 'identity.key')});
console.log('peer id', node.peerId.toString());

const done = new Promise(resolve => {
  registerReqRes(node, {
    onGossip: message => {
      const tag = tagOf(message);
      if (tag && want.has(tag) && !captured.has(tag)) {
        const file = join(fixtures, want.get(tag));
        writeFileSync(file, message);
        captured.add(tag);
        console.log(`captured %${tag} (${message.length}B) → ${file}`);
        // heard-block is the fixture we need; resolve as soon as we have it.
        if (captured.has('heard-block')) resolve();
      }
    },
  }).then(() => console.log('req-res handler registered'));
});

const bootstrap = await resolveBootstrap(REALNET_BACKBONE_NODES);
await dialAddrs(node, bootstrap);
console.log('dialed backbone, waiting for gossip…');

const status = setInterval(() => {
  const conns = node.getConnections();
  const peers = new Set(conns.map(c => c.remotePeer.toString()));
  console.log(`… ${peers.size} peer(s), ${conns.length} connection(s)`);
}, 15_000);
status.unref();

const timeout = new Promise((_, reject) =>
  setTimeout(() => reject(new Error('capture timed out')), 200_000),
);

try {
  await Promise.race([done, timeout]);
  console.log('capture complete:', [...captured].join(', '));
} catch (err) {
  console.error(err.message, '— captured:', [...captured].join(', ') || '(none)');
} finally {
  clearInterval(status);
  await node.stop();
  process.exit(captured.has('heard-block') ? 0 : 1);
}
