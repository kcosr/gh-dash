import type { Locator, Page } from '@playwright/test';
import type { CommentThread, Diff, DiffFile } from '../../shared/api';
import { expect, prs, test } from './fixtures';

const pr = prs[0];
const baseOid = 'a'.repeat(40);
const headOid = 'b'.repeat(40);
const path = 'src/cache.ts';
const otherPath = 'src/other.ts';
const first = 515;
const second = 1351;
const third = 1815;
const farMatch = 2231;
const context = 15;

const original = Array.from({ length: 2400 }, (_, i) => `// source line ${i + 1}`);
original[first - 2] = '// needle shared by both revisions';
original[first + context + 2] = '// revealed context marker';
original[farMatch - 1] = 'const hidden = "needle";';
const changes = [
  { line: first, old: 'const stale = "needle";', next: 'const fresh = "needle";' },
  { line: second, old: 'const prior = "needle";', next: 'const active = "other";' },
  { line: third, old: 'const cleanup = false;', next: 'const cleanup = true;' },
];
const patch = changes.map(({ line, old, next }) => {
  const start = line - context;
  const count = 2 * context + 1;
  const before = original.slice(start - 1, line - 1).map((text) => ' ' + text);
  const after = original.slice(line, line + context).map((text) => ' ' + text);
  return [`@@ -${start},${count} +${start},${count} @@`, ...before, '-' + old, '+' + next, ...after].join('\n');
}).join('\n');
const otherLines = Array.from({ length: 100 }, (_, i) => i ? `// other line ${i + 1}` : '// needle in the other file');
const files: DiffFile[] = [
  { path, previousPath: null, status: 'modified', additions: changes.length, deletions: changes.length, patch },
  { path: otherPath, previousPath: null, status: 'added', additions: otherLines.length, deletions: 0,
    patch: ['@@ -0,0 +1,100 @@', ...otherLines.map((line) => '+' + line)].join('\n') },
];

async function openDiff(page: Page, holdBlobs?: Promise<void>, diffFiles = files) {
  await page.route('**/api/v1/prs/**/diff', (route) => route.fulfill({ json: {
    kind: 'pr', repo: pr.repo, repoId: 1, number: pr.number, title: pr.title, baseOid, headOid,
    files: diffFiles, totalFiles: diffFiles.length, additions: diffFiles.reduce((n, file) => n + file.additions, 0),
    deletions: diffFiles.reduce((n, file) => n + file.deletions, 0),
    fetchedAt: '2026-10-05T10:00:00Z', url: pr.url,
  } satisfies Diff }));
  await page.route('**/api/v1/blob/**', async (route) => {
    await holdBlobs;
    const ref = new URL(route.request().url()).searchParams.get('ref');
    const lines = [...original];
    for (const change of changes) lines[change.line - 1] = ref === headOid ? change.next : change.old;
    await route.fulfill({ contentType: 'text/plain', body: lines.join('\n') + '\n' });
  });
  await page.goto('/prs?state=open&diff=' + encodeURIComponent(pr.id));
  const diff = page.getByRole('region', { name: /Changes in/ });
  const file = (name: string) => diff.locator('diffs-container').filter({ has: page.locator(`.dvh[data-path="${name}"]`) });
  const pick = (name: string) => diff.getByRole('navigation', { name: 'Changed files' }).locator(`[data-id="${name}"]`);
  return { diff, file: file(path), other: file(otherPath), fileAt: file, pick, scroll: diff.locator('.dvr-scroll') };
}

function line(file: Locator, number: number, type = '') {
  return file.locator(`[data-line="${number}"]${type ? `[data-line-type="${type}"]` : ''}`);
}

/** CodeView can keep rows mounted above and below the pane. The file header can also obscure a row. */
async function expectInReadingView(rows: Locator) {
  await expect.poll(() => rows.evaluateAll((elements) => elements.some((row) => {
    const host = (row.getRootNode() as ShadowRoot).host;
    const viewport = host?.closest('.dvr-scroll')?.getBoundingClientRect();
    const header = host?.querySelector('.dvh')?.getBoundingClientRect();
    if (!viewport || !header) return false;
    const rect = row.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > Math.max(viewport.top, header.bottom) + 1 && rect.top < viewport.bottom - 1;
  }))).toBe(true);
}

