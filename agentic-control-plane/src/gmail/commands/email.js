// Gmail CLI Command Handlers

import pc from 'picocolors';
import { GmailClient } from '../client.js';
import { outputJSON } from '../../formatter.js';

export function registerGmailCommands(gmailCmd) {
  // 1. Login / Authenticate
  gmailCmd
    .command('login')
    .aliases(['auth', 'signin'])
    .description('Authenticate Gmail in visible browser window or verify existing session')
    .option('-f, --force', 'Force launch visible browser window to re-authenticate or switch accounts', false)
    .action(async (cmdOpts) => {
      const parentOpts = gmailCmd.parent.opts();
      const client = new GmailClient({
        profile: parentOpts.profile === 'default' ? 'google' : parentOpts.profile,
        attach: parentOpts.attach,
        port: parentOpts.port,
      });

      try {
        console.log(pc.bold(pc.bgBlue(pc.white(' ✉️  Checking Gmail Authentication... '))) + '\n');
        const res = await client.login({ force: cmdOpts.force });

        if (parentOpts.json) {
          outputJSON(res);
        } else {
          if (res.alreadyAuthenticated) {
            console.log(pc.bold(pc.green(`✓ Already authenticated to Gmail as: ${pc.bold(pc.white(res.email))}`)));
            if (res.unreadCount !== undefined) {
              console.log(pc.cyan(`📬 Unread inbox messages: ${res.unreadCount}`));
            }
            console.log(pc.dim(`Profile: ${res.profile} (~/.v8_cli/profiles/${res.profile})`));
            console.log(pc.dim(`Use 'cb gmail login --force' if you want to switch Google accounts.\n`));
          } else if (res.ok) {
            console.log(pc.bold(pc.green(`✓ Successfully authenticated to Gmail!`)));
            console.log(pc.cyan(`Account: ${res.email}`));
            console.log(pc.dim(`Session cookies saved permanently to profile '${res.profile}'.\n`));
          } else {
            console.log(pc.red(`Authentication could not be confirmed. URL: ${res.url || 'N/A'}`));
          }
        }
      } catch (err) {
        if (parentOpts.json) outputJSON({ ok: false, error: err.message });
        else console.error(pc.red(`Gmail login error: ${err.message}`));
      } finally {
        await client.close();
      }
    });

  // 2. Account Status / WhoAmI
  gmailCmd
    .command('status')
    .aliases(['whoami', 'me'])
    .description('Check active Gmail connection, account identity, and unread counts')
    .action(async () => {
      const parentOpts = gmailCmd.parent.opts();
      const client = new GmailClient({
        profile: parentOpts.profile === 'default' ? 'google' : parentOpts.profile,
        attach: parentOpts.attach,
        port: parentOpts.port,
      });

      try {
        const status = await client.getStatus();
        if (parentOpts.json) {
          outputJSON(status);
        } else {
          console.log('\n' + pc.bold(pc.bgBlue(pc.white(' ✉️  Gmail Account Status '))) + '\n');
          if (!status.authenticated) {
            console.log(pc.yellow('⚠️  Not currently logged in to Gmail.'));
            console.log(pc.dim("Run 'cb gmail login' to authenticate.\n"));
            return;
          }

          console.log(`  👤 Account:      ${pc.bold(pc.green(status.email))}`);
          console.log(`  📬 Unread Count:  ${pc.bold(pc.yellow(String(status.unreadCount)))}`);
          console.log(`  📁 Profile:       ${pc.cyan(status.profile)}`);
          console.log(`  🌐 Status:        ${pc.bold(pc.green('Authenticated & Ready'))}\n`);
        }
      } catch (err) {
        if (parentOpts.json) outputJSON({ ok: false, error: err.message });
        else console.error(pc.red(`Status check error: ${err.message}`));
      } finally {
        await client.close();
      }
    });

  // 3. List Emails (Inbox / Search / Unread)
  gmailCmd
    .command('list')
    .aliases(['inbox', 'ls'])
    .description('List recent emails from Gmail inbox or search query')
    .option('-l, --limit <number>', 'Number of emails to fetch', 10)
    .option('-u, --unread', 'Show unread emails only', false)
    .option('-q, --query <search>', 'Search query (e.g. "is:unread", "from:github", "label:important")', '')
    .action(async (cmdOpts) => {
      const parentOpts = gmailCmd.parent.opts();
      const client = new GmailClient({
        profile: parentOpts.profile === 'default' ? 'google' : parentOpts.profile,
        attach: parentOpts.attach,
        port: parentOpts.port,
      });

      try {
        const emails = await client.listEmails({
          limit: parseInt(cmdOpts.limit, 10),
          unreadOnly: cmdOpts.unread,
          query: cmdOpts.query,
        });

        if (parentOpts.json) {
          outputJSON({ ok: true, count: emails.length, emails });
        } else {
          const filterDesc = cmdOpts.query
            ? `Query: "${cmdOpts.query}"`
            : cmdOpts.unread
            ? 'Unread Only'
            : 'Inbox';
          console.log('\n' + pc.bold(pc.bgBlue(pc.white(` ✉️  Gmail — ${filterDesc} `))) + '\n');

          if (emails.length === 0) {
            console.log(pc.dim('No emails found.'));
            return;
          }

          emails.forEach((e) => {
            const unreadTag = e.isUnread ? pc.bold(pc.yellow(' [UNREAD]')) : '';
            const senderCol = pc.bold(pc.cyan(e.sender || 'Unknown'));
            const dateCol = pc.dim(`(${e.date})`);

            console.log(`  ${pc.bold(pc.green(`[#${e.index}]`))} ${senderCol} ${dateCol}${unreadTag}`);
            console.log(`      ${pc.bold(pc.white(e.subject))}`);
            if (e.snippet) {
              console.log(`      ${pc.dim(e.snippet.slice(0, 110) + (e.snippet.length > 110 ? '...' : ''))}`);
            }
            console.log('');
          });

          console.log(pc.dim(`Tip: Read any email above using 'cb gmail read <number>'\n`));
        }
      } catch (err) {
        if (parentOpts.json) outputJSON({ ok: false, error: err.message });
        else console.error(pc.red(`List emails error: ${err.message}`));
      } finally {
        await client.close();
      }
    });

  // 4. Read Email Thread
  gmailCmd
    .command('read <target>')
    .aliases(['view', 'open', 'thread'])
    .description('Read full email thread by inbox index number (#1, #2) or search keyword')
    .action(async (target) => {
      const parentOpts = gmailCmd.parent.opts();
      const client = new GmailClient({
        profile: parentOpts.profile === 'default' ? 'google' : parentOpts.profile,
        attach: parentOpts.attach,
        port: parentOpts.port,
      });

      try {
        console.log(pc.cyan(`Retrieving email "${target}"...`));
        const email = await client.readEmail(target);

        if (parentOpts.json) {
          outputJSON(email);
        } else {
          console.log('\n' + pc.bold(pc.bgBlue(pc.white(' ✉️  Gmail Message View '))) + '\n');
          console.log(`  ${pc.bold('Subject:')}   ${pc.bold(pc.white(email.subject))}`);
          console.log(`  ${pc.bold('From:')}      ${pc.cyan(email.sender)}`);
          if (email.recipient) console.log(`  ${pc.bold('To:')}        ${pc.dim(email.recipient)}`);
          if (email.date) console.log(`  ${pc.bold('Date:')}      ${pc.dim(email.date)}`);
          console.log(pc.dim('─'.repeat(70)));
          console.log('\n' + email.body + '\n');
          console.log(pc.dim('─'.repeat(70)) + '\n');
        }
      } catch (err) {
        if (parentOpts.json) outputJSON({ ok: false, error: err.message });
        else console.error(pc.red(`Read email error: ${err.message}`));
      } finally {
        await client.close();
      }
    });

  // 5. Send Email
  gmailCmd
    .command('send <recipient> <subject> <body>')
    .aliases(['compose', 'dispatch'])
    .description('Compose and dispatch an email via Gmail')
    .action(async (recipient, subject, body) => {
      const parentOpts = gmailCmd.parent.opts();
      const client = new GmailClient({
        profile: parentOpts.profile === 'default' ? 'google' : parentOpts.profile,
        attach: parentOpts.attach,
        port: parentOpts.port,
      });

      try {
        console.log(pc.cyan(`\nComposing and sending email to "${recipient}"...`));
        const res = await client.sendEmail(recipient, subject, body);

        if (parentOpts.json) {
          outputJSON(res);
        } else {
          console.log(pc.bold(pc.green(`\n✓ Email dispatched successfully to ${recipient}!`)));
          console.log(`  ${pc.bold('Subject:')} ${subject}`);
          console.log(`  ${pc.dim(`Body preview: "${body.slice(0, 80)}..."`)}\n`);
        }
      } catch (err) {
        if (parentOpts.json) outputJSON({ ok: false, error: err.message });
        else console.error(pc.red(`Send email error: ${err.message}`));
      } finally {
        await client.close();
      }
    });
}
