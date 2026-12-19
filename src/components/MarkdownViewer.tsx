/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import hljs from 'highlight.js';
import mermaid from 'mermaid';
import katex from 'katex';
import { FileData } from '../types';
import { 
  Copy, 
  Check, 
  FileText, 
  Code2, 
  Calendar, 
  Clock, 
  Hash, 
  Sparkles,
  Bookmark,
  ExternalLink
} from 'lucide-react';

interface MarkdownViewerProps {
  fileData: FileData;
  isRawMode: boolean;
  isBookmarked: boolean;
  onToggleBookmark: () => void;
}

// Initialize Mermaid once
mermaid.initialize({
  startOnLoad: false,
  theme: 'dark',
  securityLevel: 'strict',
  fontFamily: 'Inter, sans-serif'
});

// Strict allowlist HTML sanitizer to defend against stored XSS via untrusted Markdown.
const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'del',
  'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'ins',
  'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small',
  'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'var', 'wbr',
]);

const DROP_SUBTREE_TAGS = new Set([
  'script', 'style', 'svg', 'math', 'template', 'noscript', 'iframe',
  'object', 'embed', 'applet', 'form', 'textarea', 'title', 'xmp',
  'noembed', 'noframes', 'head', 'meta', 'link', 'base', 'foreignobject',
]);

const GLOBAL_ALLOWED_ATTRS = new Set(['class', 'id', 'title', 'dir', 'lang', 'aria-label']);

const TAG_ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading']),
  input: new Set(['type', 'checked', 'disabled']),
  ol: new Set(['start', 'reversed']),
  td: new Set(['colspan', 'rowspan', 'align']),
  th: new Set(['colspan', 'rowspan', 'align', 'scope']),
  details: new Set(['open']),
};

function isSafeUrl(raw: string, allowMailto: boolean): boolean {
  // Strip ASCII control characters and whitespace that browsers ignore inside URL schemes (e.g. java\tscript:)
  const normalized = raw.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith('#')) return true;
  if (normalized.startsWith('./') || normalized.startsWith('../')) return true;
  if (normalized.startsWith('/') && !normalized.startsWith('//')) return true;
  if (normalized.startsWith('https://') || normalized.startsWith('http://')) return true;
  if (allowMailto && normalized.startsWith('mailto:')) return true;
  return false;
}

