import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      // Optional switch for remote editing sessions where live reload causes flicker.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: {
        ignored: ['**/projects/**', '**/uploads/**', '**/libraries/**', '**/public/**'],
      },
    },
  };
});
