# Reader

A mobile-first RSS reader. Each category is its own page: swipe left/right on a phone, or use ← / → on desktop.
Articles from the last 24 hours, optional English translation per source (OpenAI's cheapest model tier),
seen articles dimmed or hidden and synced across devices, and OPML import (AI-sorted) and export.

## Run locally

```sh
cp .env.example .env   # then fill in OPENAI_API_KEY
npm install
npm start              # http://localhost:8787
```

Locally, data lives in `data/` as JSON files. If `APP_PASSWORD` is set, the local app asks for it too.

## Deploy

Serverless on AWS (Lambda + API Gateway + DynamoDB, optional custom domain), deployed by GitHub Actions. See [DEPLOY.md](DEPLOY.md).

## Layout

| Path | What |
|---|---|
| `lib/app.js` | All app logic (feeds, translation, sources, login), platform-neutral |
| `lib/storage-file.js` / `lib/storage-dynamo.js` | Storage: JSON files locally, DynamoDB on AWS |
| `server.js` | Local entry point (`npm start`) |
| `lambda.js` | AWS Lambda entry point |
| `public/` | The web app (HTML/CSS/JS, PWA) |
| `template.yaml`, `scripts/`, `.github/workflows/` | AWS deployment |

## Config

All settings are in `.env`; see `.env.example` for every option. If `OPENAI_MODEL` is empty, the newest `gpt-*-nano` model your key can use is picked at startup. Translations are cached for 48 hours, so each headline is only paid for once.