function sanitizeNode(node: Node): void {
  const children = Array.from(node.childNodes);
  for (const child of children) {
    if (child.nodeType === Node.COMMENT_NODE) {
      child.parentNode?.removeChild(child);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) {
      continue;
    }
    const el = child as Element;
    const tag = el.tagName.toLowerCase();

    if (DROP_SUBTREE_TAGS.has(tag)) {
      el.parentNode?.removeChild(el);
      continue;
    }

    // Recursively sanitize children before potentially unwrapping disallowed elements
    sanitizeNode(el);

    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap unknown/disallowed container tags while preserving already-sanitized text/safe children
      const parent = el.parentNode;
      if (parent) {
        while (el.firstChild) {
          parent.insertBefore(el.firstChild, el);
        }
        parent.removeChild(el);
      }
      continue;
    }

    // Only allow GFM task-list checkboxes on <input>
    if (tag === 'input') {
      const inputType = (el.getAttribute('type') || '').trim().toLowerCase();
      if (inputType !== 'checkbox') {
        el.parentNode?.removeChild(el);
        continue;
      }
      el.setAttribute('disabled', '');
    }

    const allowedForTag = TAG_ALLOWED_ATTRS[tag];
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || (!GLOBAL_ALLOWED_ATTRS.has(name) && !allowedForTag?.has(name))) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href') {
        if (!isSafeUrl(attr.value, true)) {
          el.removeAttribute(attr.name);
        }
      } else if (name === 'src') {
        if (!isSafeUrl(attr.value, false)) {
          el.removeAttribute(attr.name);
        }
      } else if (name === 'target') {
        const tVal = attr.value.trim().toLowerCase();
        if (tVal !== '_blank' && tVal !== '_self') {
          el.removeAttribute(attr.name);
        }
      }
    }

    if (tag === 'a' && el.getAttribute('target') === '_blank') {
      el.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

interface MathToken {
  placeholder: string;
  expr: string;
  displayMode: boolean;
}

function hydrateMathInTextNodes(doc: Document, mathTokens: MathToken[], tokenPrefix: string): void {
  if (mathTokens.length === 0) return;

  const tokenMap = new Map<string, MathToken>();
  for (const item of mathTokens) {
    tokenMap.set(item.placeholder, item);
  }
  const tokenRe = new RegExp(`${tokenPrefix}_\\d+_END`, 'g');

  // 1. Restore any stashed math tokens appearing in attribute values as inert plain text via DOM setAttribute
  // (never injecting HTML into attributes, preventing attribute-breakout XSS).
  for (const el of Array.from(doc.body.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      if (!attr.value.includes(tokenPrefix)) continue;
      tokenRe.lastIndex = 0;
      const restored = attr.value.replace(tokenRe, (tok) => {
        const item = tokenMap.get(tok);
        if (!item) return tok;
        return item.displayMode ? `$$${item.expr}$$` : `$${item.expr}$`;
      });
      const attrLower = attr.name.toLowerCase();
      if ((attrLower === 'href' && !isSafeUrl(restored, true)) || (attrLower === 'src' && !isSafeUrl(restored, false))) {
        el.removeAttribute(attr.name);
      } else {
        el.setAttribute(attr.name, restored);
      }
    }
  }

  // 2. Hydrate math ONLY inside DOM Text nodes (never inside attribute values or serialized HTML strings)
  const textNodes: Text[] = [];
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const val = current.nodeValue;
    if (val && val.includes(tokenPrefix)) {
      const parentEl = current.parentElement;
      if (!parentEl || !parentEl.closest('code, pre')) {
        textNodes.push(current as Text);
      }
    }
    current = walker.nextNode();
  }

  for (const textNode of textNodes) {
    const raw = textNode.nodeValue || '';
    const parent = textNode.parentNode;
    if (!parent) continue;

    tokenRe.lastIndex = 0;
    const frag = doc.createDocumentFragment();
    let lastIdx = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenRe.exec(raw)) !== null) {
      if (match.index > lastIdx) {
        frag.appendChild(doc.createTextNode(raw.slice(lastIdx, match.index)));
      }
      const token = match[0];
      const item = tokenMap.get(token);
      if (!item) {
        frag.appendChild(doc.createTextNode(token));
      } else {
        try {
          const katexOut = katex.renderToString(item.expr.trim(), {
            displayMode: item.displayMode,
            throwOnError: false,
            trust: false,
            strict: 'warn',
            maxExpand: 1000,
            maxSize: 100,
          });
          const container = doc.createElement('div');
          if (item.displayMode) {
            container.className = 'katex-block';
            container.innerHTML = katexOut;
            frag.appendChild(container);
          } else {
            container.innerHTML = katexOut;
            while (container.firstChild) {
              frag.appendChild(container.firstChild);
            }
          }
        } catch {
          const fallback = item.displayMode ? `$$${item.expr}$$` : `$${item.expr}$`;
          frag.appendChild(doc.createTextNode(fallback));
        }
      }
      lastIdx = match.index + token.length;
    }

    if (lastIdx < raw.length) {
      frag.appendChild(doc.createTextNode(raw.slice(lastIdx)));
    }
    parent.replaceChild(frag, textNode);
  }
}

