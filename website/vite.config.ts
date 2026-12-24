import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

const rpcProxy = {
  '/nockchain.public.v2': {
    target: 'https://rpc.nockchain.net',
    changeOrigin: true,
    secure: true,
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: rpcProxy,
  },
  preview: {
    port: 4173,
    proxy: rpcProxy,
  },
});