function button(region: Locator, name: string) {
  return region.getByRole('button', { name, exact: true });
}

/** Click the header in place. Bringing a slotted sticky control into view can move the diff itself. */
async function clickSticky(page: Page, control: Locator) {
  await expect(control).toBeEnabled();
  await expect.poll(() => control.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const pane = el.closest('.dvr-scroll')!.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, y);
    return y >= pane.top && y < pane.bottom && el.contains(hit);
  })).toBe(true);
  const box = await control.boundingBox();
  if (!box) throw new Error('Sticky file control has no bounding box');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

const draftText = 'Keep the draft attached to this change.';

async function writeInlineDraft(file: Locator) {
  await expectInReadingView(line(file, first, 'change-addition'));
  await file.locator(`[data-column-number="${first - 1}"][data-line-type="context"]`).click();
  await file.locator(`[data-column-number="${first}"][data-line-type="change-addition"]`).click({ modifiers: ['Shift'] });
  const draft = file.getByRole('textbox', { name: `Comment on lines ${first - 1}–${first}` });
  await expect(draft).toBeFocused();
  await draft.fill(draftText);
  return draft;
}

test('full file starts at the patch viewport and returns to the nearest change from unchanged context', async ({ page }) => {
  const { file, scroll } = await openDiff(page);
  await expectInReadingView(line(file, first, 'change-addition'));
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(0);

  const full = button(file, 'Show full file');
  const patchOnly = button(file, 'Show changes only');
  await full.click();
  await expect(patchOnly).toBeVisible();
  await expect.poll(() => scroll.evaluate((el) => el.scrollHeight)).toBeGreaterThan(40_000);
  await expectInReadingView(line(file, first, 'change-addition'));

  const gapLine = third - 130;
  const lineHeight = await line(file, first, 'change-addition').evaluate((el) => el.getBoundingClientRect().height);
  await scroll.hover();
  await page.mouse.wheel(0, gapLine * lineHeight - await scroll.evaluate((el) => el.scrollTop));
  await expectInReadingView(line(file, gapLine + 15));
  await clickSticky(page, patchOnly);
  await expect(full).toBeFocused();
  await expectInReadingView(line(file, third, 'change-addition'));
});

test('finishing a full-file load preserves the file picked while it was pending', async ({ page }) => {
  let release!: () => void;
  const holdBlobs = new Promise<void>((resolve) => { release = resolve; });
  const { file, other, pick } = await openDiff(page, holdBlobs);
  const otherPick = pick(otherPath);
  try {
    await button(file, 'Show full file').click();
    await expect(button(file, 'Loading file…')).toBeDisabled();
    await otherPick.click();
    await expect(otherPick).toHaveAttribute('aria-current', 'true');
    await expectInReadingView(line(other, 1, 'change-addition'));
  } finally {
    release();
  }
  // The original file may leave the rendered window when its full context is installed.
  await expect(button(file, 'Loading file…')).toHaveCount(0);
  await expect(otherPick).toHaveAttribute('aria-current', 'true');
  await expectInReadingView(line(other, 1, 'change-addition'));
});

test('finishing a full-file load preserves a newer source position in the same file', async ({ page }) => {
  let release!: () => void;
  const holdBlobs = new Promise<void>((resolve) => { release = resolve; });
  const { file, scroll } = await openDiff(page, holdBlobs);
  try {
    await button(file, 'Next change').click();
    await expectInReadingView(line(file, second, 'change-addition'));
    await clickSticky(page, button(file, 'Show full file'));
    await expect(button(file, 'Loading file…')).toBeDisabled();
    await scroll.evaluate((el) => { el.scrollTop = 0; });
    await expectInReadingView(line(file, first, 'change-addition'));
  } finally {
    release();
  }
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expect.poll(() => scroll.evaluate((el) => el.scrollHeight)).toBeGreaterThan(40_000);
  await expectInReadingView(line(file, first, 'change-addition'));
});

