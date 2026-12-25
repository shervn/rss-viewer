# Readr

A calm, mobile-first RSS reader that you host yourself, for you and the people you invite. Everyone describes the sections they want (say *Iran*, *Tech & Startups*, *Munich*), and every article from their sources lands in the one section it fits best. You swipe between the sections. You get articles from the last 24 hours, optional machine translation per source, and your read/seen state synced across devices.

Accounts use AWS Cognito: email + password, or Google. Each account has its own sources, sections, read state and 👍/👎. It runs locally with `npm start` (one user, no login), or serverless on AWS (Lambda + DynamoDB + Cognito) for cents a month.

<p>
  <img src="docs/screenshots/phone-dark.png" width="250" alt="Category view in dark mode, with Persian headlines">
  <img src="docs/screenshots/phone-light.png" width="250" alt="Category view in light mode">
  <img src="docs/screenshots/phone-article.png" width="250" alt="Article view with machine translation">
</p>
<img src="docs/screenshots/desktop-dark.png" width="770" alt="Desktop layout in dark mode">

## Features

- **Sections by embedding.** Every article is embedded once (`text-embedding-3-small`, 256 dimensions), for everybody. Each section is embedded too: its description plus a dozen example headlines the AI writes for it when you create or edit it. An article goes to your nearest section. So sorting costs no AI call per user, and new users or edited sections never re-process anything. There's no "Other": an article that fits none well goes to the closest section.
- **Accounts.** Sign up with email (confirmed by a code) or Google, reset a forgotten password, and limit who may join with `ALLOWED_EMAILS`.
- **Swipe between sections.** On a phone you swipe left and right; on desktop you use ← / → or click a tab. The active tab is a pastel chip that slides along.
- **Only what's recent.** Articles from the last 24 hours. Older articles are dropped, not archived.
- **Translation per source.** Any source can be shown in English. It uses OpenAI's cheapest model tier (by default the newest `gpt-*-nano`). Headlines are translated in the same AI call that sorts them, and article bodies only when you open them. Summaries aren't translated: for translated sources, cards show just the English headline.
- **Cost you can see.** Settings shows your OpenAI cost for the last 30 days. With `OPENAI_ADMIN_KEY` it's the real billed amount; otherwise it's an estimate from the tokens the app has used.
- **Seen and read tracking.** Articles you've scrolled past or opened can be dimmed or hidden, and this syncs across your devices.
- **👍 / 👎 reactions.** Per user and post, kept permanently in their own table; tap again to undo. One full copy of each post (body and embedding included) is kept with them, for recommendations later.
- **OPML import and export.** Import adds the feeds (folders are ignored, since the AI does the sorting), and each feed's declared language decides whether it gets translated.
- **Made for reading:**
  - a reader view with cleaned-up article HTML,
  - right-to-left text support (e.g. Persian),
  - light and dark themes,
  - pull to refresh,
  - installable as an app (PWA) with an offline app shell.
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
| `ADMIN_EMAILS` | none | Who sees the OpenAI cost in Settings. |
| `PORT` | `8787` | Local port. |
| `DATA_DIR` | `./data` | Local storage folder. |
| `MULTI_AWS_ROLE_ARN`, `AWS_REGION`, `MULTI_STACK_NAME`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MULTI_DOMAIN_NAME`, `HOSTED_ZONE_ID` | | Deploy settings, see [DEPLOY.md](DEPLOY.md). |

## How it works

| Path | What it does |
|---|---|
| `lib/app.js` | All app logic: fetching and parsing feeds, embeddings and per-user sections, translation, sources, reactions. Platform-neutral: plain request in, plain response out. |
| `lib/auth.js` | Accounts: Cognito email/password and Google (OAuth + PKCE), signed session cookies. |
| `lib/storage-file.js` / `lib/storage-dynamo.js` | The same storage interface, as JSON files locally or two DynamoDB tables on AWS (one for everything else, one for reactions). |
| `server.js` / `lambda.js` | Thin entry points for `node:http` and for AWS Lambda. |
| `public/` | The web app (vanilla JS, no build step) and the service worker. |
| `template.yaml`, `aws/`, `scripts/`, `.github/workflows/` | AWS deployment (SAM), the GitHub OIDC deploy role, and the Lambda packaging. |

When you open the app, the server fetches all your feeds (cached in memory for 10 minutes) and stores each new article of the last 24 hours. Then the AI sorts the new ones into your sections, in batches and in time-boxed rounds, so no request runs into API Gateway's 30-second limit. The app polls until everything is sorted. The list response holds no article bodies; a body is fetched from the feed when you open the article. What's stored:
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
