# hourss

**The last 24 hours. Then you're done.** · [hourss.app](https://hourss.app)

HouRSS is an RSS reader you can finish. Every hour it fetches your sources, files every new article into one of *your* sections (say *Iran*, *AI research*, *Munich*), and translates the sources you want to read in another language. It keeps only the last 24 hours, so once you've gone through your sections, you're done for the day.

Unlike other readers, and unlike every social feed, it's deliberately simple: no recommendations, streaks, notifications or unread counters, nothing designed to keep you scrolling. It's built around the reader, to make reading the news as little engaging as possible: you come, you read, you leave.

Anyone can sign up (email + password, or Google). Each account has its own sources, sections and read state, and they stay private: nobody browses them, nothing is sold or shared. It runs serverless on AWS (Lambda, DynamoDB, Cognito) for a few dollars a month, or locally with `npm start` as a single user without login.

<p>
  <img src="docs/screenshots/phone-light.png" width="250" alt="A section on a phone, light theme">
  <img src="docs/screenshots/phone-dark.png" width="250" alt="A section on a phone, dark theme, with a translated Persian headline">
  <img src="docs/screenshots/phone-article.png" width="250" alt="An article machine-translated from Persian, with an Original toggle">
</p>
<img src="docs/screenshots/desktop-dark.png" width="770" alt="Desktop layout, dark theme">
<img src="docs/screenshots/landing.png" width="770" alt="The signed-out landing page with the sign-in card">

## Features