test('previous and next change use the same stops in the patch and full file', async ({ page }) => {
  const { file } = await openDiff(page);
  const previous = button(file, 'Previous change');
  const next = button(file, 'Next change');
  await expect(previous).toBeDisabled();
  await next.click();
  await expectInReadingView(line(file, second, 'change-addition'));
  await clickSticky(page, next);
  await expectInReadingView(line(file, third, 'change-addition'));
  await expect(next).toBeEnabled();

  await clickSticky(page, button(file, 'Show full file'));
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expectInReadingView(line(file, third, 'change-addition'));
  await clickSticky(page, previous);
  await expectInReadingView(line(file, second, 'change-addition'));
  await clickSticky(page, previous);
  await expectInReadingView(line(file, first, 'change-addition'));
  await expect(previous).toBeDisabled();
  await clickSticky(page, next);
  await expectInReadingView(line(file, second, 'change-addition'));
});

test('change navigation crosses files in both directions, skips binary files, and unfolds its destination', async ({ page }) => {
  const binary: DiffFile = {
    path: 'src/logo.png', previousPath: null, status: 'modified', additions: 0, deletions: 0, patch: null,
  };
  const removed: DiffFile = {
    path: otherPath, previousPath: null, status: 'removed', additions: 0, deletions: otherLines.length,
    patch: [`@@ -1,${otherLines.length} +0,0 @@`, ...otherLines.map((text) => '-' + text)].join('\n'),
  };
  const { file, other, pick } = await openDiff(page, undefined, [files[0]!, binary, removed]);
  await expect(pick(binary.path)).toBeVisible();
  await pick(otherPath).click();
  await expect(button(other, 'Show diff')).toBeVisible();
  await pick(path).click();
  await expectInReadingView(line(file, first, 'change-addition'));

  const next = button(file, 'Next change');
  await expect(button(file, 'Previous change')).toBeDisabled();
  await clickSticky(page, next);
  await expectInReadingView(line(file, second, 'change-addition'));
  await clickSticky(page, next);
  await expectInReadingView(line(file, third, 'change-addition'));
  await clickSticky(page, button(file, 'Show full file'));
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expectInReadingView(line(file, third, 'change-addition'));
  // The last hunk is still hundreds of lines before the next file in the expanded view.
  await expect(other).toHaveCount(0);

  await next.evaluate((el) => el.focus({ preventScroll: true }));
  await expect(next).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pick(otherPath)).toHaveAttribute('aria-current', 'true');
  await expect(button(other, 'Hide diff')).toBeVisible();
  await expectInReadingView(line(other, 1, 'change-deletion'));
  const end = button(other, 'Next change');
  await expect(end).toBeDisabled();
  await expect(end).toBeFocused();
  await expect(end).toHaveAccessibleDescription(otherPath);
  await page.keyboard.press('Enter');
  await expect(pick(otherPath)).toHaveAttribute('aria-current', 'true');

  await page.keyboard.press('Shift+Tab');
  await expect(button(other, 'Previous change')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pick(path)).toHaveAttribute('aria-current', 'true');
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expectInReadingView(line(file, third, 'change-addition'));
  await expect(button(file, 'Previous change')).toBeFocused();
});

function openThread(path: string, id: number): CommentThread {
  const fetchedAt = '2026-10-05T10:00:00Z';
  return {
    id, kind: 'pr', repo: pr.repo, number: pr.number, branch: pr.headRef, commitOid: headOid, baseOid,
    path, side: 'new', startLine: first, endLine: first, snippet: changes[0]!.next,
    status: 'open', resolvedAt: null, resolvedBy: null, createdAt: fetchedAt, updatedAt: fetchedAt,
    comments: [{
      id, author: { id: 1, kind: 'self', name: 'You' }, body: 'Check the fresh value.',
      createdAt: fetchedAt, editedAt: null,
    }],
  };
}

