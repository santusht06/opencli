/**
 * WhatsApp Web Client — Optimized DOM Automation
 *
 * WhatsApp Web has no public REST API; DOM automation is required.
 * Optimizations applied:
 *  - Event-driven waits (waitForSelector / waitForFunction)
 *  - Persistent browser context: stays alive as a module singleton
 *  - CDP attach-first: reuses running Chrome when available
 *  - Modern selector engine (div[role="row"], group author extraction)
 */

import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import os from 'os';
import pc from 'picocolors';
import readline from 'readline';

const BASE_DIR = path.join(os.homedir(), '.v8_cli');
const WA_URL = 'https://web.whatsapp.com/';

let _sharedContext = null;
let _sharedProfile = null;

export class WhatsAppClient {
  constructor(options = {}) {
    this.profileName = options.profile || 'whatsapp';
    this.attachCDP = options.attach || false;
    this.port = options.port || 9222;
  }

  // ─── Persistent context ─────────────────────────────────────
  async _getContext(headless = true) {
    if (_sharedContext && _sharedProfile === this.profileName) {
      return _sharedContext;
    }

    if (this.attachCDP) {
      try {
        const browser = await chromium.connectOverCDP(
          `http://127.0.0.1:${this.port}`,
          { timeout: 1000 }
        );
        const contexts = browser.contexts();
        _sharedContext = contexts[0] || browser;
        _sharedProfile = this.profileName;
        return _sharedContext;
      } catch {}
    }

    const profileDir = path.join(BASE_DIR, 'profiles', this.profileName);
    fs.mkdirSync(profileDir, { recursive: true });

    ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].forEach(f => {
      const p = path.join(profileDir, f);
      if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch {}
    });

