import { describe, expect, it } from 'vitest';
import { escapeHtml, markdownToPlain, renderMarkdownLite, splitRuling } from '../src/markdown';

describe('escapeHtml', () => {
  it('escapes the five HTML-sensitive characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;');
  });
});

describe('renderMarkdownLite', () => {
  it('renders paragraphs, headings, lists, bold, italic, and code', () => {
    const html = renderMarkdownLite(
      [
        'The short answer: **start small**.',
        '',
        '## Where the table agrees',
        'They *all* think you should talk first.',
        '',
        '## What to do next',
        '1. Call your friend.',
        '2. Write down the numbers.',
        '',
        '## One question to carry',
        '- What does `safe` mean to you?',
      ].join('\n'),
    );

    expect(html).toContain('<p>The short answer: <strong>start small</strong>.</p>');
    expect(html).toContain('<h3>Where the table agrees</h3>');
    expect(html).toContain('<p>They <em>all</em> think you should talk first.</p>');
    expect(html).toContain('<ol>');
    expect(html).toContain('<li>Call your friend.</li>');
    expect(html).toContain('<li>Write down the numbers.</li>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<li>What does <code>safe</code> mean to you?</li>');
    expect(html).toContain('</ol>');
    expect(html).toContain('</ul>');
  });

  it('keeps one ordered list when the model puts blank lines between numbered steps', () => {
    // The live ruling came back as "1. …\n\n1. …\n\n1. …"; each blank line used to start a new <ol>, so every step showed "1.".
    const html = renderMarkdownLite('1. First step.\n\n2. Second step.\n\n3. Third step.');
    expect(html).toBe('<ol>\n<li>First step.</li>\n<li>Second step.</li>\n<li>Third step.</li>\n</ol>');
    expect((html.match(/<ol>/g) ?? []).length).toBe(1);
    expect((html.match(/<li>/g) ?? []).length).toBe(3);
  });

  it('numbers steps 1, 2, 3 even when the model writes "1." for every step', () => {
    const html = renderMarkdownLite('1. First.\n\n1. Second.\n\n1. Third.');
    expect(html).toBe('<ol>\n<li>First.</li>\n<li>Second.</li>\n<li>Third.</li>\n</ol>');
  });

  it('keeps one bullet list across blank lines, and closes a list before a paragraph', () => {
    const loose = renderMarkdownLite('- One\n\n- Two');
    expect(loose).toBe('<ul>\n<li>One</li>\n<li>Two</li>\n</ul>');
    const mixed = renderMarkdownLite('1. One\n\n2. Two\n\nA closing paragraph.');
    expect(mixed).toBe('<ol>\n<li>One</li>\n<li>Two</li>\n</ol>\n<p>A closing paragraph.</p>');
  });

  it('renders the full ruling shape with loose numbered steps as one list', () => {
    const html = renderMarkdownLite('## What to do next\n1. First step.\n\n2. Second step.\n\n3. Third step.\n\n## One question to carry\nWhat now?');
    expect((html.match(/<ol>/g) ?? []).length).toBe(1);
    expect(html).toContain('<h3>What to do next</h3>');
    expect(html).toContain('<li>First step.</li>\n<li>Second step.</li>\n<li>Third step.</li>');
    expect(html).toContain('<h3>One question to carry</h3>');
  });

  it('maps deeper headings to h4', () => {
    expect(renderMarkdownLite('### A small heading')).toBe('<h4>A small heading</h4>');
  });

  it('joins wrapped paragraph lines with a space', () => {
    expect(renderMarkdownLite('One line\nand its continuation.\n\nNext.')).toBe('<p>One line and its continuation.</p>\n<p>Next.</p>');
  });

  it('escapes HTML from model output before formatting', () => {
    const html = renderMarkdownLite('<script>alert(1)</script> and <img src=x onerror=alert(2)> and **<b>bold</b>**');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(html).toContain('<strong>&lt;b&gt;bold&lt;/b&gt;</strong>');
  });

  it('does not turn links or raw HTML into active markup', () => {
    const html = renderMarkdownLite('<a href="javascript:alert(1)">click</a> [x](https://example.com)');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href="javascript');
    expect(html).toContain('&lt;a href=&quot;javascript:alert(1)&quot;&gt;click&lt;/a&gt;');
  });

  it('leaves plain arithmetic alone', () => {
    expect(renderMarkdownLite('2 * 3 * 4 is 24')).toBe('<p>2 * 3 * 4 is 24</p>');
  });

  it('handles empty input', () => {
    expect(renderMarkdownLite('')).toBe('');
    expect(renderMarkdownLite('\n\n  \n')).toBe('');
  });
});

describe('splitRuling', () => {
  it('separates the opening line from the headed sections', () => {
    const parsed = splitRuling(
      [
        'The short answer: **go** slowly.',
        '',
        '## Where the table agrees',
        'They agree on one thing.',
        '',
        '## What to do next',
        '1. First step.',
        '2. Second step.',
      ].join('\n'),
    );
    expect(parsed.opening).toBe('The short answer: **go** slowly.');
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0]).toEqual({ heading: 'Where the table agrees', body: 'They agree on one thing.' });
    expect(parsed.sections[1]?.heading).toBe('What to do next');
    expect(parsed.sections[1]?.body).toContain('1. First step.');
  });

  it('handles a reply with no headings at all', () => {
    const parsed = splitRuling('Just one paragraph.\n\nAnd another.');
    expect(parsed.opening).toBe('Just one paragraph.\n\nAnd another.');
    expect(parsed.sections).toEqual([]);
  });

  it('also splits on level-3 headings', () => {
    const parsed = splitRuling('## One\nBody\n### Two\nMore');
    expect(parsed.sections.map((section) => section.heading)).toEqual(['One', 'Two']);
  });
});

describe('markdownToPlain', () => {
  it('strips Markdown markers for clipboard text', () => {
    const plain = markdownToPlain('The short answer: **go**.\n\n## Steps\n1. First *thing*\n- Second `thing`');
    expect(plain).toBe('The short answer: go.\n\nSteps\n1. First thing\n• Second thing');
  });

  it('renumbers loose and repeated numbered steps as 1, 2, 3', () => {
    expect(markdownToPlain('1. First.\n\n1. Second.\n\n1. Third.')).toBe('1. First.\n\n2. Second.\n\n3. Third.');
    expect(markdownToPlain('Intro.\n\n1. One\n\n2. Two\n\nOutro.\n\n1. Again')).toBe('Intro.\n\n1. One\n\n2. Two\n\nOutro.\n\n1. Again');
  });
});
