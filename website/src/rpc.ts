export const RPC_URL = 'https://rpc.nockchain.net';
export const RPC_HOST = 'rpc.nockchain.net:443';

const localHost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1');

/** Local Vite servers proxy grpc-web so the browser is not blocked by CORS. */
export const RPC_BASE = localHost ? '' : RPC_URL;
