# Reader

A calm, mobile-first RSS reader that you host yourself. Your sources live in categories, and you swipe between them. Articles from the last 24 hours, optional machine translation per source, and your read/seen state synced across devices.

It's built for one person: one password, your sources, your devices. It runs locally with `npm start`, or serverless on AWS (Lambda + DynamoDB) for cents a month.

<p>
  <img src="docs/screenshots/phone-dark.png" width="250" alt="Category view in dark mode, with Persian headlines">
  <img src="docs/screenshots/phone-light.png" width="250" alt="Category view in light mode">
  <img src="docs/screenshots/phone-article.png" width="250" alt="Article view with machine translation">
</p>
<img src="docs/screenshots/desktop-dark.png" width="770" alt="Desktop layout in dark mode">

## Features

- **Categories you swipe between.** On a phone you swipe left and right; on desktop you use ← / → or click a tab. The active tab is a pastel chip that slides along.
- **Only what's recent.** Articles from the last 24 hours, with a 5h / 24h filter. Older articles are dropped, not archived.
- **Translation per source.** Any source can be shown in English. It uses OpenAI's cheapest model tier (by default the newest `gpt-*-nano`), with headlines in batches and articles on open. Translations are cached for 48 hours, so each one is paid for only once.
- **Seen and read tracking.** Articles you've scrolled past or opened can be dimmed or hidden, and this syncs across your devices.
- **👍 / 👎 reactions.** Saved permanently, with a snapshot of the article, so you can use them later, for example for recommendations.
- **OPML import and export.** On import, an LLM sorts new feeds into your existing categories, and each feed's declared language decides whether it gets translated.
- **Made for reading:**
  - a reader view with cleaned-up article HTML,
  - right-to-left text support (e.g. Persian),
  - light and dark themes,
  - pull to refresh,
  - installable as an app (PWA) with an offline app shell.
- **Private by default.** There's a password login (a signed cookie). Your OpenAI key never reaches the browser.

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

For one person, it costs about nothing. Lambda and DynamoDB stay inside AWS's always-free tiers. API Gateway is free for the first 12 months, then about $1 per million requests. Translation costs fractions of a cent per day with a nano model.

## Configuration

Everything is set through environment variables: `.env` locally, and repository secrets for the deploy.

| Variable | Default | |
|---|---|---|
| `OPENAI_API_KEY` | none | Enables translation and AI-sorted OPML import. |
| `OPENAI_MODEL` | newest `gpt-*-nano` | Force a specific model. |
| `NATIVE_LANGUAGES` | `en` | Languages you read, as ISO codes, e.g. `en,de`. Feeds in other languages are marked for translation when added or imported. |
| `APP_PASSWORD` | none | Login password (at least 8 characters). Optional locally, **required** for deploys. |
| `PORT` | `8787` | Local port. |
| `DATA_DIR` | `./data` | Local storage folder. |
| `AWS_ROLE_ARN`, `AWS_REGION`, `STACK_NAME`, `DOMAIN_NAME`, `HOSTED_ZONE_ID` | | Deploy settings, see [DEPLOY.md](DEPLOY.md). |

## How it works

| Path | What it does |
|---|---|
| `lib/app.js` | All app logic: fetching and parsing feeds, translation, sources, reactions, login. Platform-neutral: plain request in, plain response out. |
| `lib/storage-file.js` / `lib/storage-dynamo.js` | The same storage interface, as JSON files locally or one DynamoDB table on AWS. |
| `server.js` / `lambda.js` | Thin entry points for `node:http` and for AWS Lambda. |
| `public/` | The web app (vanilla JS, no build step) and the service worker. |
| `template.yaml`, `aws/`, `scripts/`, `.github/workflows/` | AWS deployment (SAM), the GitHub OIDC deploy role, and the Lambda packaging. |

Articles themselves are never stored. Feeds are fetched when you open a category and cached in memory for 10 minutes. What's stored:
- your source list (permanently),
- translations (48 hours),
- seen and read ids (3 days),
- reactions (permanently).

## Good to know

- **It's single-user.** One password and one shared state, with no accounts.
- **Feeds decide what you see.** Many news sites (BBC, NYT, …) publish only a headline and a teaser, so the article view shows that, plus a link to the full article.
- **Some sites block cloud servers or automated readers.** The app tells you which sources couldn't be reached.
- **Favicons come from Google's favicon service.** That reveals the domains of your sources to Google.
- **Fonts:** Lato and Vazirmatn come from Google Fonts; Onest is bundled (`public/fonts/`). All three are under the SIL Open Font License.

## Credits

The visual design follows [shervn.com](https://shervn.com): its colour tokens, pastel chips and light/dark themes.

## License

[MIT](LICENSE) © 2026 Shervin Dehghani.

The bundled Onest font has its own licence, the SIL Open Font License ([public/fonts/Onest-OFL.txt](public/fonts/Onest-OFL.txt)). Lato and Vazirmatn are loaded from Google Fonts, also under the OFL.
