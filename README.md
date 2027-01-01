# Family Room

A private family chat app. The UI is a static PWA; messages travel through a Telegram bot, and a Cloudflare Worker keeps the shared history, handles member approval and sends web push.

## What is in here

| File | What it is |
| --- | --- |
| `index.html` | App shell |
| `app.js` | All app logic (sending, history, approval, push) |
| `styles.css` | Styles |
| `manifest.json`, `sw.js`, icons | Installable PWA pieces |

No build step. Open `index.html` or serve the folder.

## Setup on a device

1. Create a bot with BotFather in Telegram, then send `/setprivacy`, pick the bot, choose **Disable** (so it sees every group message, not just commands).
2. Create the family group and add the bot to it.
3. Open the app, then enter: the bot token, the worker URL, your name, and optionally a photo.
4. The family admin gets a Telegram DM with the name and a photo and taps **Accept**. The device is let in.

The bot token is stored only in the browser's IndexedDB on that device. It is never in this repo and never in the source.

## Server side

The worker lives in `worker/` in the private deploy repo: it polls Telegram once a minute, writes a message diary to Workers KV, sends the admin approval DMs, and fans out web push.
