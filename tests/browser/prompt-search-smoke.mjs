// Run from the repo root with Playwright available. No network or account required.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { PromptGalleryPanel } from './src/components/PromptGalleryPanel';
      window.flushSync = flushSync;
      createRoot(document.getElementById('app')).render(<PromptGalleryPanel />);
    `,
    resolveDir: process.cwd(), loader: 'tsx',
  },
  jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  write: false, bundle: true, format: 'iife', minify: true,
});
const browser = await chromium.launch({
  headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.fulfill({ body: '<!doctype html><main id="app"></main>', contentType: 'text/html' }));
  await page.goto('https://synthetic.invalid/');
  await page.evaluate(() => {
    window.searches = [];
    window.titleReads = 0;
    window.fetch = async url => {
      const params = new URL(url, location.href).searchParams;
      const q = params.get('q');
      const offset = Number(params.get('offset'));
      window.searches.push({ q, offset });
      const rows = Array.from({ length: 24 }, (_, index) => {
        const id = offset + index;
        return {
          id: String(id), category: '场景', prompt: '测试内容'.repeat(40), reference_image_urls: [],
          created_at: new Date(1710000000000 + 61000 * id).toISOString(),
          get title() { window.titleReads++; return (q || '标题') + id; },
        };
      });
      return { ok: true, json: async () => ({ ok: true, rows, hasMore: true }) };
    };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const session = await page.context().newCDPSession(page);
  const samples = [];
  for (const count of [24, 120, 240]) {
    await page.waitForSelector('article');
    while (await page.locator('article').count() < count) {
      const next = await page.locator('article').count() + 24;
      await page.getByRole('button', { name: '加载更多' }).click();
      await page.locator('article').nth(next - 1).waitFor();
    }
    await session.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    samples.push(await page.evaluate(() => {
      const input = document.querySelector('#prompt-gallery-search');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const type = value => window.flushSync(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const times = [];
      window.titleReads = 0;
      for (let i = 1; i <= 28; i++) {
        const start = performance.now();
        type('测'.repeat(i));
        if (i > 5) times.push(performance.now() - start);
        if (input.value.length !== i) throw Error('input lost');
      }
      type('');
      const sorted = [...times].sort((a, b) => a - b);
      return { count: document.querySelectorAll('article').length, titleReads: window.titleReads,
        p50: sorted[11], p95: sorted[21], times };
    }));
    await session.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    assert.equal(samples.at(-1).count, count);
  }
  console.log(JSON.stringify({ browser: browser.version(), cpuSlowdown: 4, samples }, null, 2));

  const input = page.locator('#prompt-gallery-search');
  await input.fill('  星夜  ');
  await page.getByText('星夜0', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '  星夜  ');
  await input.fill('');
  await page.getByText('标题0', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.searches), [
    ...Array.from({ length: 10 }, (_, i) => ({ q: '', offset: i * 24 })),
    { q: '星夜', offset: 0 }, { q: '', offset: 0 },
  ]);
  assert.deepEqual(errors, []);
  // Rendering work, unlike absolute latency, is stable across machines.
  assert.ok(samples.every(sample => sample.titleReads === 0), 'Keystrokes re-read gallery rows before debounce');
} finally {
  await browser.close();
}
