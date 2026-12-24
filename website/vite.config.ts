import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

const rpcProxy = {
  '/nockchain.public.v2': {
    target: 'https://rpc.nockchain.net',
    changeOrigin: true,
    secure: true,
  },
};

const protobufCjs = {
  name: 'protobuf-cjs',
  apply: 'serve' as const,
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    if (!id.includes('/src/proto/') || !id.endsWith('_pb.js')) return;
    const imports: string[] = [];
    const rewritten = code.replace(
      /(?:var|const|let)\s+(\w+)\s*=\s*require\((['"])(.*?)\2\);?/g,
      (_match, name: string, _quote: string, spec: string) => {
        imports.push(`import ${name} from ${JSON.stringify(spec)};`);
        return '';
      },
    );
    return {
      code:
        `${imports.join('\n')}\n` +
        'const module = {exports: {}};\n' +
        'const exports = module.exports;\n' +
        `${rewritten}\n` +
        'export default module.exports;\n',
      map: null,
    };
  },
};

export default defineConfig({
  plugins: [protobufCjs, react()],
  server: {
    port: 5173,
    proxy: rpcProxy,
  },
  preview: {
    port: 4173,
    proxy: rpcProxy,
  },
});
