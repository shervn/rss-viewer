# HouRSS

**The last 24 hours. Then you're done.** · [hourss.app](https://hourss.app)

HouRSS is an RSS reader you can finish. Every hour it fetches your sources, files each new article into one of *your* sections (say *Iran*, *AI research*, *Munich*), and translates the sources you want in English. It keeps only the last 24 hours, so when you've swiped through your sections, you're done for the day.

Anyone can sign up (email + password, or Google). Each account has its own sources, sections, read state and 👍/👎. It runs on AWS (Lambda + DynamoDB + Cognito) for cents a month, or locally with `npm start` (one user, no login).

<p>
  <img src="docs/screenshots/phone-dark.png" width="250" alt="Category view in dark mode, with Persian headlines">
  <img src="docs/screenshots/phone-light.png" width="250" alt="Category view in light mode">
  <img src="docs/screenshots/phone-article.png" width="250" alt="Article view with machine translation">
</p>
<img src="docs/screenshots/desktop-dark.png" width="770" alt="Desktop layout in dark mode">

## Features

- **Refreshed every hour, for everyone.** A scheduled Lambda fetches every source anyone follows, stores new articles, embeds them and translates headlines, whether or not anybody visits. Opening the app shows what's ready; it still checks for news on top.
- **Sections by embedding.** Every article is embedded once (`text-embedding-3-small`, 256 dimensions), for everybody. Each section is embedded too: its description plus a dozen example headlines the AI writes for it when you create or edit it. An article goes to your nearest section. So sorting costs no AI call per user, and new users or edited sections never re-process anything. There's no "Other": an article that fits none well goes to the closest section.
- **Accounts.** Sign up with email (confirmed by a code) or Google, reset a forgotten password, and limit who may join with `ALLOWED_EMAILS`.
- **A front page that explains itself.** Signed out, you get a landing page: what HouRSS is, why, how it works, and the sign-in card.
- **Sections you can understand.** The Sources sheet explains what sections are and offers ten ready-made ones with good descriptions (World politics, Tech & startups, AI & research, …), one tap each.
- **Read state at a glance.** A labelled pill (Read: dimmed / hidden / shown) instead of a bare eye icon.
- **Links say where they came from.** Every link out to a source carries `utm_source=hourss.app&utm_medium=rss&utm_campaign=hourss`.
- **Suggested sources.** About 60 hand-picked feeds in five topics (world news, Iran, tech & startups, AI & research, Germany & Munich), one tap each. Edit `public/suggested.json` to change them.
- **Admin panel.** Admins (`ADMIN_EMAILS`) get a shield icon in the header that opens their own panel: accounts, weekly actives, every account's sources, last visit and the OpenAI cost its visits caused.
- **The shervn.com asterisk** as the logo and app icon (`public/icon.svg`).
- **Swipe between sections.** On a phone you swipe left and right; on desktop you use ← / → or click a tab. The active tab is a pastel chip that slides along.
- **Only what's recent, newest first.** Articles from the last 24 hours, with no cap on how many. Each section opens with its newest 40; older ones load from the server as you scroll. Older articles are dropped, not archived.
- **Your language, per source.** When you add a source you choose what to read it in: as published, or English, Deutsch, فارسی, Français and a dozen more (Automatic picks your language when the feed is in another one). Headlines are translated once per article and language, shared by everyone; article bodies when you open them. Every translated article has an **Original** button.
- **Cost you can see.** Admins see the OpenAI cost of the last 30 days, in total and per user. With `OPENAI_ADMIN_KEY` the total is the real billed amount; otherwise it's an estimate from counted tokens.
- **Seen and read tracking.** Articles you've scrolled past or opened can be dimmed or hidden, and this syncs across your devices.
- **👍 / 👎 reactions.** Per user and post, kept permanently in their own table; tap again to undo. One full copy of each post (body and embedding included) is kept with them, for recommendations later.
- **OPML import and export.** Import adds the feeds (folders are ignored, since the AI does the sorting), and each feed's declared language decides whether it gets translated.
- **Made for reading:**
  - a reader view with cleaned-up article HTML,
  - right-to-left text support (e.g. Persian),
  - light and dark themes,
  - no refresh button, bounce or pull-to-refresh: the hourly refresh keeps it current, and the app checks for news whenever you open it or come back to it,
  - installable as an app (PWA) with an offline app shell.
- **Analytics only with consent.** With `GA_MEASUREMENT_ID` set, Google Analytics loads only after a visitor agrees in the banner. See `public/privacy.html`.
- **Private by default.** Everything needs an account. Sessions are signed cookies; Cognito tokens and your OpenAI key never reach the browser. Feed links can only point to public addresses. Only admins see the OpenAI cost.

## Quick start (local)

Requires Node.js 22 or newer.

```sh
git clone https://github.com/shervn/rss-viewer.git && cd rss-viewer
cp .env.example .env      # add your OPENAI_API_KEY (optional: only needed for translation)
npm install
npm start                 # http://localhost:8787
```

Open the app, tap the sliders icon (**Sources**), and add feeds or import an OPML file from your current reader. Locally, data is stored as JSON files in `data/`.

## Deploy your own (AWS, from GitHub)

Fork the repo. Then create a deploy role once, add a few repository secrets, and push. GitHub Actions deploys to Lambda, API Gateway and DynamoDB, optionally on your own domain through Route 53. No AWS access keys are stored anywhere, because GitHub signs in to AWS with OIDC.