test('change navigation follows the file list filter when crossing a boundary', async ({ page }) => {
  await page.route('**/api/v1/prs/**/threads', (route) => route.fulfill({ json: { items: [openThread(path, 9)] } }));
  const { diff, file, pick } = await openDiff(page);
  const next = button(file, 'Next change');
  await clickSticky(page, next);
  await expectInReadingView(line(file, second, 'change-addition'));
  await clickSticky(page, next);
  await expectInReadingView(line(file, third, 'change-addition'));
  await expect(next).toBeEnabled();

  const filesPanel = diff.getByRole('navigation', { name: 'Changed files' });
  await button(filesPanel, 'Commented').click();
  await expect(pick(otherPath)).toHaveCount(0);
  await expect(next).toBeDisabled();
  await expect(button(file, 'Previous change')).toBeEnabled();
});

test('change navigation keeps local stops in files outside the file list filter', async ({ page }) => {
  const commented = 'src/kept.ts';
  const last = 'src/last.ts';
  await page.route('**/api/v1/prs/**/threads', (route) => route.fulfill({ json: { items: [openThread(path, 9), openThread(commented, 10)] } }));
  const { diff, fileAt, pick } = await openDiff(page, undefined,
    [path, otherPath, commented, last].map((path) => ({ ...files[0]!, path })));
  const filesPanel = diff.getByRole('navigation', { name: 'Changed files' });
  const focusOutsideFilter = async (name: string) => {
    await pick(name).click();
    await expect(pick(name)).toHaveAttribute('aria-current', 'true');
    await button(filesPanel, 'Commented').click();
    await expect(pick(name)).toHaveCount(0);
    const file = fileAt(name);
    await expectInReadingView(line(file, first, 'change-addition'));
    await clickSticky(page, button(file, 'Next change'));
    await expectInReadingView(line(file, second, 'change-addition'));
    return file;
  };

  const between = await focusOutsideFilter(otherPath);
  await clickSticky(page, button(between, 'Next change'));
  await expectInReadingView(line(between, third, 'change-addition'));
  await clickSticky(page, button(between, 'Next change'));
  await expect(pick(commented)).toHaveAttribute('aria-current', 'true');
  await expectInReadingView(line(fileAt(commented), first, 'change-addition'));

  await button(filesPanel, 'All').click();
  const tail = await focusOutsideFilter(last);
  await clickSticky(page, button(tail, 'Next change'));
  await expectInReadingView(line(tail, third, 'change-addition'));
  await expect(button(tail, 'Next change')).toBeDisabled();
});

test('find counts matches across files and wraps through virtual rows on both sides', async ({ page }) => {
  const { diff, file, other, pick, scroll } = await openDiff(page);
  await button(diff, 'Split').click();
  const findButton = button(diff, 'Find in files');
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  const count = diff.getByRole('status').filter({ hasText: /\d+\s*(?:of|\/)\s*\d+|No matches/i });
  const isCount = (current: number, total: number) => new RegExp(`^${current}\\s*(?:of|/)\\s*${total}$`);
  await scroll.focus();
  await page.keyboard.press('Control+f');
  await expect(find).toBeFocused();
  await find.fill('needle');
  await expect(count).toHaveText(isCount(1, 5));
  await find.press('Shift+Enter');
  await expect(count).toHaveText(isCount(5, 5));
  await expectInReadingView(line(other, 1, 'change-addition'));
  await expect(pick(otherPath)).toHaveAttribute('aria-current', 'true');
  await find.press('Shift+Enter');
  await expect(count).toHaveText(isCount(4, 5));
  await expectInReadingView(line(file, second, 'change-deletion'));
  await find.press('Enter');
  await expect(count).toHaveText(isCount(5, 5));
  await find.press('Enter');
  await expect(count).toHaveText(isCount(1, 5));
  await expectInReadingView(line(file, first - 1));

  await find.fill('= "needle"');
  await expect.poll(() => page.evaluate(() =>
    Array.from(CSS.highlights.get('ghd-find-current') ?? [], (range) => range.toString()),
  )).toEqual(['= "needle"']);
  await find.fill('absent phrase');
  await expect(count).toHaveText('No matches');
  await expect(button(diff, 'Next match')).toBeDisabled();
  await find.fill('');
  await expect(count).toHaveCount(0);
  await find.press('c');
  await expect(find).toHaveValue('c');
  await expect(button(diff, 'Comments')).toHaveAttribute('aria-pressed', 'false');
  await find.fill('needle');

  await clickSticky(page, button(file, 'Show full file'));
  await expect(count).toHaveText(isCount(1, 6));
  await expect(line(file, farMatch)).toHaveCount(0);
  await expectInReadingView(line(file, first - 1));
  await page.keyboard.press('Meta+f');
  await expect(find).toBeFocused();
  await find.press('Shift+Enter');
  await expect(count).toHaveText(isCount(6, 6));
  await find.press('Shift+Enter');
  await expect(count).toHaveText(isCount(5, 6));
  await expectInReadingView(line(file, farMatch));
  await find.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(scroll).toBeFocused();
  await expect(diff).toBeVisible();

  await findButton.click();
  await pick(otherPath).click();
  await expect(count).toHaveText(isCount(6, 6));
  await expectInReadingView(line(other, 1, 'change-addition'));
});