    _sharedContext = await chromium.launchPersistentContext(profileDir, {
      headless,
      channel: fs.existsSync('/Applications/Google Chrome.app') ? 'chrome' : undefined,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-infobars',
      ],
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
    });
    _sharedProfile = this.profileName;
    return _sharedContext;
  }

  async _getPage(headless = true) {
    const ctx = await this._getContext(headless);
    const pages = ctx.pages ? ctx.pages() : [];
    let page = pages.find(p => p.url().includes('whatsapp.com')) || pages[0];
    if (!page) page = await ctx.newPage();
    return page;
  }

  async close() {
    if (_sharedContext) {
      try { await _sharedContext.close(); } catch {}
      _sharedContext = null;
      _sharedProfile = null;
    }
  }

  // ─── Login (one-time) ──────────────────────────────────────
  async login() {
    console.log(pc.bold(pc.bgGreen(pc.black(' 📱 WhatsApp Web QR Pairing Session '))) + '\n');
    const ctx = await this._getContext(false);
    const page = ctx.pages?.()[0] || await ctx.newPage();
    await page.goto(WA_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

    console.log(pc.cyan('Visible Chrome window opened. Scan the QR code with WhatsApp on your phone.\n'));

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const manualEnter = new Promise((resolve) => rl.question(pc.bold(pc.yellow('Press Enter after your chats load... ')), resolve));
    const autoDetect = page.waitForSelector('#pane-side, [data-testid="chat-list"], div[aria-label*="Chat list"]', { timeout: 180000 }).catch(() => null);

    await Promise.race([manualEnter, autoDetect]);
    try { rl.close(); } catch {}

    await page.waitForTimeout(3000);
    console.log(pc.bold(pc.green(`\n✓ WhatsApp Web session paired! Profile: ${this.profileName}\n`)));
  }

  // ─── Ensure WhatsApp is ready ──────────────────────────────
  async _ensureReady() {
    const page = await this._getPage(true);

    if (!page.url().includes('whatsapp.com')) {
      await page.goto(WA_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }

    try {
      await page.waitForSelector('#pane-side, [data-testid="chat-list"], div[aria-label*="Chat list"]', { timeout: 15000 });
    } catch {
      const isQR = await page.$('canvas[aria-label*="Scan"], div[data-ref]');
      if (isQR) throw new Error("WhatsApp not authenticated. Run: cb wa login");
    }

    return page;
  }

  // ─── Get Chats ─────────────────────────────────────────────
  async getChats(limit = 10) {
    const page = await this._ensureReady();
    await page.waitForSelector('#pane-side div[role="listitem"], [data-testid="cell-frame-container"]', { timeout: 8000 });

    return page.evaluate((max) => {
      const chatEls = Array.from(document.querySelectorAll(
        '#pane-side div[role="listitem"], div[data-testid="cell-frame-container"]'
      ));
      const list = [];
      const seen = new Set();

      for (const el of chatEls) {
        const titleEl = el.querySelector('span[title], span[dir="auto"]');
        const name = titleEl?.getAttribute('title') || titleEl?.innerText?.trim() || '';
        if (!name || seen.has(name)) continue;
        seen.add(name);

        const snippet = el.querySelector('span[dir="ltr"]')?.innerText?.trim() || '';
        const time = el.querySelector('div[class*="rg5ohu"], time')?.innerText?.trim() || '';
        const unreadEl = el.querySelector('[aria-label*="unread"]');
        const unreadCount = unreadEl ? parseInt(unreadEl.innerText.trim(), 10) || 1 : 0;

        list.push({ name, snippet: snippet.slice(0, 120), time, unreadCount, isUnread: unreadCount > 0 });
        if (list.length >= max) break;
      }
      return list;
    }, limit);
  }

  async getUnread() {
    const chats = await this.getChats(30);
    return chats.filter(c => c.isUnread);
  }

  // ─── Read Messages ─────────────────────────────────────────
  async readMessages(contactName, limit = 15) {
    const page = await this._ensureReady();

    // 1. Try finding in the chat list and clicking
    const chatItem = page.locator('#pane-side [role="listitem"]').filter({ hasText: new RegExp(contactName, 'i') }).first();
    if (await chatItem.count() > 0) {
      await chatItem.click({ force: true });
    } else {
      // 2. Fall back to search bar
      const searchBox = page.locator('div[contenteditable="true"][data-tab="3"], [aria-label*="Search"], [data-testid="chat-list-search"]').first();
      if (await searchBox.count() > 0) {
        await searchBox.fill(contactName);
        await page.waitForTimeout(1500);
        await page.keyboard.press('Enter');
      }
    }

    // Wait for conversation panel to mount
    await page.waitForSelector('#main', { timeout: 15000 });
    await page.waitForTimeout(2000);

    const result = await page.evaluate((max) => {
      const main = document.querySelector('#main');
      if (!main) return { title: '', messages: [] };

      const titleEl = main.querySelector('header span[title], header span[dir="auto"]');
      const title = titleEl?.getAttribute('title') || titleEl?.innerText?.trim() || '';

      const rows = Array.from(main.querySelectorAll('div[role="row"]'));
      const list = [];

      for (const r of rows) {
        const textEl = r.querySelector('span.selectable-text, .copyable-text span, span[dir="ltr"]');
        const text = textEl?.innerText?.trim();
        if (!text) continue;

        const copyable = r.querySelector('.copyable-text');
        const prePlainText = copyable?.getAttribute('data-pre-plain-text') || '';
        const isOut = r.classList.contains('message-out') || !!r.querySelector('[data-testid="tail-out"]');

        let sender = isOut ? 'You' : 'Contact';
        let time = '';
        if (prePlainText) {
          const match = prePlainText.match(/\[(.*?)\]\s*(.*?):\s*$/);
          if (match) {
            time = match[1];
            sender = isOut ? 'You' : match[2];
          } else {
            time = prePlainText.trim();
          }
        }

        list.push({ sender, text, time, outgoing: isOut });
      }

      return { title, messages: list.slice(-max) };
    }, limit);

    return {
      contact: result.title || contactName,
      count: result.messages.length,
      messages: result.messages,
    };
  }

  // ─── Send Message ──────────────────────────────────────────
  async sendMessage(contactName, message) {
    const page = await this._ensureReady();

    const chatItem = page.locator('#pane-side [role="listitem"]').filter({ hasText: new RegExp(contactName, 'i') }).first();
    if (await chatItem.count() > 0) {
      await chatItem.click({ force: true });
    } else {
      const searchBox = page.locator('div[contenteditable="true"][data-tab="3"], [aria-label*="Search"], [data-testid="chat-list-search"]').first();
      if (await searchBox.count() > 0) {
        await searchBox.fill(contactName);
        await page.waitForTimeout(1500);
        await page.keyboard.press('Enter');
      } else {
        throw new Error(`Chat for '${contactName}' not found.`);
      }
    }

    await page.waitForSelector('#main', { timeout: 15000 });
    await page.waitForTimeout(1000);

    // Dismiss modal only if a dialog is actually open
    const dialog = page.locator('div[role="dialog"]');
    if (await dialog.count() > 0) {
      const modalClose = dialog.locator('button, [aria-label*="Close"]').first();
      if (await modalClose.count() > 0) {
        await modalClose.click({ force: true }).catch(() => {});
      } else {
        await page.keyboard.press('Escape');
      }
      await page.waitForTimeout(500);
    }

    const composer = page.locator('footer div[contenteditable="true"], [data-testid="conversation-compose-box-input"]').first();
    await composer.waitFor({ state: 'attached', timeout: 15000 });
    await composer.click({ force: true });
    await page.keyboard.insertText(message);
    await page.waitForTimeout(500);

    const sendBtn = page.locator('#main footer [data-testid="send"], #main footer button[aria-label="Send"]').first();
    if (await sendBtn.count() > 0) {
      await sendBtn.click({ force: true });
    } else {
      await page.keyboard.press('Enter');
    }

    await page.waitForTimeout(2000);
    return { ok: true, recipient: contactName, message };
  }
}