The step-by-step guide is in **[DEPLOY.md](DEPLOY.md)**. It takes about 15 minutes.

For a handful of readers, AWS costs cents a month: Lambda and Cognito stay in their free tiers, DynamoDB is on-demand, logs are deleted after 14 days. Each article is embedded once for everybody (about $0.02 per million tokens), and translated headlines are shared too, so adding readers barely adds AI cost.

## Configuration

Everything is set through environment variables: `.env` locally, and repository secrets for the deploy.

| Variable | Default | |
|---|---|---|
| `OPENAI_API_KEY` | none | Enables AI sections and translation. Without it, everything shows in one list. |
| `OPENAI_ADMIN_KEY` | none | Optional admin key (`sk-admin-…`). Only used to show your real billed OpenAI cost (whole account) in Settings. |
| `OPENAI_PRICE` | built-in | Price per 1M tokens as `input,cached,output` (e.g. `0.2,0.02,1.25`) for the cost estimate, if your model isn't in the built-in list. |
| `OPENAI_MODEL` | newest `gpt-*-nano` | Force a specific model. |
| `NATIVE_LANGUAGES` | `en` | Languages you read, as ISO codes, e.g. `en,de`. Feeds in other languages are marked for translation when added or imported. |
| `OPENAI_EMBED_MODEL` | `text-embedding-3-small` | Embedding model for sections. |
| `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_DOMAIN` | none | Accounts. Set by the deploy; leave empty locally for one user without login. |
| `GOOGLE_LOGIN` | `false` | Show "Continue with Google". |
| `SESSION_SECRET` | none | Signs session cookies (32+ characters). Required with Cognito. |
| `ALLOWED_EMAILS` | anyone | Comma-separated emails and/or `@domains` that may use the app. |
| `ADMIN_EMAILS` | none | Who sees the OpenAI cost and the users table in Settings. |
| `GA_MEASUREMENT_ID` | none | Google Analytics 4 id (`G-…`), loaded only after consent. |
| `PORT` | `8787` | Local port. |
| `DATA_DIR` | `./data` | Local storage folder. |
| `MULTI_AWS_ROLE_ARN`, `AWS_REGION`, `MULTI_STACK_NAME`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MULTI_DOMAIN_NAME`, `MULTI_HOSTED_ZONE_ID` | | Deploy settings, see [DEPLOY.md](DEPLOY.md). |

## How it works

| Path | What it does |
|---|---|
| `lib/app.js` | All app logic: fetching and parsing feeds, embeddings and per-user sections, translation, sources, reactions. Platform-neutral: plain request in, plain response out. |
| `lib/auth.js` | Accounts: Cognito email/password and Google (OAuth + PKCE), signed session cookies. |
| `lib/storage-file.js` / `lib/storage-dynamo.js` | The same storage interface, as JSON files locally or two DynamoDB tables on AWS (one for everything else, one for reactions). |
| `server.js` / `lambda.js` | Thin entry points: `node:http` locally (with an hourly timer), and AWS Lambda (`handler` for the API, `hourly` for the schedule). |
| `public/` | The web app (vanilla JS, no build step): landing page, reader, `suggested.json`, `privacy.html`, the service worker. |
| `template.yaml`, `aws/`, `scripts/`, `.github/workflows/` | AWS deployment (SAM), the GitHub OIDC deploy role, and the Lambda packaging. |

Every hour a scheduled Lambda fetches every source anyone follows (a visit only fetches sources with nothing stored yet, e.g. one you just added). The web function re-reads the stored articles only when a version stamp says they changed. When you open the app, the server also processes your feeds (cached in memory for 10 minutes) and stores each new article of the last 24 hours. Then the AI sorts the new ones into your sections, in batches and in time-boxed rounds, so no request runs into API Gateway's 30-second limit. The app polls until everything is sorted. The list response holds no article bodies; a body is fetched from the feed when you open the article. What's stored:
- your sources and sections (permanently),
- the last 24 hours of articles: headline, English headline, section, and the summary (each one deleted 24 hours after it was published),
- translated article bodies, plus seen and read ids (24 hours),
- OpenAI token counts per day (40 days, for the cost line),
- reactions, each with a full copy of the article (permanently, in their own table).

## Good to know

- **Articles are shared, everything else is per user.** A source's id comes from its URL, so two readers of the same feed share its stored articles, embeddings and translated headlines.
- **Feeds decide what you see.** Many news sites (BBC, NYT, …) publish only a headline and a teaser, so the article view shows that, plus a link to the full article.
- **Some sites block cloud servers or automated readers.** The app tells you which sources couldn't be reached.
- **Favicons come from Google's favicon service.** That reveals the domains of your sources to Google.
- **Fonts:** Lato and Vazirmatn come from Google Fonts; Onest is bundled (`public/fonts/`). All three are under the SIL Open Font License.

## Credits

The visual design follows [shervn.com](https://shervn.com): its colour tokens, pastel chips and light/dark themes.

## License

[MIT](LICENSE) © 2026 Shervin Dehghani.

The bundled Onest font has its own licence, the SIL Open Font License ([public/fonts/Onest-OFL.txt](public/fonts/Onest-OFL.txt)). Lato and Vazirmatn are loaded from Google Fonts, also under the OFL.
