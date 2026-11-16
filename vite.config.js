import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, transformWithOxc } from 'vite';

/**
 * Vite bundles only module scripts. A classic <script src="….ts"> (a p5.js
 * sketch in global mode: its setup() and draw() must be globals, which a
 * module's functions are not) is compiled here and put in the page.
 *
 * @returns {import('vite').Plugin}
 */
function classicTypeScript() {
  const scripts = new Set();
  return {
    name: 'classic-typescript',
    transformIndexHtml: {
      order: 'pre',
      async handler(html, { filename }) {
        // Every classic script with a TypeScript src, whatever its quotes and other attributes, as the download found them.
        for (const [tag, attrs] of [...html.matchAll(/<script\b([^>]*)>\s*<\/script>/gi)]) {
          const src = /\bsrc\s*=\s*["']([^"']+\.[cm]?tsx?)["']/i.exec(attrs)?.[1];
          if (!src || /\btype\s*=\s*["']?module/i.test(attrs)) continue;
          const path = resolve(filename, '..', src);
          scripts.add(path);
          const { code } = await transformWithOxc(readFileSync(path, 'utf8'), path);
          html = html.replace(tag, () => `<script>\n${code}</script>`);
        }
        return html;
      },
    },
    handleHotUpdate({ file, server }) {
      if (scripts.has(file)) server.ws.send({ type: 'full-reload' });
    },
  };
}

export default defineConfig({ plugins: [classicTypeScript()] });