test('find jumps directly to a match in a collapsed file across files without matches', async ({ page }) => {
  const binary: DiffFile = { path: 'src/logo.png', previousPath: null, status: 'modified', additions: 0, deletions: 0, patch: null };
  const removed: DiffFile = {
    path: otherPath, previousPath: null, status: 'removed', additions: 0, deletions: otherLines.length,
    patch: [`@@ -1,${otherLines.length} +0,0 @@`, ...otherLines.map((text) => '-' + text)].join('\n'),
  };
  const { diff, file, other, pick } = await openDiff(page, undefined, [files[0]!, binary, removed]);
  await button(diff, 'Find in files').click();
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  await find.fill('in the other file');
  await expect(pick(otherPath)).toHaveAttribute('aria-current', 'true');
  await expect(button(other, 'Hide diff')).toBeVisible();
  await expectInReadingView(line(other, 1, 'change-deletion'));
  await expect(diff.locator('.dvr-find-count')).toHaveText('1 of 1');
  await expect(find).toBeFocused();

  await find.fill('needle');
  await expect(diff.locator('.dvr-find-count')).toHaveText('5 of 5');
  await button(diff, 'Previous match').click();
  await expectInReadingView(line(file, second, 'change-deletion'));
  await button(diff, 'Next match').click();
  await expectInReadingView(line(other, 1, 'change-deletion'));
  await expect.poll(() => new URL(page.url()).searchParams.get('file')).toBe(otherPath);
});

test('find starts in the next file when the viewport is past the last local match', async ({ page }) => {
  const { diff, file, other, pick } = await openDiff(page);
  const nextChange = button(file, 'Next change');
  await clickSticky(page, nextChange);
  await clickSticky(page, nextChange);
  await expectInReadingView(line(file, third, 'change-addition'));
  await expect(pick(path)).toHaveAttribute('aria-current', 'true');
  await button(diff, 'Find in files').click();
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  await find.fill('needle');
  await expect(diff.locator('.dvr-find-count')).toHaveText('5 of 5');
  await expectInReadingView(line(other, 1, 'change-addition'));
});