function sanitizeHtml(dirtyHtml: string, mathTokens: MathToken[] = [], tokenPrefix = ''): string {
  if (typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return '';
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(dirtyHtml, 'text/html');
  sanitizeNode(doc.body);
  if (mathTokens.length > 0 && tokenPrefix) {
    hydrateMathInTextNodes(doc, mathTokens, tokenPrefix);
  }
  return doc.body.innerHTML;
}

export const MarkdownViewer: React.FC<MarkdownViewerProps> = ({
  fileData,
  isRawMode,
  isBookmarked,
  onToggleBookmark,
}) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [copiedCodeIdx, setCopiedCodeIdx] = useState<number | null>(null);

  // Custom Marked Extension / Renderer for Codelabs & GitHub Alerts
  const renderMarkdownToHtml = (content: string): string => {
    // 1. Extract LaTeX Math into opaque placeholders BEFORE marked + HTML sanitization
    // so KaTeX markup is hydrated safely into DOM Text nodes AFTER allowlist sanitization.
    const mathTokens: MathToken[] = [];
    const tokenPrefix = `LOCALMDMATH${Math.random().toString(36).slice(2, 10).toUpperCase()}`;

    const stashMath = (expr: string, displayMode: boolean): string => {
      const placeholder = `${tokenPrefix}_${mathTokens.length}_END`;
      mathTokens.push({ placeholder, expr, displayMode });
      return placeholder;
    };

    // Preserve fenced code blocks and inline code spans untouched during math extraction
    const codeStash: Array<{ placeholder: string; raw: string }> = [];
    let processed = content.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g, (raw) => {
      const placeholder = `${tokenPrefix}_CODE_${codeStash.length}_END`;
      codeStash.push({ placeholder, raw });
      return placeholder;
    });

    // Block Math $$...$$
    processed = processed.replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => stashMath(math, true));
    // Inline Math $...$
    processed = processed.replace(/\$([^\$\n]+?)\$/g, (_, math) => stashMath(math, false));

    // Restore code blocks before marked parses them
    for (const item of codeStash) {
      processed = processed.replace(item.placeholder, () => item.raw);
    }

    // 2. Parse Markdown with marked
    const rawHtml = marked.parse(processed, {
      gfm: true,
      breaks: false,
    }) as string;

    // 3. Transform Codelab Aside Boxes and GitHub Alerts in HTML
    let transformedHtml = rawHtml;

    // Codelab > aside positive / negative
    transformedHtml = transformedHtml.replace(
      /<blockquote>\s*<p>aside positive\s*([\s\S]*?)<\/p>\s*<\/blockquote>/gi,
      '<div class="aside-box aside-positive"><div class="aside-content">$1</div></div>'
    );
    transformedHtml = transformedHtml.replace(
      /<blockquote>\s*<p>aside negative\s*([\s\S]*?)<\/p>\s*<\/blockquote>/gi,
      '<div class="aside-box aside-negative"><div class="aside-content">$1</div></div>'
    );

    // GitHub Alerts: [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]
    transformedHtml = transformedHtml.replace(
      /<blockquote>\s*<p>\[!(NOTE|TIP|INFO)\]\s*([\s\S]*?)<\/p>\s*<\/blockquote>/gi,
      '<div class="aside-box aside-info"><div class="aside-content"><strong>$1:</strong> $2</div></div>'
    );
    transformedHtml = transformedHtml.replace(
      /<blockquote>\s*<p>\[!(WARNING|CAUTION|IMPORTANT)\]\s*([\s\S]*?)<\/p>\s*<\/blockquote>/gi,
      '<div class="aside-box aside-negative"><div class="aside-content"><strong>$1:</strong> $2</div></div>'
    );

    // 4. Allowlist-sanitize untrusted Markdown HTML, then hydrate KaTeX strictly inside DOM Text nodes.
    return sanitizeHtml(transformedHtml, mathTokens, tokenPrefix);
  };

  const htmlContent = useMemo(() => renderMarkdownToHtml(fileData.content), [fileData.content]);

  // Handle post-render: Syntax Highlighting, Mermaid Execution, Code Copy Buttons
  useEffect(() => {
    if (isRawMode || !contentRef.current) return;

    // 1. Highlight all code blocks
    const codeBlocks = contentRef.current.querySelectorAll('pre code');
    codeBlocks.forEach((block) => {
      const codeElement = block as HTMLElement;
      // Skip mermaid
      if (codeElement.classList.contains('language-mermaid')) return;
      
      if (!codeElement.dataset.highlighted) {
        hljs.highlightElement(codeElement);
      }

      // Wrap pre in .code-block-wrapper if not wrapped
      const pre = codeElement.parentElement;
      if (pre && !pre.parentElement?.classList.contains('code-block-wrapper')) {
        const langMatch = codeElement.className.match(/language-(\w+)/);
        const lang = langMatch ? langMatch[1] : 'code';

        const wrapper = document.createElement('div');
        wrapper.className = 'code-block-wrapper';

        const header = document.createElement('div');
        header.className = 'code-block-header';
        const langSpan = document.createElement('span');
        langSpan.textContent = lang;
        header.appendChild(langSpan);

        const copyBtn = document.createElement('button');
        copyBtn.className = 'copy-code-btn';
        const copyLabel = document.createElement('span');
        copyLabel.textContent = 'Copy';
        copyBtn.appendChild(copyLabel);
        copyBtn.onclick = () => {
          navigator.clipboard.writeText(codeElement.innerText);
          copyLabel.textContent = '✓ Copied';
          setTimeout(() => {
            copyLabel.textContent = 'Copy';
          }, 2000);
        };

        header.appendChild(copyBtn);
        pre.parentNode?.insertBefore(wrapper, pre);
        wrapper.appendChild(header);
        wrapper.appendChild(pre);
      }
    });

    // 2. Render Mermaid diagrams (per React UX pattern)
    const mermaidNodes = contentRef.current.querySelectorAll('code.language-mermaid');
    if (mermaidNodes.length > 0) {
      mermaidNodes.forEach((node, idx) => {
        const codeText = (node as HTMLElement).innerText;
        const pre = node.parentElement;
        if (pre) {
          const container = document.createElement('div');
          container.className = 'mermaid-wrapper';
          const mermaidDiv = document.createElement('div');
          mermaidDiv.className = 'mermaid';
          mermaidDiv.id = `mermaid-graph-${Date.now()}-${idx}`;
          mermaidDiv.textContent = codeText;
          container.appendChild(mermaidDiv);
          pre.parentNode?.replaceChild(container, pre);
        }
      });

      // Run mermaid on newly created nodes
      setTimeout(async () => {
        try {
          const diagrams = contentRef.current?.querySelectorAll('.mermaid');
          if (diagrams && diagrams.length > 0) {
            await mermaid.run({
              nodes: Array.from(diagrams) as HTMLElement[]
            });
          }
        } catch (err) {
          console.error('Mermaid render error:', err);
        }
      }, 50);
    }
  }, [htmlContent, isRawMode]);

  return (
    <div className="doc-scroll-pane">
      <div className="doc-max-width">
        {/* Frontmatter Metadata Hero Card */}
        {Object.keys(fileData.frontmatter).length > 0 && (
          <div className="frontmatter-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Sparkles size={16} style={{ color: 'var(--accent-primary)' }} />
                <span style={{ fontSize: '12px', fontWeight: 600, textTransform: 'uppercase', color: 'var(--accent-primary)' }}>
                  Metadata Specification
                </span>
              </div>
              <button 
                className="icon-btn" 
                onClick={onToggleBookmark}
                title={isBookmarked ? 'Remove Bookmark' : 'Bookmark this file'}
              >
                <Bookmark size={14} style={{ fill: isBookmarked ? 'var(--warning)' : 'none', color: isBookmarked ? 'var(--warning)' : 'inherit' }} />
                <span>{isBookmarked ? 'Bookmarked' : 'Bookmark'}</span>
              </button>
            </div>

            <div className="frontmatter-grid">
              {Object.entries(fileData.frontmatter).map(([k, v]) => (
                <div key={k} className="frontmatter-item">
                  <span className="frontmatter-label">{k}</span>
                  <span className="frontmatter-value">{String(v)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Quick Stats Pill */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: '16px',
          padding: '8px 0',
          marginBottom: '20px',
          fontSize: '12px',
          color: 'var(--text-muted)',
          borderBottom: '1px solid var(--border-subtle)'
        }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <Calendar size={13} /> {new Date(fileData.modified_time).toLocaleDateString()}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <Clock size={13} /> ~{fileData.reading_time_minutes} min read
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <Hash size={13} /> {fileData.lines_count} lines ({fileData.word_count} words)
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <FileText size={13} /> {(fileData.size_bytes / 1024).toFixed(1)} KB
          </span>
        </div>

        {/* Rendered View vs Raw Source View */}
        {isRawMode ? (
          <div className="code-block-wrapper" style={{ marginTop: '0' }}>
            <div className="code-block-header">
              <span>Raw Markdown Source</span>
              <button 
                className="copy-code-btn"
                onClick={() => {
                  navigator.clipboard.writeText(fileData.content);
                  setCopiedCodeIdx(1);
                  setTimeout(() => setCopiedCodeIdx(null), 2000);
                }}
              >
                {copiedCodeIdx === 1 ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedCodeIdx === 1 ? 'Copied' : 'Copy All'}</span>
              </button>
            </div>
            <pre><code>{fileData.content}</code></pre>
          </div>
        ) : (
          <div 
            ref={contentRef}
            className="markdown-body"
            dangerouslySetInnerHTML={{ __html: htmlContent }}
          />
        )}
      </div>
    </div>
  );
};
