# Deploying Reader to AWS

GitHub Actions deploys Reader (`.github/workflows/deploy.yml`) to one CloudFormation stack, defined in `template.yaml`. Every push to `main` deploys, and you can also start a deploy by hand under **Actions → Deploy to AWS → Run workflow**.

| Part | AWS service | Cost for one person |
|---|---|---|
| App and API | **Lambda** behind an **API Gateway HTTP API** (HTTPS included) | Lambda: always-free tier. API Gateway: free for 12 months, then about $1 per million requests |
| Sources and the last 24h of articles, read/seen state | **DynamoDB** table; everything but the sources deletes itself after 24h | Always-free tier (20 read/20 write capacity) |
| 👍 / 👎 reactions with full article copies | A second **DynamoDB** table, kept forever | Always-free tier (5/5; both tables together use exactly the free 25/25) |
| Logs | **CloudWatch Logs**, 14-day retention | Free at this volume |
| Custom domain (optional) | **ACM** certificate and **Route 53** records | Free in an existing hosted zone |
| Deployment files | S3 bucket created by SAM | A few cents at most |

You need:
- an AWS account,
- your fork of this repository on GitHub,
- an OpenAI API key, for AI sections and translation,
- for a custom domain: a Route 53 hosted zone in the same AWS account.

## 1. Create the GitHub deploy role (once)

GitHub signs in to AWS with short-lived **OIDC** credentials, so no AWS access keys are stored anywhere. `aws/github-deploy-role.yaml` creates:
- GitHub's sign-in provider for your account,
- a role that only workflows on the `main` branch of your repository can use. It may only manage this app's resources: stacks, function, table and API named `<stack>-*`, plus the SAM upload bucket, certificates, and (if you give a zone) DNS records in that one zone.

First check which OIDC subject format your repository uses, because GitHub has two. Look at the URL for your own repo, or run:

```sh
gh api repos/<owner>/<repo>/actions/oidc/customization/sub
# if it shows "use_immutable_subject": true, note the part after "repo:" in sub_claim_prefix,
# e.g. octocat@123456/rss-reader@987654321
```

Then create the role with any admin credentials, for example in **AWS CloudShell** (upload `aws/github-deploy-role.yaml` first):

```sh
aws cloudformation deploy --template-file github-deploy-role.yaml \
  --stack-name rss-reader-github-oidc --capabilities CAPABILITY_NAMED_IAM --region eu-central-1 \
  --parameter-overrides \
    GitHubRepo=<owner>/<repo> \
    ImmutableRepoSubject=<owner@id/repo@id, or leave out> \
    HostedZoneId=<zone id, only for a custom domain>

aws cloudformation describe-stacks --stack-name rss-reader-github-oidc --region eu-central-1 \
  --query "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue" --output text
```

The printed **role ARN** goes into the `AWS_ROLE_ARN` secret.

Other options:
- If your account already has GitHub's OIDC provider, add `CreateOidcProvider=false`.
- If you'll use a different `STACK_NAME`, add `AppStackName=<name>`.
- To change the role later, run the same command again. Parameters you leave out keep their previous values.

## 2. Add repository secrets

On GitHub, open **Settings → Secrets and variables → Actions → New repository secret**. The names match `.env.example`.

| Secret | |
|---|---|
| `APP_PASSWORD` | **required**, at least 8 characters. The app is on the public internet and spends your OpenAI credits, so the deploy refuses to run without it. |
| `OPENAI_API_KEY` | required |
| `AWS_ROLE_ARN` | required: the role from step 1 |
| `AWS_REGION` | required, e.g. `eu-central-1` |
| `PUBLIC_READ` | optional, `true` or `false` (default). `true` lets anyone read without the password, read-only |
| `NATIVE_LANGUAGES` | optional, e.g. `en,de` (default `en`) |
| `OPENAI_MODEL` | optional. If empty, the newest nano model is picked |
| `OPENAI_ADMIN_KEY` | optional: an OpenAI admin key (`sk-admin-…`, from your organization settings). With it, Settings shows the real billed OpenAI cost of the last 30 days, instead of an estimate |
| `STACK_NAME` | optional, default `rss-reader`. Must match `AppStackName` from step 1 |
| `DOMAIN_NAME` | optional, e.g. `rss.example.com` |
| `HOSTED_ZONE_ID` | needed with `DOMAIN_NAME`: the Route 53 hosted zone id of the parent domain |

With the GitHub CLI you can upload them all from your `.env` in one go: `gh secret set -f .env`. Delete empty lines first; GitHub rejects empty secrets.

Values must not contain spaces or quotes. The workflow checks this and the required secrets before it deploys.

## 3. Deploy

1. Push to `main`, or run the workflow by hand.
2. The run's summary shows **🚀 Deployed:** with your URL. That's `https://<your domain>/` with a custom domain, otherwise `https://<id>.execute-api.<region>.amazonaws.com/`.
   - With a domain, the first deploy takes a few extra minutes while the certificate is verified.
   - If DNS servers cached the name before it existed, it can take up to about 15 minutes to resolve everywhere.
3. Open the URL, log in, and add your sources, or import an OPML file. On a phone, choose **Add to Home Screen**.

## Notes

- **Updating:** push to `main`. The DynamoDB tables and their data are kept. The template marks both tables `Retain`, so they survive even if you delete the stack.
- **Updating the deploy role:** if `aws/github-deploy-role.yaml` changed (for example, it now allows the log group), run the same `aws cloudformation deploy` command from step 1 again before pushing.
- **Logging out:** **Sources → Log out**. Changing `APP_PASSWORD` and redeploying logs out every device.
- **Logs:** CloudWatch → Log groups → `/aws/lambda/<stack>-reader` (kept 14 days). Deploys from before this change logged to `/aws/lambda/<stack>-ReaderFunction-…`, which keeps logs forever. Delete that log group by hand.
- **Custom domain:** if the name already has a DNS record, delete that record first, or the deploy fails.
- **Removing everything:** in CloudShell, run `aws cloudformation delete-stack --stack-name rss-reader` (and the same for `rss-reader-github-oidc`). Delete the two DynamoDB tables by hand if you want the data gone too.
- **Seeing what gets uploaded:** run `npm run build:aws` and look in `.aws-build/`.
