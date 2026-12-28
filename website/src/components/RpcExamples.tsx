import React from 'react';
import CopyBlock from './CopyBlock';
import {RPC_HOST, RPC_URL, ROSE_NODE_IMAGE} from '../rpc';

const SAMPLE_PUBKEY =
  '8TznE6kxtCYhEC12vQVCygoA9aaDxU2mY9TkGhWQf4HgP46pbQUyTBL';

const examples = [
  {
    title: 'List services',
    body: 'Discover the public services with server reflection.',
    code: `grpcurl ${RPC_HOST} list`,
  },
  {
    title: 'WalletGetBalance',
    body: 'Look up notes for a base58 schnorr pubkey. The page field is required. A pubkey hash or tx id returns “Address is improperly formatted”.',
    code: `grpcurl -d '{"address":{"key":"${SAMPLE_PUBKEY}"},"page":{"client_page_items_limit":50}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainService/WalletGetBalance`,
  },
  {
    title: 'WalletGetBalance by first-name',
    body: 'The same RPC can select notes by lock first-name.',
    code: `grpcurl -d '{"first_name":{"hash":"<base58 first-name>"},"page":{"client_page_items_limit":50}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainService/WalletGetBalance`,
  },
  {
    title: 'TransactionAccepted',
    body: 'True when the node has accepted the transaction into its mempool or a stored block.',
    code: `grpcurl -d '{"tx_id":{"hash":"<base58 tx id>"}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainService/TransactionAccepted`,
  },
  {
    title: 'GetBlocks',
    body: 'Paginated recent blocks. Treat page_token as an opaque cursor.',
    code: `grpcurl -d '{"page":{"client_page_items_limit":10}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetBlocks`,
  },
  {
    title: 'GetBlockDetails',
    body: 'Fetch one block by height, or by block id.',
    code: `grpcurl -d '{"height":0}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetBlockDetails

grpcurl -d '{"block_id":{"hash":"<base58 block id>"}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetBlockDetails`,
  },
  {
    title: 'GetBlockProof',
    body: 'Return the stored block jam and proof jam for one block, by height or by block id. A client can cue the jam, recompute the block id, and verify the STARK or AI certificate itself. puzzle is zk or ai. The response includes large binary jams.',
    code: `grpcurl -d '{"height":0}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetBlockProof

grpcurl -d '{"block_id":{"hash":"<base58 block id>"}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetBlockProof`,
  },
  {
    title: 'GetTransactionDetails',
    body: 'Full transaction detail by tx id.',
    code: `grpcurl -d '{"tx_id":{"hash":"<base58 tx id>"}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetTransactionDetails`,
  },
  {
    title: 'GetTransactionBlock',
    body: 'The block that contains a given transaction.',
    code: `grpcurl -d '{"tx_id":{"hash":"<base58 tx id>"}}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainBlockService/GetTransactionBlock`,
  },
  {
    title: 'GetExplorerMetrics',
    body: 'Chain tip, cache coverage, and explorer freshness.',
    code: `grpcurl -d '{}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainMetricsService/GetExplorerMetrics`,
  },
  {
    title: 'GetPeerStats',
    body: 'Connected peers with request and failure counts.',
    code: `grpcurl -d '{}' \\
  ${RPC_HOST} nockchain.public.v2.NockchainMetricsService/GetPeerStats`,
  },
];

const RpcExamples: React.FC = () => {
  return (
    <div>
      <div className="service-section">
        <h2>Public RPC</h2>
        <p>
          The public Nockchain RPC server is available at{' '}
          <a href={RPC_URL}>
            <code>{RPC_URL}</code>
          </a>
          . It speaks standard gRPC over TLS on port 443, with server
          reflection, and grpc-web for browser clients.
        </p>
        <div className="rpc-endpoints">
          <div>
            <strong>gRPC</strong>
            <code>{RPC_HOST}</code>
          </div>
          <div>
            <strong>HTTPS / grpc-web</strong>
            <code>{RPC_URL}</code>
          </div>
        </div>
        <p className="rpc-note">
          Point <code>nockchain-wallet</code> at this server with{' '}
          <code>--public-grpc-server-addr {RPC_URL}</code>. Copy any example
          below and paste it into a terminal with{' '}
          <a href="https://github.com/fullstorydev/grpcurl">grpcurl</a>{' '}
          installed.
        </p>
        <p className="rpc-note">
          Run your own RPC with{' '}
          <a href={ROSE_NODE_IMAGE}>{ROSE_NODE_IMAGE}</a>.
        </p>
      </div>

      {examples.map(example => (
        <div className="service-section" key={example.title}>
          <h3>{example.title}</h3>
          <p>{example.body}</p>
          <CopyBlock label="grpcurl" code={example.code} />
        </div>
      ))}
    </div>
  );
};

export default RpcExamples;