**Reading**
- **Only the last 24 hours, newest first.** No archive and no cap: each section opens with its newest 40 articles, and older ones load from the server as you scroll.
- **Your sections.** The sheet has two tabs, *Sections* (the pages you swipe between, with today's article count each) and *Sources* (where articles come from). Name sections and add a few words each, or tap one of ten ready-made ones. Each article lands in the one section it fits best, by topic rather than by outlet.
- **Your language, per source.** When you add a source you choose what to read it in: as published, English, Deutsch, فارسی, Français and a dozen more. *Automatic* picks your language when the feed is in another one. Every translated article has an **Original** button.
- **Read state.** Articles you opened or scrolled past can be dimmed, hidden or shown (the "Read:" pill), synced across your devices.
- **Made for reading:** a clean reader view, right-to-left text, light and dark themes, swipe between sections, installable as an app (PWA). No refresh button, bounce or pull-to-refresh: the hourly refresh keeps it current, and the app checks for news when you open it or come back to it.

**Sources**
- Paste a feed link, import an OPML file (export works too), or browse about 60 suggested sources in five topics (`public/suggested.json`).
- Every link out to a source carries `utm_source=hourss.app`, so publishers can see where readers come from.

**Accounts and running it**
- Sign up with email (confirmed by a code) or Google; reset a forgotten password; optionally limit who may join (`ALLOWED_EMAILS`).
- **Admin panel** for `ADMIN_EMAILS`: a shield icon opens accounts, weekly actives, each account's sources and last visit, the OpenAI cost per account, and the AWS cost of the stack by service (Cost Explorer, by the `aws:cloudformation:stack-name` cost allocation tag).
- **Private by default:** your sources, sections and reading history are never browsed (the admin view shows only counts), sold or shared. Everything needs an account, sessions are signed cookies, and Cognito tokens and the OpenAI key never reach the browser. Data stays in the EU (AWS Frankfurt).
- **Your data, your call (GDPR):** *Privacy & your data* in the app shows what's stored, lets you switch Analytics on or off, **download all your data** as a file, and **delete your account** with everything in it. See `public/privacy.html`.
- **Verifiable:** the footer names the exact commit the live site runs, linked to its source, built and deployed in public by GitHub Actions.
- **Analytics only with consent:** with `GA_MEASUREMENT_ID` set, Google Analytics loads only after a visitor agrees. See `public/privacy.html`.

## How it works

- **Every hour**, a scheduled Lambda fetches every source anyone follows, stores the new articles and processes them once for everybody:
  - **Embedding** (`text-embedding-3-small`, 256 dimensions) for sorting into sections.
  - **Headline translation** into each language someone reads that source in.
- **Sections are embeddings too:** a section's description plus about a dozen example headlines the AI writes for it when you create or edit it. An article goes to your nearest section. Sorting is arithmetic, so it costs no AI call per user or per visit, and new users or edited sections never re-process anything.
- **A source's id comes from its URL**, so two readers of the same feed share its stored articles, embeddings and translations.
- **Article bodies are not stored.** They come from the feed when you open an article; translations of them are cached for 24 hours.
- **Visits are light:** the web Lambda re-reads the stored articles only when a version stamp says they changed, and fetches only sources with nothing stored yet (e.g. one you just added).
- **OpenAI is only charged for new work:** an hour without new articles makes no AI calls.

What's stored (DynamoDB, or JSON files locally):

| Data | Kept |
|---|---|
| Your sources and sections, account info (email, last visit, counts) | until you change them or delete your account |
| Articles of the last 24 hours: headline, summary, image, embedding, translated headlines | 24 hours after publishing |
| Translated article bodies; your seen/read ids | 24 hours |
| OpenAI token counts, in total and per account | 40 days |

## Run it locally

Requires Node.js 22 or newer.

```sh
git clone https://github.com/shervn/rss-viewer.git && cd rss-viewer
cp .env.example .env      # add your OPENAI_API_KEY (without it, everything shows in one list, untranslated)
npm install
npm start                 # http://localhost:8787
```

Without `COGNITO_USER_POOL_ID`, it runs as one local user without login, and stores data as JSON files in `data/`. A timer does the hourly refresh.

## Deploy to AWS

GitHub Actions deploys on every push to `main`: one CloudFormation stack with Lambda, API Gateway, DynamoDB, Cognito and an hourly schedule, optionally on your own domain. GitHub signs in to AWS with OIDC, so no AWS keys are stored. Step by step: **[DEPLOY.md](DEPLOY.md)**.

## Configuration

Locally in `.env`; for the deploy, as GitHub repository secrets (see [DEPLOY.md](DEPLOY.md)).

| Variable | Default | |
|---|---|---|
| `OPENAI_API_KEY` | none | Enables sections and translation. |
| `OPENAI_MODEL` | newest `gpt-*-nano` | Chat model for translation. |
| `OPENAI_EMBED_MODEL` | `text-embedding-3-small` | Embedding model for sections. |
| `OPENAI_ADMIN_KEY` | none | Optional `sk-admin-…` key: admins see the real billed OpenAI amount instead of an estimate. |
| `OPENAI_PRICE` | built-in | Price per 1M tokens as `input,cached,output`, for the estimate, if your model isn't known. |
| `NATIVE_LANGUAGES` | `en` | Languages readers read, as ISO codes (e.g. `en,de`). The first is the default for sources in other languages. |
| `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_DOMAIN` | none | Accounts. Set by the deploy; empty locally = one user, no login. |
| `GOOGLE_LOGIN` | `false` | Show "Continue with Google". |
| `SESSION_SECRET` | none | Signs session cookies (32+ characters). Required with Cognito. |
| `ALLOWED_EMAILS` | anyone | Comma-separated emails and/or `@domains` that may use the app. |
| `ADMIN_EMAILS` | none | Who gets the admin panel. |
| `GA_MEASUREMENT_ID` | none | Google Analytics 4 id (`G-…`), loaded only after consent. |
| `PORT`, `DATA_DIR` | `8787`, `./data` | Local server only. |

## Project layout

| Path | |
|---|---|
| `lib/app.js` | All app logic: feeds, embeddings and sections, translation, sources, data export and deletion, admin. Platform-neutral: plain request in, plain response out. |
| `lib/auth.js` | Accounts: Cognito email/password and Google (OAuth + PKCE), signed session cookies. |
| `lib/storage-dynamo.js`, `lib/storage-file.js` | The same storage interface on DynamoDB (AWS) or JSON files (local). |
| `server.js`, `lambda.js` | Entry points: `node:http` locally (with an hourly timer); AWS Lambda (`handler` for the API, `hourly` for the schedule). |
| `public/` | The web app (vanilla JS, no build step): landing page, reader, suggested sources, privacy page, service worker. |
| `template.yaml` | The AWS stack (SAM). |
| `aws/` | One-time stacks: the GitHub deploy role, and the us-east-1 certificate for the sign-in domain. |
| `.github/workflows/deploy.yml`, `scripts/build-lambda.mjs` | The deploy and the Lambda packaging. |

## Good to know

- **Feeds decide what you see.** Many news sites publish only a headline and a teaser; the reader shows that, plus a link to the full article.
- **Some sites block cloud servers.** Sources that can't be reached are marked red in the Sources sheet.
- **Favicons come from Google's favicon service**, which sees the domains of your sources.
- **Fonts:** Lato and Vazirmatn from Google Fonts; Onest is bundled (`public/fonts/`). All under the SIL Open Font License.

## Credits

The look follows [shervn.com](https://shervn.com): its colour tokens, pastel chips, asterisk and light/dark themes.

## License

[MIT](LICENSE) © 2026 Shervin Dehghani. The bundled Onest font has its own licence, the SIL Open Font License ([public/fonts/Onest-OFL.txt](public/fonts/Onest-OFL.txt)).
