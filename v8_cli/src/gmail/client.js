/**
 * Gmail Client — Autonomous & Policy-Aware Control Plane
 *
 * Architecture:
 * - Persistent browser profile (~/.v8_cli/profiles/google) shares auth with Google Chat.
 * - Supports native Chrome CDP attach (--attach, port 9222).
 * - Fast headless operations for reading inbox, querying emails, viewing threads, and sending emails.
 * - Interactive headed login workflow with auto-detection of existing session.
 */

import { chromium } from 'playwright';
import { invalidateSession } from '../session.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import pc from 'picocolors';
import readline from 'readline';

const PROFILE = 'google';
const BASE_DIR = path.join(os.homedir(), '.v8_cli');
const GMAIL_HOME = 'https://mail.google.com/mail/u/0/';
const GMAIL_INBOX = 'https://mail.google.com/mail/u/0/#inbox';

export class GmailClient {
  constructor(options = {}) {
    this.profileName = options.profile || PROFILE;
    this.attachCDP = options.attach || false;
    this.port = options.port || 9222;
    this.headless = options.headless !== undefined ? options.headless : true;
    this._browser = null;
    this._context = null;
  }

  // ─── Browser Context Initialization ────────────────────────
  async _getContext(forceHeaded = false) {
    if (this._context) return this._context;

    const profileDir = path.join(BASE_DIR, 'profiles', this.profileName);
    fs.mkdirSync(profileDir, { recursive: true });

    // Clean stale lock files if any
    for (const file of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      const p = path.join(profileDir, file);
      if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch {}
    }

    // Try CDP attach if requested or available
    if (this.attachCDP) {
      try {
        this._browser = await chromium.connectOverCDP(
          `http://127.0.0.1:${this.port}`,
          { timeout: 1500 }
        );
        const contexts = this._browser.contexts();
        this._context = contexts[0] || await this._browser.newContext();
        return this._context;
      } catch (err) {
        if (this.attachCDP) {
          throw new Error(`Failed to attach to Chrome on port ${this.port}: ${err.message}`);
        }
      }
    }

    // Launch persistent context
    this._browser = await chromium.launchPersistentContext(profileDir, {
      headless: forceHeaded ? false : this.headless,
      channel: fs.existsSync('/Applications/Google Chrome.app') ? 'chrome' : undefined,
      viewport: { width: 1280, height: 800 },
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-infobars',
        '--lang=en-US,en',
      ],
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });

