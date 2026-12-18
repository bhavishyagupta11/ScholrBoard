import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
	plugins: [react()],
	build: {
		rollupOptions: {
			output: {
				manualChunks(id) {
					const normalizedId = id.replace(/\\/g, '/');
					if (
						normalizedId.includes('/node_modules/react/') ||
						normalizedId.includes('/node_modules/react-dom/') ||
						normalizedId.includes('/node_modules/react-router/') ||
						normalizedId.includes('/node_modules/react-router-dom/') ||
						normalizedId.includes('/node_modules/scheduler/')
					) {
						return 'react';
					}
					if (normalizedId.includes('/node_modules/recharts/')) {
						return 'charts';
					}
					if (normalizedId.includes('/node_modules/lucide-react/')) {
						return 'icons';
					}
				},
			},
		},
	},
	optimizeDeps: {
		exclude: ['lucide-react'],
	},
})
