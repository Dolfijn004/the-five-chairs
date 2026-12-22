/**
 * A tiny, safe Markdown-lite renderer for model answers.
 *
 * Input is HTML-escaped first, so model or user text can never inject markup.
 * Supported: ## and ### headings, bullet lists, numbered lists, paragraphs,
 * **bold**, *italic* and `inline code`. Links are deliberately not supported.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(escaped: string): string {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

const HEADING_RE = /^\s{0,3}(#{1,4})\s+(.*?)\s*#*\s*$/;
const BULLET_RE = /^\s*[-*•]\s+(.*)$/;
const ORDERED_RE = /^\s*(\d+)[.)]\s+(.*)$/;

export function renderMarkdownLite(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let paragraph: string[] = [];
  let listType: 'ul' | 'ol' | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(`<p>${paragraph.map(renderInline).join(' ')}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    // A blank line does NOT close a list on its own. If the next line is
    // another item of the same kind, the list continues and the browser keeps
    // numbering 1, 2, 3 even when the model put blank lines between steps.
    if (line.trim() === '') {
      flushParagraph();
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1]!.length <= 2 ? 3 : 4;
      out.push(`<h${level}>${renderInline(escapeHtml(heading[2] ?? ''))}</h${level}>`);
      continue;
    }

    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      flushParagraph();
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${renderInline(escapeHtml(bullet[1] ?? ''))}</li>`);
      continue;
    }

    const ordered = ORDERED_RE.exec(line);
    if (ordered) {
      flushParagraph();
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${renderInline(escapeHtml(ordered[2] ?? ''))}</li>`);
      continue;
    }

    closeList();
    paragraph.push(escapeHtml(line.trim()));
  }

  flushParagraph();
  closeList();
  return out.join('\n');
}

export interface RulingSection {
  heading: string;
  body: string;
}

export interface ParsedRuling {
  /** Everything before the first section heading (usually "The short answer: …"). */
  opening: string;
  /** One entry per `##` / `###` section, in order. */
  sections: RulingSection[];
}

/** Split the Chair's Markdown into an opening and headed sections. */
export function splitRuling(source: string): ParsedRuling {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const openingLines: string[] = [];
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    const heading = /^\s{0,3}#{2,4}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      current = { heading: heading[1] ?? '', lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      openingLines.push(line);
    }
  }

  return {
    opening: openingLines.join('\n').trim(),
    sections: sections.map((section) => ({ heading: section.heading, body: section.lines.join('\n').trim() })),
  };
}

/** Plain-text version for the copy button (drops Markdown markers). */
export function markdownToPlain(source: string): string {
  let orderedCount = 0;
  return source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const ordered = ORDERED_RE.exec(line);
      if (ordered) {
        orderedCount += 1;
        const text = (ordered[2] ?? '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1$2')
          .replace(/`([^`]+)`/g, '$1');
        return `${orderedCount}. ${text}`;
      }
      if (line.trim() !== '') orderedCount = 0;
      return line
        .replace(HEADING_RE, '$2')
        .replace(BULLET_RE, '• $1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1$2')
        .replace(/`([^`]+)`/g, '$1');
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
