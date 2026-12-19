import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development, /api goes to the web server (npm run dev in web/ after the stack is up).
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  server: { proxy: { '/api': 'http://localhost:8080' } },
  build: { outDir: 'dist', emptyOutDir: true },
});
