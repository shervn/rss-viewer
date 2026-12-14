# Reader

A mobile-first RSS reader. Each category is its own page: swipe left/right on a phone, or use ← / → on desktop.
Any source can be machine-translated to English with OpenAI's cheapest model tier.

## Run

```sh
npm install
npm start            # http://localhost:8787 (also reachable on your LAN / Tailscale IP)
```

On a phone, open the network URL and choose **Add to Home Screen** to install it as an app.

## Config

- `.env`: `OPENAI_API_KEY`, `OPENAI_MODEL`, `PORT` (default 8787). An empty value means "not set"; the key can also live in `env.txt`.
- Without `OPENAI_MODEL`, the server picks the newest `gpt-*-nano` model your key can access at startup.
- On first run, sources are seeded from the `.opml` file in this folder into `data/feeds.json`.
  Delete `data/feeds.json` to re-seed. You can also add, remove, or reorder sources and import/export OPML in the app (sliders icon).
- Translations are cached in `data/translations.json`, so each headline is only paid for once.