    this._context = this._browser;
    return this._context;
  }

  async _getPage(forceHeaded = false) {
    const ctx = await this._getContext(forceHeaded);
    const pages = ctx.pages?.() || [];
    return pages.length > 0 ? pages[0] : await ctx.newPage();
  }

  // ─── Login & Session Authentication ────────────────────────
  /**
   * Check if the user is already authenticated or launch headed browser to authenticate.
   */
  async login(options = {}) {
    const force = options.force || false;

    // Check if current profile is already logged in
    if (!force) {
      const status = await this.getStatus().catch(() => null);
      if (status && status.authenticated) {
        return {
          ok: true,
          alreadyAuthenticated: true,
          email: status.email,
          unreadCount: status.unreadCount,
          profile: this.profileName,
        };
      }
    }

    // Close any existing headless instance before launching headed
    await this.close();

    console.log(pc.bold(pc.bgBlue(pc.white(' ✉️  Gmail Interactive Login Session '))) + '\n');
    console.log(pc.cyan(`Profile: ${this.profileName}`));
    console.log(pc.dim('Opening visible Chrome window. Log in to your Google Account...'));

    const ctx = await this._getContext(true);
    const page = await this._getPage(true);

    try {
      await page.goto(GMAIL_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch {}

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise((resolve) => rl.question(pc.bold(pc.yellow('\nPress Enter in this terminal after you finish login in the browser window... ')), resolve));
    rl.close();

    // Verify session
    await page.waitForTimeout(2000);
    const title = await page.title();
    const url = page.url();

    let email = '';
    const emailMatch = title.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    if (emailMatch) email = emailMatch[1];

    invalidateSession(this.profileName);
    await ctx.close();
    this._browser = null;
    this._context = null;

    const ok = url.includes('mail.google.com') && !url.includes('signin') && !url.includes('ServiceLogin');
    return {
      ok,
      email: email || 'Logged-in Google Account',
      profile: this.profileName,
      title,
    };
  }

  // ─── Check Authentication & Account Status ──────────────────
  async getStatus() {
    const page = await this._getPage();
    await page.goto(GMAIL_INBOX, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForSelector('table.F, tr.zA, div[role="main"], input[name="identifier"]', { timeout: 15000 }).catch(() => {});

    const url = page.url();
    if (url.includes('accounts.google.com') || url.includes('signin') || url.includes('ServiceLogin')) {
      return { authenticated: false, url };
    }

    const title = await page.title();
    let email = '';
    const emailMatch = title.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    if (emailMatch) {
      email = emailMatch[1];
    } else {
      email = await page.evaluate(() => {
        const accEl = document.querySelector('header a[aria-label*="Google Account"], header div[aria-label*="Google Account"]');
        if (accEl) {
          const label = accEl.getAttribute('aria-label') || '';
          const m = label.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
          if (m) return m[1];
        }
        return '';
      });
    }

    let unreadCount = 0;
    const unreadMatch = title.match(/Inbox\s*\(([0-9,]+)\)/i);
    if (unreadMatch) {
      unreadCount = parseInt(unreadMatch[1].replace(/,/g, ''), 10);
    }

    return {
      authenticated: true,
      email: email || 'Active Google Account',
      unreadCount,
      title,
      profile: this.profileName,
    };
  }

  // ─── List Emails (Inbox / Search / Unread) ──────────────────
  async listEmails(options = {}) {
    const limit = options.limit || 10;
    const unreadOnly = options.unreadOnly || false;
    const query = options.query || '';

    const page = await this._getPage();
    await page.goto(GMAIL_INBOX, { waitUntil: 'domcontentloaded', timeout: 25000 });

    if (query || unreadOnly) {
      const q = query || 'is:unread';
      const input = await page.waitForSelector('input[aria-label*="Search"], input[name="q"]', { timeout: 15000 }).catch(() => null);
      if (input) {
        await input.click();
        await input.fill(q);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(2500);
      }
    } else {
      await page.waitForTimeout(1000);
    }

    await page.waitForSelector('tr.zA, div[role="main"], div.Cp', { timeout: 15000 }).catch(() => {});
    const emails = await page.evaluate((max) => {
      const rows = Array.from(document.querySelectorAll('tr.zA')).slice(0, max);
      return rows.map((r, idx) => {
        const isUnread = r.classList.contains('zE');
        const senderEl = r.querySelector('.yX .yW span, .zF, .bA4');
        const sender = senderEl?.innerText?.trim() || senderEl?.getAttribute('name') || '';

        const subjectEl = r.querySelector('.y6 .bog, .bqe');
        const subject = subjectEl?.innerText?.trim() || '(No Subject)';

        const snippetEl = r.querySelector('.y2');
        let snippet = snippetEl?.innerText?.trim() || '';
        snippet = snippet.replace(/^[-–—\s]+/, '').trim();

        const dateEl = r.querySelector('.xW span, .xW');
        const date = dateEl?.innerText?.trim() || dateEl?.getAttribute('title') || '';

        const threadId = r.getAttribute('data-legacy-thread-id') || r.id || `msg_${idx + 1}`;

        return {
          index: idx + 1,
          id: threadId,
          isUnread,
          sender,
          subject,
          snippet,
          date,
        };
      });
    }, limit);

    return emails;
  }

  // ─── Read Email Thread ─────────────────────────────────────
  async readEmail(target) {
    const page = await this._getPage();
    const isIndex = !isNaN(parseInt(target, 10)) && String(parseInt(target, 10)) === String(target).trim();

    if (isIndex) {
      const targetIndex = parseInt(target, 10);
      const rows = await page.$$('tr.zA');
      if (rows.length < targetIndex || targetIndex <= 0) {
        await page.goto(GMAIL_INBOX, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page.waitForSelector('tr.zA', { timeout: 15000 });
      }

      const availableRows = await page.$$('tr.zA');
      if (availableRows.length < targetIndex || targetIndex <= 0) {
        throw new Error(`Email index #${targetIndex} not found. There are only ${availableRows.length} emails available.`);
      }

      await availableRows[targetIndex - 1].click();
    } else {
      const currUrl = page.url();
      if (!currUrl.includes('mail.google.com/mail')) {
        await page.goto(GMAIL_INBOX, { waitUntil: 'domcontentloaded', timeout: 25000 });
      }
      await page.waitForSelector('form[role="search"] input[name="q"], input[aria-label*="Search"]', { timeout: 15000 }).catch(() => {});
      const searchInput = await page.$('form[role="search"] input[name="q"], input[aria-label*="Search"]');
      if (searchInput) {
        await searchInput.click();
        await searchInput.fill(target);
        const submitBtn = await page.$('form[role="search"] button[type="submit"], button[aria-label*="Search mail"]');
        if (submitBtn) await submitBtn.click();
        else await page.keyboard.press('Enter');
        await page.waitForTimeout(3000);
      }
      await page.waitForSelector('tr.zA', { timeout: 15000 }).catch(() => {});
      const rows = await page.$$('tr.zA');
      let matchRow = null;
      for (const r of rows) {
        const text = (await r.innerText() || '').toLowerCase();
        if (text.includes(target.toLowerCase())) {
          matchRow = r;
          break;
        }
      }
      const targetRow = matchRow || rows[0];
      if (!targetRow) {
        throw new Error(`No email found matching query: "${target}"`);
      }
      await targetRow.click();
    }

    // Wait for thread container & body elements
    await page.waitForSelector('h2.hP, .ha h2, div[role="main"]', { timeout: 12000 }).catch(() => {});
    await page.waitForSelector('.ii.gt, .a3s', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const emailDetails = await page.evaluate(() => {
      const subject = document.querySelector('h2.hP, .ha h2')?.innerText?.trim() || '';
      const senderName = document.querySelector('span.gD')?.innerText?.trim() || '';
      const senderEmail = document.querySelector('span.gD')?.getAttribute('email') || document.querySelector('span[email]')?.getAttribute('email') || '';
      
      const dateEl = document.querySelector('span.g3') || document.querySelector('.gH span');
      const date = dateEl?.getAttribute('title') || dateEl?.innerText?.trim() || '';
      
      const recipient = document.querySelector('.hb span[email], .g2')?.innerText?.trim() || '';

      // Extract message body text - find visible message containers
      const bodyContainers = Array.from(document.querySelectorAll('.ii.gt, .a3s'));
      const validBodies = bodyContainers
        .map(b => (b.innerText || '').trim())
        .filter(t => t.length > 5);

      let body = validBodies[0] || '';

      return {
        subject,
        sender: senderName ? `${senderName} <${senderEmail}>` : senderEmail || 'Unknown Sender',
        recipient,
        date,
        body,
      };
    });
    return {
      ok: true,
      ...emailDetails,
    };
  }

  // ─── Compose and Send Email ────────────────────────────────
  async sendEmail(to, subject, body) {
    if (!to || !to.includes('@')) {
      throw new Error(`Invalid recipient email address: "${to}"`);
    }

    const page = await this._getPage();
    const currUrl = page.url();
    if (!currUrl.includes('mail.google.com')) {
      await page.goto(GMAIL_INBOX, { waitUntil: 'domcontentloaded', timeout: 25000 });
    }

    const composeBtn = await page.waitForSelector('div[gh="cm"], div[role="button"]:has-text("Compose")', { timeout: 15000 });
    await composeBtn.click();

    await page.waitForSelector('input[name="subjectbox"], div[role="textbox"][aria-label*="Message Body"]', { timeout: 10000 });
    await page.waitForTimeout(600);

    // 1. Fill Recipient
    const toInput = await page.waitForSelector(
      'input[role="combobox"], input.agP, textarea[name="to"], input[peoplekit-id]',
      { timeout: 8000 }
    );
    await toInput.click();
    await toInput.fill(to);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);

    // 2. Fill Subject
    const subjectInput = await page.waitForSelector('input[name="subjectbox"]', { timeout: 5000 });
    await subjectInput.click();
    await subjectInput.fill(subject || '');
    await page.waitForTimeout(300);

    // 3. Fill Body
    const bodyInput = await page.waitForSelector(
      'div[role="textbox"][aria-label*="Message Body"], div[role="textbox"][g_editable="true"]',
      { timeout: 5000 }
    );
    await bodyInput.click();
    await bodyInput.fill(body || '');
    await page.waitForTimeout(500);

    // 4. Click Send
    const sendBtn = await page.$(
      'div[role="button"][data-tooltip*="Send"], div[role="button"][aria-label*="Send"], .T-I.J-J5-Ji.aoO.v7.T-I-atl.L3'
    );
    if (sendBtn) {
      await sendBtn.click();
    } else {
      await page.keyboard.press('Meta+Enter');
    }

    await page.waitForSelector('span.bAq, div[role="alert"], [aria-live="assertive"]', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1000);

    return {
      ok: true,
      recipient: to,
      subject: subject || '(No Subject)',
      snippet: (body || '').slice(0, 100),
    };
  }

  // ─── Cleanup ───────────────────────────────────────────────
  async close() {
    if (this._browser) {
      try { await this._browser.close(); } catch {}
      this._browser = null;
      this._context = null;
    }
  }
}
