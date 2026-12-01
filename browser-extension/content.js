// TaskPilot Browser Relay — content script
// Modular DOM adapter per AI platform. All server communication happens in the
// background service worker (host_permissions); this script only talks to the page.
//
// Flow: background sends TASKPILOT_PROMPT → adapter injects the prompt →
// completion detection (MutationObserver + 2.5s text stabilization + stop-button check) →
// clean Markdown extraction → TASKPILOT_RESULT back to the background.
(() => {
  if (window.__taskpilotRelayLoaded) return;
  window.__taskpilotRelayLoaded = true;

  const SETTLE_MS = 2500;            // DOM must be unchanged this long before we extract
  const SETTLE_POLL_MS = 250;
  const START_TIMEOUT_MS = 45000;    // max wait for generation to start
  const HARD_TIMEOUT_MS = 300000;    // absolute cap per turn (5 min)
  const SUBMIT_SETTLE_MS = 400;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => !!el && el.getClientRects().length > 0;

  function q(sels, root = document) {
    for (const s of sels) {
      const el = (root || document).querySelector(s);
      if (el) return el;
    }
    return null;
  }

  function qv(sels) {
    for (const s of sels) {
      const el = document.querySelector(s);
      if (visible(el)) return el;
    }
    return null;
  }

  function qAll(sels) {
    const seen = new Set();
    const out = [];
    for (const s of sels) {
      for (const el of document.querySelectorAll(s)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
    }
    out.sort((a, b) => ((a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1));
    return out;
  }

  // ---------- Markdown-preserving extraction ----------
  function codeFence(pre) {
    const code = pre.querySelector('code') || pre;
    const langMatch = (code.className || '').match(/(?:language|lang)-([\w+#.-]+)/);
    const lang = langMatch ? langMatch[1] : '';
    const text = (code.innerText || code.textContent || '').replace(/\n+$/, '');
    return '\n```' + lang + '\n' + text + '\n```\n';
  }

  function htmlToMarkdown(root) {
    const clone = root.cloneNode(true);
    // strip interactive chrome (copy buttons, regenerate, nav …)
    clone.querySelectorAll('button, [role="button"], input, textarea, select, svg, nav, .sr-only').forEach((n) => n.remove());
    // fenced code blocks first (so their inner inline tags are not re-processed)
    clone.querySelectorAll('pre').forEach((pre) => {
      const holder = document.createElement('div');
      holder.setAttribute('data-fence', '1');
      holder.textContent = '\n' + codeFence(pre) + '\n';
      pre.replaceWith(holder);
    });

    const BLOCK = new Set(['P', 'DIV', 'UL', 'OL', 'TR', 'TABLE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'DL']);

    const walk = (node) => {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === Node.TEXT_NODE) continue;
        walk(child);
        const tag = child.tagName;
        const txt = child.textContent || '';
        if (/^H[1-6]$/.test(tag)) {
          child.replaceWith(document.createTextNode('\n' + '#'.repeat(Number(tag[1])) + ' ' + txt + '\n'));
        } else if (tag === 'PRE' || child.hasAttribute?.('data-fence')) {
          child.replaceWith(document.createTextNode('\n' + txt + '\n'));
        } else if (tag === 'STRONG' || tag === 'B') {
          child.replaceWith(document.createTextNode('**' + txt + '**'));
        } else if (tag === 'EM' || tag === 'I') {
          child.replaceWith(document.createTextNode('*' + txt + '*'));
        } else if (tag === 'CODE') {
          child.replaceWith(document.createTextNode('`' + txt + '`'));
        } else if (tag === 'A') {
          child.replaceWith(document.createTextNode('[' + txt + '](' + (child.getAttribute('href') || '') + ')'));
        } else if (tag === 'LI') {
          child.replaceWith(document.createTextNode('\n- ' + txt));
        } else if (tag === 'BR') {
          child.replaceWith(document.createTextNode('\n'));
        } else if (BLOCK.has(tag)) {
          child.replaceWith(document.createTextNode('\n' + txt + '\n'));
        }
      }
    };
    walk(clone);

    return (clone.textContent || '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+|\n+$/g, '')
      .trim();
  }

  // ---------- adapter base ----------
  class BaseAdapter {
    label = 'unknown';

    getInput() { return null; }
    getSubmitButton() { return null; }
    isGenerating() { return !!qv(this.GENERATING_SEL); }
    assistantSelector() { return []; }
    getConversationRoot() { return q(this.ROOT_SEL) || document.body; }
    async startNewChat() { location.href = this.NEW_CHAT_URL || location.origin + '/'; }

    hasAssistantReply() {
      return qAll(this.assistantSelector()).some(visible);
    }

    extractLastResponse() {
      const blocks = qAll(this.assistantSelector()).filter(visible);
      if (!blocks.length) return '';
      return htmlToMarkdown(blocks[blocks.length - 1]);
    }

    async injectPrompt(text) {
      const el = this.getInput();
      if (!el) throw new Error('Prompt input not found — the site UI may have changed (see README → selectors).');
      el.scrollIntoView({ block: 'center' });
      el.focus();
      await sleep(150);

      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        // React/Angular controlled inputs: use the native value setter + input event
        const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, text);
        else el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        // contenteditable: select-all + insertText fires the proper beforeinput/input
        // events that React/Quill/ProseMirror editors rely on
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        const ok = document.execCommand('insertText', false, text);
        if (!ok) {
          el.textContent = text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
        }
      }
      await sleep(SUBMIT_SETTLE_MS);
      this.clickSubmit();
    }

    clickSubmit() {
      const btn = this.getSubmitButton();
      if (btn && !btn.disabled) { btn.click(); return 'button'; }
      const el = this.getInput();
      if (el) {
        for (const type of ['keydown', 'keypress', 'keyup']) {
          el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
        return 'enter-key';
      }
      throw new Error('Could not submit the prompt — no button and no input.');
    }

    /** MutationObserver + debounce: generation start → streaming → 2.5s text stabilization. */
    async waitForCompletion() {
      const start = Date.now();
      let sawStart = false;
      while (Date.now() - start < START_TIMEOUT_MS) {
        if (this.isGenerating() || this.hasAssistantReply()) { sawStart = true; break; }
        await sleep(300);
      }
      if (!sawStart) throw new Error('Generation never started — the submit may have been rejected (check the tab).');

      let lastChange = Date.now();
      const observer = new MutationObserver(() => { lastChange = Date.now(); });
      observer.observe(this.getConversationRoot(), { childList: true, subtree: true, characterData: true });
      try {
        while (Date.now() - start < HARD_TIMEOUT_MS) {
          await sleep(SETTLE_POLL_MS);
          const stable = Date.now() - lastChange >= SETTLE_MS;
          if (stable && !this.isGenerating() && this.hasAssistantReply()) break;
        }
        if (Date.now() - start >= HARD_TIMEOUT_MS) {
          throw new Error('Hard timeout (5 min) while waiting for the response to finish.');
        }
      } finally {
        observer.disconnect();
      }
    }
  }

  // ---------- platform adapters (fallback selector chains) ----------
  class ChatGPTAdapter extends BaseAdapter {
    label = 'ChatGPT';
    GENERATING_SEL = ['button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]'];
    ROOT_SEL = ['main', 'div[class*="conversation"]'];
    NEW_CHAT_URL = 'https://chatgpt.com/';

    static matches(host) {
      return /(^|\.)chatgpt\.com$/i.test(host) || /(^|\.)chat\.openai\.com$/i.test(host);
    }
    getInput() { return qv(['#prompt-textarea', 'div[contenteditable="true"]#prompt-textarea', 'form textarea', 'div[contenteditable="true"]']); }
    getSubmitButton() { return qv(['button[data-testid="send-button"]', 'form button[type="submit"]', 'button[aria-label*="Send" i]']); }
    assistantSelector() { return ['[data-message-author-role="assistant"]', '.agent-turn', '.markdown.prose']; }
  }

  class GeminiAdapter extends BaseAdapter {
    label = 'Gemini';
    GENERATING_SEL = ['button[aria-label*="Stop" i]', '.stop-button'];
    ROOT_SEL = ['main', 'chat-window', 'div[class*="conversation-container"]'];
    NEW_CHAT_URL = 'https://gemini.google.com/app';

    static matches(host) {
      return /(^|\.)gemini\.google\.com$/i.test(host);
    }
    getInput() { return qv(['div.ql-editor[contenteditable="true"]', 'rich-textarea div[contenteditable="true"]', 'textarea[aria-label*="prompt" i]', 'textarea']); }
    getSubmitButton() { return qv(['button[aria-label*="Send" i]', 'button.send-button', 'button.submit-button', 'button[type="submit"]']); }
    assistantSelector() { return ['model-response .markdown', '.model-response-text', 'message-content', '.response-container-content']; }
  }

  class ClaudeAdapter extends BaseAdapter {
    label = 'Claude';
    GENERATING_SEL = ['button[aria-label*="Stop" i]', 'button[data-testid="stop-button"]'];
    ROOT_SEL = ['main', '[class*="chat"]'];
    NEW_CHAT_URL = 'https://claude.ai/new';

    static matches(host) {
      return /(^|\.)claude\.ai$/i.test(host);
    }
    getInput() { return qv(['div.ProseMirror[contenteditable="true"]', 'fieldset div[contenteditable="true"]', 'div[contenteditable="true"]']); }
    getSubmitButton() { return qv(['button[aria-label="Send Message"]', 'button[aria-label*="Send" i]']); }
    assistantSelector() { return ['[data-testid="assistant-message"]', '.font-claude-message', '.assistant-message']; }
  }

  class ZAIAdapter extends BaseAdapter {
    label = 'Z.ai';
    GENERATING_SEL = ['button[aria-label*="stop" i]', '[class*="stop-btn"]'];
    ROOT_SEL = ['main', 'div[class*="chat-container"]'];
    NEW_CHAT_URL = 'https://chat.z.ai/';

    static matches(host) {
      return /(^|\.)chat\.z\.ai$/i.test(host);
    }
    getInput() { return qv(['textarea#chat-input', 'textarea[placeholder]', 'div[contenteditable="true"]', 'textarea']); }
    getSubmitButton() { return qv(['button[type="submit"]', 'button[aria-label*="send" i]', '[class*="send-btn"]']); }
    assistantSelector() { return ['.markdown-body', '[class*="assistant"] [class*="markdown"]', '.message-content .markdown-body']; }
  }

  // ---------- Google AI Studio (aistudio.google.com) ----------
  // Angular app: Enter inserts a newline (Ctrl+Enter runs), the Run button turns into
  // "Stop" while generating, and model turns may contain collapsible "thinking" chunks
  // that must NOT be part of the extracted answer.
  class AIStudioAdapter extends BaseAdapter {
    label = 'AI Studio';
    GENERATING_SEL = ['button[aria-label*="Stop" i]', 'run-button button.stoppable', 'ms-run-button button[aria-label*="Stop" i]'];
    ROOT_SEL = ['ms-chunk-editor', 'ms-chat-session', 'main', 'body'];
    NEW_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';

    static matches(host) {
      return /(^|\.)aistudio\.google\.com$/i.test(host);
    }
    getInput() {
      return qv([
        'ms-prompt-input-wrapper textarea',
        'ms-prompt-box textarea',
        'ms-autosize-textarea textarea',
        'textarea[aria-label*="Type something" i]',
        'textarea[aria-label*="prompt" i]',
        'footer textarea',
        'textarea',
      ]);
    }
    getSubmitButton() {
      return qv(['ms-run-button button', 'run-button button', 'button[aria-label="Run"]', 'button[aria-label*="Run" i][type="submit"]', 'button.run-button']);
    }
    isGenerating() {
      if (qv(this.GENERATING_SEL)) return true;
      const run = this.getSubmitButton();
      return !!run && /\bstop\b/i.test(run.innerText || run.getAttribute('aria-label') || '');
    }
    modelTurns() {
      return qAll(['ms-chat-turn .chat-turn-container.model', 'ms-chat-turn [data-turn-role="Model"]', '.chat-turn-container.model']).filter(visible);
    }
    assistantSelector() { return ['ms-chat-turn .chat-turn-container.model', 'ms-chat-turn [data-turn-role="Model"]']; }
    hasAssistantReply() {
      return this.modelTurns().length > (this._turnsBefore ?? 0);
    }
    async injectPrompt(text) {
      this._turnsBefore = this.modelTurns().length;
      await super.injectPrompt(text);
      // if the button was not enabled yet, Ctrl+Enter is AI Studio's own "Run" shortcut
      await sleep(600);
      if (!this.isGenerating() && !this.hasAssistantReply()) {
        const el = this.getInput();
        el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, ctrlKey: true, bubbles: true, cancelable: true }));
      }
    }
    extractLastResponse() {
      const turns = this.modelTurns();
      if (!turns.length) return '';
      const clone = turns[turns.length - 1].cloneNode(true);
      // drop thinking blocks, author labels and turn menus
      clone.querySelectorAll('ms-thought-chunk, .thought-panel, mat-expansion-panel, .author-label, ms-chat-turn-options, .turn-footer').forEach((n) => n.remove());
      return htmlToMarkdown(clone);
    }
  }

  // ---------- generic adapter: ANY website with a text box ----------
  // Input  = the focused editable element, else the last visible textarea / contenteditable /
  //          text input on the page. Submit = the form's submit button, else Enter.
  // Reply  = whatever NEW text appears on the page after submitting, once it stops changing.
  class GenericAdapter extends BaseAdapter {
    label = 'Generic';
    GENERATING_SEL = ['button[aria-label*="Stop" i]', '[data-testid*="stop" i]'];
    ROOT_SEL = ['main', 'body'];
    static matches() { return true; }
    editable(el) {
      return !!el && visible(el) && !el.disabled && !el.readOnly
        && (el.tagName === 'TEXTAREA' || el.isContentEditable
          || (el.tagName === 'INPUT' && /^(text|search|)$/i.test(el.type || '')));
    }
    getInput() {
      const a = document.activeElement;
      if (this.editable(a)) return a;
      const all = [...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""], input[type="text"], input[type="search"], input:not([type])')]
        .filter((el) => this.editable(el));
      return all[all.length - 1] || null;
    }
    getSubmitButton() {
      const el = this.getInput();
      const form = el?.closest('form');
      const inForm = form && [...form.querySelectorAll('button[type="submit"], button:not([type]), input[type="submit"]')].filter(visible).pop();
      return inForm || qv(['button[aria-label*="Send" i]', 'button[data-testid*="send" i]', 'button[title*="Send" i]']);
    }
    hasAssistantReply() {
      return this._baseline != null && this.pageText().length !== this._baseline.length;
    }
    pageText() { return (document.body?.innerText || '').replace(/\r\n/g, '\n'); }
    async injectPrompt(text) {
      this._baseline = this.pageText();
      this._sent = text;
      await super.injectPrompt(text);
      await sleep(300);
      // the page usually echoes the prompt into the transcript — re-baseline after that
      const now = this.pageText();
      if (now.includes(text.trim().slice(0, 80))) this._echoBase = now;
    }
    extractLastResponse() {
      // new text = what was inserted between the unchanged head and the unchanged tail of
      // the page (chat logs usually sit ABOVE the input box, so the tail is page chrome)
      const base = this._baseline || '';
      const cur = this.pageText();
      let p = 0;
      while (p < base.length && p < cur.length && base[p] === cur[p]) p++;
      let s = 0;
      while (s < base.length - p && s < cur.length - p && base[base.length - 1 - s] === cur[cur.length - 1 - s]) s++;
      let out = cur.slice(p, cur.length - s);
      // drop the echoed prompt (pages often re-render it with different whitespace)
      const squash = (x) => x.replace(/\s+/g, ' ').trim().toLowerCase();
      const sent = squash(this._sent || '');
      if (sent) {
        const lines = out.split('\n');
        while (lines.length > 1 && (!lines[0].trim() || sent.includes(squash(lines[0])))) lines.shift();
        out = lines.join('\n');
      }
      return out.trim();
    }
  }

  const ADAPTERS = [ChatGPTAdapter, GeminiAdapter, ClaudeAdapter, ZAIAdapter, AIStudioAdapter];
  const Known = ADAPTERS.find((A) => A.matches(location.host));
  const adapter = Known ? new Known() : new GenericAdapter();

  // ---------- delivery + messaging ----------
  async function deliverPrompt(msg) {
    if (!adapter) throw new Error('This site is not supported by the TaskPilot relay (see README).');
    const started = Date.now();
    if (msg.flags?.new_chat_required) {
      await adapter.startNewChat();
      await sleep(1500); // let the fresh chat load
    }
    await adapter.injectPrompt(msg.text);
    await adapter.waitForCompletion();
    const responseText = adapter.extractLastResponse();
    if (!responseText || !responseText.trim()) {
      throw new Error('Response extraction came back empty — selector drift (see README → selectors).');
    }
    return { ok: true, text: responseText, duration_ms: Date.now() - started };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'TASKPILOT_PING') {
      sendResponse({ ok: true, adapter: adapter ? adapter.label : null, ready: adapter ? !!adapter.getInput() : false, url: location.host });
      return false;
    }
    if (msg?.type === 'TASKPILOT_PROMPT') {
      const meta = { requestId: msg.requestId, bridgeId: msg.bridgeId || null, tab: `${document.title} — ${location.href}` };
      deliverPrompt(msg)
        .then((result) => chrome.runtime.sendMessage({ type: 'TASKPILOT_RESULT', ...meta, ...result }).catch(() => {}))
        .catch((err) => chrome.runtime.sendMessage({ type: 'TASKPILOT_RESULT', ...meta, ok: false, error: String(err.message || err) }).catch(() => {}));
      return false; // the result is delivered through a separate TASKPILOT_RESULT message
    }
    return false;
  });
})();
