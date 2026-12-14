# Deploying Reader to AWS

Deployment runs from **GitHub Actions** only (`.github/workflows/deploy.yml`). Every push to `main` deploys, and you can also start it by hand under **Actions → Deploy to AWS → Run workflow**.

Everything runs serverless, in one CloudFormation stack defined in `template.yaml`:

| Part | AWS service | Cost for one person |
|---|---|---|
| App and API | **Lambda** behind an **API Gateway HTTP API** (HTTPS included) | Lambda: always-free tier. API Gateway: free for 12 months, then about $1 per million requests (cents per month) |
| Custom domain (optional) | **ACM** certificate + **Route 53** record, e.g. `rss.shervn.com` | Free (certificate). Route 53 records in an existing zone cost nothing extra |
| Sources, translation cache, read/seen sync | **DynamoDB**, one table, entries delete themselves | Inside the always-free tier (5 read/5 write capacity) |
| Deployment files | S3 bucket created by SAM | A few cents at most |

## Repository secrets

On GitHub, open **Settings → Secrets and variables → Actions → New repository secret**. Use the same names as in your `.env`:

| Secret | |
|---|---|
| `OPENAI_API_KEY` | required |
| `AWS_ROLE_ARN` | required: the deploy role (see below), e.g. `arn:aws:iam::<account>:role/rss-reader-github-deploy` |
| `AWS_REGION` | required, e.g. `eu-central-1` |
| `APP_PASSWORD` | optional, min. 8 characters. **Without it there is no login, and anyone with the URL can use the app and your OpenAI key.** |
| `OPENAI_MODEL` | optional. If empty, the newest cheap nano model is picked. |
| `STACK_NAME` | optional, default `rss-reader` |
| `DOMAIN_NAME` | optional, e.g. `rss.shervn.com` |
| `HOSTED_ZONE_ID` | needed with `DOMAIN_NAME`: the Route 53 hosted zone id of `shervn.com` |

With the GitHub CLI you can add them all from the file in one go: `gh secret set -f .env`.

Values must not contain spaces or quotes. The workflow checks this, and checks that the required secrets are there, before it deploys.

## One-time AWS setup: the GitHub deploy role

GitHub signs in to AWS with short-lived **OIDC** credentials, so no AWS access keys are stored anywhere. `aws/github-deploy-role.yaml` creates:

- GitHub's sign-in provider for the account.
- The role `rss-reader-github-deploy`. Only workflows on the `main` branch of `shervn/rss-viewer` can use it, and it may only manage this app's resources: stacks, function, table and API named `rss-reader-*`, the SAM upload bucket, certificates, and records in the `shervn.com` zone.

Create it once, with any admin credentials (for example in AWS CloudShell):

```sh
aws cloudformation deploy --template-file aws/github-deploy-role.yaml \
  --stack-name rss-reader-github-oidc --capabilities CAPABILITY_NAMED_IAM --region eu-central-1
```

The stack output `RoleArn` goes into the `AWS_ROLE_ARN` secret. If the account already has the GitHub provider, add `--parameter-overrides CreateOidcProvider=false`. If you use a different repo, branch or `STACK_NAME`, pass `GitHubRepo`, `Branch` or `AppStackName` to match.

## First deploy

1. Push to `main`, or run the workflow by hand.
2. The run's summary shows **🚀 Deployed:** with your URL: `https://rss.shervn.com/` with a custom domain, otherwise `https://<id>.execute-api.<region>.amazonaws.com/`. Open it on your phone and choose **Add to Home Screen**. The first deploy with a domain takes a few extra minutes while the certificate is verified.
3. Move your sources over. Locally (`npm start`), use **Sources → Export OPML**. Then, on the AWS app, use **Sources → Import OPML**. The new table is empty, so your categories are kept exactly as they are, with their translation settings.

## Notes

- **Without a password:** the URL is long and random, so it's hard to find, but it isn't protected. Set a monthly spending limit in your OpenAI account. To turn the login on, add the `APP_PASSWORD` secret and run the workflow again.
- **Updating:** push to `main`. The DynamoDB table and its data are kept. The template marks the table `Retain`, so it survives even if you delete the stack.
- **Logs:** CloudWatch → Log groups → `/aws/lambda/<stack>-ReaderFunction-…`
- **Custom domain:** `shervn.com` must be a Route 53 hosted zone in the **same AWS account** the deploy keys belong to. If `rss.shervn.com` already has a DNS record, delete it first, or the deploy fails because the record exists.
- **Removing everything:** in AWS CloudShell, `aws cloudformation delete-stack --stack-name rss-reader`. Then delete the DynamoDB table by hand if you want the data gone too.
- **Local development** is separate and unchanged: `npm start` uses JSON files in `data/`. To see exactly what gets uploaded, run `npm run build:aws` and look in `.aws-build/`.