test('find queues Enter during indexing and highlights matches in each mounted file', async ({ page }) => {
  const paths = [path, 'src/middle.ts', otherPath];
  const { diff, scroll, pick } = await openDiff(page, undefined, paths.map((path) => ({
    path, previousPath: null, status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+needle',
  })));
  await scroll.focus();
  await page.keyboard.press('Meta+f');
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  await expect(find).toBeFocused();
  // Hold the indexing frame so the keypress reliably arrives before the results are ready.
  await page.evaluate(() => {
    const requestFrame = window.requestAnimationFrame.bind(window);
    const pending: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => -pending.push(callback);
    window.addEventListener('resume-search-frames', () => {
      window.requestAnimationFrame = requestFrame;
      for (const callback of pending) requestFrame(callback);
    }, { once: true });
  });
  try {
    await find.fill('needle');
    await expect(diff.locator('.dvr-find-count')).toHaveText('Searching…');
    await find.press('Enter');
  } finally {
    await page.evaluate(() => window.dispatchEvent(new Event('resume-search-frames')));
  }
  await expect(diff.locator('.dvr-find-count')).toHaveText('2 of 3');
  await expect(pick(paths[1]!)).toHaveAttribute('aria-current', 'true');
  await expect.poll(() => page.evaluate(() => {
    const matchPaths = (name: string) => Array.from(CSS.highlights.get(name) ?? [], (range) => {
      const root = range.startContainer.getRootNode() as ShadowRoot;
      return root.host.querySelector<HTMLElement>('.dvh')?.dataset.path;
    });
    return { current: matchPaths('ghd-find-current'), passive: matchPaths('ghd-find-match') };
  })).toEqual({ current: [paths[1]], passive: [paths[0], paths[2]] });
  await find.press('Escape');
  await expect.poll(() => page.evaluate(() => CSS.highlights.size)).toBe(0);
});

test('find includes context revealed by a gutter expander after its file goes offscreen', async ({ page }) => {
  const filler: DiffFile = {
    path: 'src/filler.ts', previousPath: null, status: 'added', additions: 900, deletions: 0,
    patch: ['@@ -0,0 +1,900 @@', ...Array<string>(900).fill('+// filler')].join('\n'),
  };
  const { diff, file, pick } = await openDiff(page, undefined, [files[0]!, filler, files[1]!]);
  await button(diff, 'Find in files').click();
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  await find.fill('revealed context marker');
  await expect(diff.getByRole('status').filter({ hasText: 'No matches' })).toBeVisible();
  await button(file, 'Expand down').first().click();
  await expect(diff.getByRole('status').filter({ hasText: /^1\s*(?:of|\/)\s*1$/ })).toBeVisible();
  await button(diff, 'Next match').click();
  await expectInReadingView(line(file, first + context + 3));
  await pick(otherPath).click();
  await expect(file).toHaveCount(0);
  await find.fill('context marker');
  await expect(diff.locator('.dvr-find-count')).toHaveText('1 of 1');
  await expectInReadingView(line(file, first + context + 3));
});

test('loading a full file keeps focus in find while preserving an inline draft', async ({ page }) => {
  let release!: () => void;
  const holdBlobs = new Promise<void>((resolve) => { release = resolve; });
  const { diff, file, scroll } = await openDiff(page, holdBlobs);
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  const draft = await writeInlineDraft(file);
  try {
    await clickSticky(page, button(file, 'Show full file'));
    await expect(button(file, 'Loading file…')).toBeDisabled();
    await button(diff, 'Find in files').click();
    await expect(find).toBeFocused();
  } finally {
    release();
  }
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expect.poll(() => scroll.evaluate((el) => el.scrollHeight)).toBeGreaterThan(40_000);
  await expectInReadingView(line(file, first, 'change-addition'));
  await expect(draft).toBeVisible();
  await expect(draft).toHaveValue(draftText);
  await expect(find).toBeFocused();
});

test('find can seek into full-file context while syntax highlighting is still queued', async ({ page }) => {
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message: { diff?: { cacheKey?: string } }, options?: Transferable[] | StructuredSerializeOptions) {
      const dispatch = () => Array.isArray(options) ? send.call(this, message, { transfer: options }) : send.call(this, message, options);
      if (!message.diff?.cacheKey?.endsWith(':full-context')) return dispatch();
      document.documentElement.dataset.fullHighlightQueued = 'true';
      window.addEventListener('release-full-highlight', dispatch, { once: true });
    };
  });
  const { diff, file } = await openDiff(page);
  await expect.poll(() => line(file, first, 'change-addition').locator('span').count()).toBeGreaterThan(1);
  await clickSticky(page, button(file, 'Show full file'));
  await expect(page.locator('html')).toHaveAttribute('data-full-highlight-queued', 'true');
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expectInReadingView(line(file, first, 'change-addition'));
  await button(diff, 'Find in files').click();
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  await find.fill('const hidden');
  await expectInReadingView(line(file, farMatch));
  await page.evaluate(() => window.dispatchEvent(new Event('release-full-highlight')));
  await expect.poll(() => line(file, farMatch).locator('span').count()).toBeGreaterThan(1);
  await expectInReadingView(line(file, farMatch));
});

