/**
 * Probe the active block-request path without depending on gossip: connect,
 * wait for peers, then send PoW'd BlockByHeight requests for fixed heights that
 * are safely below the tip, and inspect the Result.
 *
 *   node scripts/probe-request.mjs [height]
 */
import {
  blockByHeightMessage,
  blockWithTxsByHeightMessage,
  createSwarm,
  dialAddrs,
  REALNET_BACKBONE_NODES,
  registerReqRes,
  resolveBootstrap,
  sendBlockRequest,
} from '../dist/network/index.js';
import {gossipKind, parseHeardBlock} from '../dist/primitives/index.js';

const HEIGHT = BigInt(process.argv[2] ?? '86000');

const node = await createSwarm({});
console.log('peer id', node.peerId.toString());
await registerReqRes(node, {});
await dialAddrs(node, await resolveBootstrap(REALNET_BACKBONE_NODES));

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Wait up to ~20s for a handful of peers.
for (let i = 0; i < 20 && new Set(node.getConnections().map(c => c.remotePeer.toString())).size < 3; i++) {
  await sleep(1000);
}
const peers = [...new Map(node.getConnections().map(c => [c.remotePeer.toString(), c.remotePeer])).values()];
console.log(`connected peers: ${peers.length}`);

const inspect = (label, result) => {
  console.log(`\n${label}: ${result.length} bytes`);
  console.log('  hex head:', Buffer.from(result.slice(0, 32)).toString('hex'));
  console.log('  gossipKind:', gossipKind(result));
  try {
    const p = parseHeardBlock(result);
    console.log(`  parsed heard-block: #${p.height} ${p.blockId.slice(-12)} txs=${p.txIds.length} pow=${p.hasPow}`);
  } catch (e) {
    console.log('  not a [%heard-block page]:', e.message);
  }
};

let done = false;
for (const peerId of peers.slice(0, 5)) {
  if (done) break;
  for (const [label, msg] of [
    ['BlockByHeight', blockByHeightMessage(HEIGHT)],
    ['BlockWithTxsByHeight', blockWithTxsByHeightMessage(HEIGHT)],
  ]) {
    try {
      console.log(`\n--- ${label} #${HEIGHT} → …${peerId.toString().slice(-8)} (solving PoW…) ---`);
      const t0 = Date.now();
      const result = await sendBlockRequest(node, peerId, msg);
      console.log(`got Result in ${Date.now() - t0}ms`);
      inspect(`${label} #${HEIGHT}`, result);
      done = true;
    } catch (e) {
      console.log(`  ${label} failed: ${e.message}`);
    }
  }
}

await node.stop();
process.exit(0);
