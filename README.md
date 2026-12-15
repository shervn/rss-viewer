# Reader

A calm, mobile-first RSS reader that you host yourself. You describe the sections you want (say *Iran*, *Tech & Startups*, *Munich*), and AI files every article from all your sources into the one section it fits best. You swipe between the sections. You get articles from the last 24 hours, optional machine translation per source, and your read/seen state synced across devices.

It's built for one person: one password, your sources, your devices. It runs locally with `npm start`, or serverless on AWS (Lambda + DynamoDB) for cents a month.

<p>
  <img src="docs/screenshots/phone-dark.png" width="250" alt="Category view in dark mode, with Persian headlines">
  <img src="docs/screenshots/phone-light.png" width="250" alt="Category view in light mode">
  <img src="docs/screenshots/phone-article.png" width="250" alt="Article view with machine translation">
</p>
<img src="docs/screenshots/desktop-dark.png" width="770" alt="Desktop layout in dark mode">

## Features

- **Sections sorted by AI.** You name your sections, optionally with a one-line description. Each article lands in exactly one section, decided by its topic and not by its source. There's no "Other": an article that fits none well goes to the closest section. Edit the sections, and the last 24 hours are sorted again.
- **Swipe between sections.** On a phone you swipe left and right; on desktop you use ← / → or click a tab. The active tab is a pastel chip that slides along.
- **Only what's recent.** Articles from the last 24 hours. Older articles are dropped, not archived.
- **Translation per source.** Any source can be shown in English. It uses OpenAI's cheapest model tier (by default the newest `gpt-*-nano`). Headlines are translated in the same AI call that sorts them, and article bodies only when you open them. Summaries aren't translated: for translated sources, cards show just the English headline.
- **Cost you can see.** Settings shows your OpenAI cost for the last 30 days. With `OPENAI_ADMIN_KEY` it's the real billed amount; otherwise it's an estimate from the tokens the app has used.
- **Seen and read tracking.** Articles you've scrolled past or opened can be dimmed or hidden, and this syncs across your devices.
- **👍 / 👎 reactions.** Saved permanently and separately from everything else, with a full copy of the article (including its body), so you can use them later, for example for recommendations.
- **OPML import and export.** Import adds the feeds (folders are ignored, since the AI does the sorting), and each feed's declared language decides whether it gets translated.
- **Made for reading:**
  - a reader view with cleaned-up article HTML,
  - right-to-left text support (e.g. Persian),
  - light and dark themes,
  - pull to refresh,
  - installable as an app (PWA) with an offline app shell.
- **Private by default.** There's a password login (a signed cookie). Your OpenAI key never reaches the browser. Optionally (`PUBLIC_READ=true`), anyone can read along without the password, but only you can change things or spend AI.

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

For one person, AWS costs about nothing. Lambda and DynamoDB stay inside AWS's always-free tiers, and logs are deleted after 14 days. API Gateway is free for the first 12 months, then about $1 per million requests. Each article is sorted (and its headline translated) once, at roughly $0.03 per 1,000 articles with `gpt-5.4-nano`. So the AI cost depends on how much your feeds publish: around 600 articles a day comes to about $0.60 a month.

## Configuration

Everything is set through environment variables: `.env` locally, and repository secrets for the deploy.

| Variable | Default | |
|---|---|---|
| `OPENAI_API_KEY` | none | Enables AI sections and translation. Without it, everything shows in one list. |
| `OPENAI_ADMIN_KEY` | none | Optional admin key (`sk-admin-…`). Only used to show your real billed OpenAI cost (whole account) in Settings. |
| `OPENAI_PRICE` | built-in | Price per 1M tokens as `input,cached,output` (e.g. `0.2,0.02,1.25`) for the cost estimate, if your model isn't in the built-in list. |
| `OPENAI_MODEL` | newest `gpt-*-nano` | Force a specific model. |
| `NATIVE_LANGUAGES` | `en` | Languages you read, as ISO codes, e.g. `en,de`. Feeds in other languages are marked for translation when added or imported. |
| `PUBLIC_READ` | `false` | `true` lets anyone read without the password: sections, headlines and articles, as sorted at your last visit. Guests can't change anything, react, sync seen/read, or trigger AI (no sorting or translation on their visits). |
| `APP_PASSWORD` | none | Login password (at least 8 characters). Optional locally, **required** for deploys. |
| `PORT` | `8787` | Local port. |
| `DATA_DIR` | `./data` | Local storage folder. |
| `AWS_ROLE_ARN`, `AWS_REGION`, `STACK_NAME`, `DOMAIN_NAME`, `HOSTED_ZONE_ID` | | Deploy settings, see [DEPLOY.md](DEPLOY.md). |

## How it works

| Path | What it does |
|---|---|
| `lib/app.js` | All app logic: fetching and parsing feeds, AI sorting and translation, sources, reactions, login. Platform-neutral: plain request in, plain response out. |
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
