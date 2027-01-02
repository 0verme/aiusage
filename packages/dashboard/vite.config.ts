import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Optional Umami analytics. The tracker is injected only when the build
// environment provides it (the production deploy workflow does); local,
// CI and self-hosted builds without these variables ship no tracker.
function umamiAnalytics(env: Record<string, string>): Plugin {
  const scriptUrl = env.VITE_UMAMI_SCRIPT_URL?.trim();
  const websiteId = env.VITE_UMAMI_WEBSITE_ID?.trim();
  const domains = env.VITE_UMAMI_DOMAINS?.trim();
  return {
    name: 'umami-analytics',
    transformIndexHtml(html) {
      if (!scriptUrl || !websiteId) return html;
      const attrs = [
        'defer',
        `src="${scriptUrl}"`,
        `data-website-id="${websiteId}"`,
        ...(domains ? [`data-domains="${domains}"`] : []),
      ].join(' ');
      return html.replace('</head>', `    <script ${attrs}></script>\n  </head>`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  return {
    plugins: [react(), tailwindcss(), umamiAnalytics(env)],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
    },
    server: {
      proxy: {
        '/api': {
          target: 'https://token.overme.cn',
          changeOrigin: true,
        },
      },
    },
  };
});