test('Escape from find closes it before the open inline draft', async ({ page }) => {
  const { diff, file } = await openDiff(page);
  const draft = await writeInlineDraft(file);
  const find = diff.getByRole('searchbox', { name: 'Find in files' });
  const trigger = button(diff, 'Find in files');
  await trigger.click();
  await expect(find).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(draft).toBeVisible();
  await expect(draft).toHaveValue(draftText);
});

test('stay in a tall inline annotation across context modes and navigate nearby hunks', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 680 });
  const fetchedAt = '2026-10-05T10:00:00Z';
  await page.route('**/api/v1/prs/**/threads', (route) => route.fulfill({ json: { items: [{
    id: 9, kind: 'pr', repo: pr.repo, number: pr.number, branch: pr.headRef, commitOid: headOid, baseOid,
    path, side: 'new', startLine: second, endLine: second, snippet: changes[1]!.next,
    status: 'open', resolvedAt: null, resolvedBy: null, createdAt: fetchedAt, updatedAt: fetchedAt,
    comments: [{
      id: 27, author: { id: 1, kind: 'self', name: 'You' },
      body: Array.from({ length: 48 }, (_, i) => 'Thread paragraph ' + (i + 1)).join('\n\n'),
      createdAt: fetchedAt, editedAt: null,
    }],
  } satisfies CommentThread] } }));
  const { file, scroll } = await openDiff(page);
  const note = file.locator('.dth[data-thread="9"]');
  const noteTop = () => note.evaluate((note) => Math.round(note.getBoundingClientRect().top - note.closest('.dvr-scroll')!.getBoundingClientRect().top));
  await expect(button(file, 'Next change')).toBeEnabled();
  await clickSticky(page, button(file, 'Next change'));
  await expectInReadingView(line(file, second, 'change-addition'));
  const visibleRows = () => file.evaluate((host) => {
    const viewport = host.closest('.dvr-scroll')!.getBoundingClientRect();
    const top = Math.max(viewport.top, host.querySelector('.dvh')!.getBoundingClientRect().bottom);
    return [...host.shadowRoot!.querySelectorAll('[data-line][data-line-type]')].filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > top && rect.top < viewport.bottom;
    }).length;
  });
  const goInsideNote = async () => {
    await expect(note.locator('p')).toHaveCount(48);
    await expect.poll(() => note.evaluate((note) => note.getBoundingClientRect().height)).toBeLessThan(1450);
    await scroll.hover();
    await page.mouse.wheel(0, await noteTop() + 350);
    await expect.poll(noteTop).toBeLessThan(-250);
    await expect.poll(visibleRows).toBe(0);
  };
  await goInsideNote();
  await expect(button(file, 'Previous change')).toBeEnabled();
  await expect(button(file, 'Next change')).toBeEnabled();
  await clickSticky(page, button(file, 'Show full file'));
  await expect(button(file, 'Show changes only')).toBeVisible();
  await expect.poll(() => scroll.evaluate((el) => el.scrollHeight)).toBeGreaterThan(40_000);
  await expectInReadingView(line(file, second, 'change-addition'));
  await goInsideNote();
  await clickSticky(page, button(file, 'Show changes only'));
  await expect(button(file, 'Show full file')).toBeVisible();
  await expectInReadingView(line(file, second, 'change-addition'));
  await goInsideNote();
  await clickSticky(page, button(file, 'Next change'));
  await expectInReadingView(line(file, third, 'change-addition'));
});
