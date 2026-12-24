import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import topLevelAwait from 'vite-plugin-top-level-await';

import WALC from '@lo-fi/webauthn-local-client/bundlers/vite';

import { viteCommonjs } from '@originjs/vite-plugin-commonjs'

import path from 'path';

import wasm from 'vite-plugin-wasm';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pqClientPackage = require('@buckitup/pq-client/package.json');
const appPackage = require('./package.json');
// The SDK's dependencies the app uses too resolve to one copy, so both share
// its module state (local-vault's cache, for one). One only the SDK uses keeps
// the version the SDK pinned: deduped, it would resolve to whatever another
// package hoisted (@scure/bip39 from viem, for one).
const sharedWithSdk = Object.keys(pqClientPackage.dependencies)
	.filter((name) => name in { ...appPackage.dependencies, ...appPackage.devDependencies });

const DOMAIN = process.env.DOMAIN
const isLocalhost = DOMAIN?.startsWith('localhost')
const isProduction = !isLocalhost
const apiBase = isLocalhost ? `http://${DOMAIN}` : `https://${DOMAIN || 'buckitup.xyz'}`

// https://vite.dev/config/
// The handshake's static dev relay (src/lib/data/turnCredentials.ts):
// HANDSHAKE_TURN_URL, _USER and _PASS from the environment or .env.local, on
// the dev server only. A build gets null: no VITE_ prefix, so Vite never
// inlines them, and a password set on a build host stays there.
const devRelay = (mode) => {
	const env = { ...loadEnv(mode, process.cwd(), 'HANDSHAKE_TURN_'), ...process.env };
	if (!env.HANDSHAKE_TURN_URL) return null;
	return { urls: env.HANDSHAKE_TURN_URL, username: env.HANDSHAKE_TURN_USER ?? '', credential: env.HANDSHAKE_TURN_PASS ?? '' };
};

// WALC injects its non-ESM bundle (the passkey code's libsodium) at the site
// root, whatever `base` is. Under /app/ that address is outside the
// precache: offline the script fails, `sodium` is undefined and the app
// never mounts. The bundle is in the build under `base` too — point at it.
const walcBundleUnderBase = () => {
	let base = '/';
	return {
		name: 'walc-bundle-under-base',
		configResolved: (config) => { base = config.base; },
		transformIndexHtml: {
			order: 'post',
			handler: (html) => {
				const out = html.replace('src="/walc-external-bundle.js"', `src="${base}walc-external-bundle.js"`);
				// A WALC release that writes the tag differently must fail the
				// build, not quietly bring the offline breakage back.
				if (!out.includes(`src="${base}walc-external-bundle.js"`)) {
					throw new Error('walc-bundle-under-base: the WALC script tag was not found in index.html');
				}
				return out;
			},
		},
	};
};

