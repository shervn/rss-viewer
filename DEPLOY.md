# Deploying Reader

The app is one small Node server, packaged as a Docker image (`Dockerfile`). It needs:

| Setting | What it's for |
|---|---|
| `APP_PASSWORD` | **Required on the internet.** Every API call needs a login, which protects your OpenAI key. |
| `OPENAI_API_KEY` | Translation. |
| `OPENAI_MODEL` | Optional, e.g. `gpt-5.4-nano`. If empty, the newest cheap nano model is picked. |
| A volume at `/data` | Keeps your sources and the translation cache across deploys. |

The host must provide HTTPS. Phones need it to install the app.

---

## Option A: Fly.io (recommended, about $2–4/month)

You get HTTPS, a permanent disk and an address like `https://my-reader.fly.dev`.

```sh
# once: install flyctl (https://fly.io/docs/flyctl/install/) and log in
fly auth login

# from this folder
fly launch --no-deploy --name my-reader --region fra --internal-port 8080
fly volumes create reader_data --size 1 --region fra
```

Add this to the generated `fly.toml`:

```toml
[mounts]
  source = "reader_data"
  destination = "/data"
```

Then set the secrets and deploy:

```sh
fly secrets set APP_PASSWORD='choose-a-long-password' OPENAI_API_KEY='sk-...' OPENAI_MODEL='gpt-5.4-nano'
fly deploy
```

To update later, run `fly deploy` again. Your data on the volume is kept.

## Option B: any VPS with Docker (e.g. Hetzner, about €4/month)

On the server, with Docker installed and a domain pointing at the server:

```sh
git clone <your repo> reader && cd reader     # or copy the folder over
docker build -t reader .
docker run -d --name reader --restart unless-stopped \
  -e APP_PASSWORD='choose-a-long-password' \
  -e OPENAI_API_KEY='sk-...' -e OPENAI_MODEL='gpt-5.4-nano' \
  -v reader_data:/data -p 127.0.0.1:8080:8080 reader
```

For HTTPS, put Caddy in front of the container. Its `/etc/caddy/Caddyfile` is two lines:

```
reader.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

## Moving your sources over

1. Locally: **Sources → Export OPML**. Each feed's translation setting is included in the file.
2. On the deployed app: log in, then **Sources → Import OPML**. When the server has no categories yet, it keeps your categories exactly as they are.

Or copy `data/feeds.json` onto the volume directly.

## Notes

- Never put `.env` or `env.txt` into the image or the repo. `.dockerignore` and `.gitignore` already exclude them.
- You stay logged in for a year. **Sources → Log out** ends the session on that device.
- After 5 wrong passwords, the login is blocked for 15 minutes.