export default defineConfig(({ command, mode }) => {
	const isDev = command !== 'build'

	return {
		esbuild: {
			supported: {
				'top-level-await': true,
			},
		},
		worker: {
			format: 'es',
			plugins: () => [topLevelAwait(), wasm()],
		},
		plugins: [
			topLevelAwait(),
			wasm(),
			WALC(),
			walcBundleUnderBase(),
			nodePolyfills({
				// To add only specific polyfills, add them here. If no option is passed, adds all polyfills
				include: [
					'assert',
					'buffer',
					'crypto',
					'util',
					'vm',
					// 'stream',
					// 'stream-browserify'
				],
				globals: {
					Buffer: true,
					global: true,
					process: true,
				},
				protocolImports: true,
			}),
			viteCommonjs(
				{
					include: [
						'**/node_modules/@noble/hashes/**',
					]
				}
			),
			vue(),
			// Offline shell: src/sw.js precaches the build and hosts the
			// encrypted-video streamer (one worker per scope). Disabled in dev —
			// the stand runs on a self-signed cert where workers cannot
			// register, and the video path has a no-worker fallback anyway.
			VitePWA({
				strategies: 'injectManifest',
				srcDir: 'src',
				filename: 'sw.js',
				registerType: 'autoUpdate',
				injectRegister: false, // main.js registers explicitly
				injectManifest: {
					globPatterns: ['**/*.{js,css,html,svg,png,webp,woff,woff2,wasm}'],
					// the main bundle is far past workbox's 2 MiB default
					maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
				},
				manifest: {
					name: 'BuckitUp',
					short_name: 'BuckitUp',
					description: 'Privacy-first end-to-end encrypted messenger',
					// #241824 — the brand dark the icon set is built on (designer's
					// handoff): splash, status bar and icon background are one
					// paint, no seam at the icon edge.
					theme_color: '#241824',
					background_color: '#241824',
					display: 'standalone',
					icons: [
						{ src: 'img/pwa/pwa-192.png', sizes: '192x192', type: 'image/png' },
						{ src: 'img/pwa/pwa-512.png', sizes: '512x512', type: 'image/png' },
						{ src: 'img/pwa/pwa-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
						{ src: 'img/pwa/pwa-monochrome.png', sizes: '512x512', type: 'image/png', purpose: 'monochrome' },
					],
				},
			}),
		],
		define: {
			HANDSHAKE_DEV_TURN: JSON.stringify(isDev ? devRelay(mode) : null),
			ELECTRIC_API_URL: JSON.stringify(
				isDev ? '/api'
				: `${apiBase}/electric/v1`
			),
			API_URL: JSON.stringify(apiBase),
			IS_PRODUCTION: isProduction,
		},
		resolve: {
			alias: {
				'@': fileURLToPath(new URL('./src', import.meta.url)),
				bootstrap: path.resolve(__dirname, 'node_modules/bootstrap'), // ✅ Fix Sass Import
				'aes-js': path.resolve(__dirname, 'node_modules/ethers/node_modules/aes-js/lib.commonjs/index.js'),
				// '@noble/hashes/hmac': '@noble/hashes/hmac.js',
				// '@noble/hashes/sha256': '@noble/hashes/sha256.js',
				// '@noble/hashes/sha512': '@noble/hashes/sha512.js',
				// '@noble/hashes/utils': '@noble/hashes/utils.js',

				// 'stream/promises': require.resolve('./src/polyfills/stream-promises.js'),
			},
			dedupe: sharedWithSdk,
		},
		optimizeDeps: {
			esbuildOptions: {
				target: 'es2022',
				// plugins: [
				// 	esbuildCommonjs(['@noble/hashes'])
				// ]
			},
			exclude: [
				'@lo-fi/webauthn-local-client',
				// Ships its OPFS worker + wasm as relative-URL assets; Vite's
				// dep pre-bundling breaks those URLs ("OPFS worker terminated
				// unexpectedly"), so serve both packages unbundled.
				'@tanstack/browser-db-sqlite-persistence',
				'@journeyapps/wa-sqlite',
			],
			include: [
				'@noble/hashes',
				'@noble/hashes/sha3',
				'ethers',
			]
		},
		server: {
			proxy: {
				'/api': {
					target: isLocalhost
						? `http://${DOMAIN}/electric/v1`
						: `${apiBase}/electric/v1`,
					changeOrigin: true,
					rewrite: (path) => path.replace(/^\/api/, ''),
					secure: false,
				},
			},
		},
		base: DOMAIN ? '/app/' : '/',
		build: {
			//outDir: "../priv/static/frontend",
			emptyOutDir: true,
			// disable source maps & size reports to save memory
			sourcemap: false,
			reportCompressedSize: false,
			minify: 'esbuild',
			cssCodeSplit: false,
			rollupOptions: {
				onwarn(warning, warn) {
					if (warning.message.includes('PURE') || warning.message.includes('has been externalized')) return;
					warn(warning); // Let Rollup handle other warnings normally
				},
				maxParallelFileOps: 10
			},
		},
	}
});

