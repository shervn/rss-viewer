# Deploying HouRSS to AWS

GitHub Actions (`.github/workflows/deploy.yml`) deploys HouRSS to **its own CloudFormation stack**, `readr-multi` by default, defined in `template.yaml`. It never touches a single-user `rss-reader` stack: it uses its own secret names (`MULTI_AWS_ROLE_ARN`, `MULTI_STACK_NAME`, `MULTI_DOMAIN_NAME`, `MULTI_HOSTED_ZONE_ID`). Every push to the `multi-user` branch deploys; you can also run it by hand under **Actions → Deploy to AWS → Run workflow**.

All of the stack's resources are collected in one **AWS Resource Group** with the stack's name (console → Resource Groups), and tagged `app=readr`.

| Part | AWS service |
|---|---|
| Accounts: email + password, optional Google | **Cognito** user pool, hosted OAuth domain, Google identity provider |
| App and API | **Lambda** behind an **API Gateway HTTP API** (throttled at 50 req/s) |
| Hourly refresh of every source, for everybody | A second **Lambda**, run by an **EventBridge Scheduler** schedule (`rate(1 hour)`) |
| Shared last-24h articles with embeddings, per-user sources/sections and seen/read | **DynamoDB** table, on-demand; articles and caches delete themselves after 24h |
| 👍 / 👎 per user and post, with one full copy of each post | A second **DynamoDB** table, kept forever, point-in-time recovery on, index `byPost` |
| Logs | **CloudWatch Logs**, 14-day retention |
| Custom domain (optional) | **ACM** certificate and **Route 53** records |

Cost for a handful of readers is a few cents a month on AWS (Cognito is free up to 10,000 monthly active users with the Lite tier; DynamoDB on-demand charges per request). OpenAI: each article is embedded once for everybody (`text-embedding-3-small`, about $0.02 per million tokens, so practically free); headline translation runs once per article too; sections cost one small call when created or edited.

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
  --stack-name readr-multi-github-oidc --capabilities CAPABILITY_NAMED_IAM --region eu-central-1 \
  --parameter-overrides \
    GitHubRepo=<owner>/<repo> AppStackName=readr-multi Branch=multi-user \
    ImmutableRepoSubject=<owner@id/repo@id, or leave out> \
    HostedZoneId=<zone id, only for a custom domain>

aws cloudformation describe-stacks --stack-name readr-multi-github-oidc --region eu-central-1 \
  --query "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue" --output text
```

The printed **role ARN** goes into the `MULTI_AWS_ROLE_ARN` secret. (`Branch=multi-user` lets that branch deploy; when the branch is merged, redeploy the role with `Branch=main` and change the workflow trigger.)

Other options:
- If your account already has GitHub's OIDC provider (it does if you deployed the single-user Readr), add `CreateOidcProvider=false`.
- If you'll use a different `MULTI_STACK_NAME`, set `AppStackName=<name>` to match (lowercase).
- To change the role later, run the same command again. Parameters you leave out keep their previous values.

## 2. Add repository secrets

**Settings → Secrets and variables → Actions → New repository secret**:

| Secret | |
|---|---|
| `SESSION_SECRET` | **required**: 32+ random characters (`openssl rand -hex 32`). Signs session cookies; changing it signs everyone out |
| `OPENAI_API_KEY` | required |
| `MULTI_AWS_ROLE_ARN` | required: the role from step 1 |
| `AWS_REGION` | required, e.g. `eu-central-1` |
| `ALLOWED_EMAILS` | optional: comma-separated emails and/or `@domain.com` allowed in. **Empty = anyone can sign up** and use your OpenAI key, so set it for a private instance |
| `ADMIN_EMAILS` | optional: who sees the OpenAI cost in Settings |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | optional: enables "Continue with Google" (step 4) |
| `NATIVE_LANGUAGES` | optional, e.g. `en,de` (default `en`) |
| `OPENAI_MODEL` | optional chat model for translation. If empty, the newest nano model is picked |
| `OPENAI_ADMIN_KEY` | optional: shows the real billed OpenAI cost to admins |
| `MULTI_STACK_NAME` | optional, default `readr-multi`, lowercase. Must match `AppStackName` from step 1 |
| `MULTI_DOMAIN_NAME`, `MULTI_HOSTED_ZONE_ID` | optional custom domain, e.g. `hourss.app`, and its Route 53 hosted zone. Own secret names, so they can't collide with the single-user stack's `DOMAIN_NAME` / `HOSTED_ZONE_ID` |
| `GA_MEASUREMENT_ID` | optional Google Analytics 4 id (`G-…`); loaded only after visitors agree |

Values must not contain spaces or quotes. The workflow checks this before it deploys.

## 3. Deploy

1. Push to `multi-user`, or run the workflow by hand.
2. The run's summary shows **🚀 Deployed:** with your URL. That's `https://<your domain>/` with a custom domain, otherwise `https://<id>.execute-api.<region>.amazonaws.com/`.
   - With a domain, the first deploy takes a few extra minutes while the certificate is verified.
   - If DNS servers cached the name before it existed, it can take up to about 15 minutes to resolve everywhere.
3. Open the URL, create an account (or continue with Google), and add your sources, or import an OPML file. On a phone, choose **Add to Home Screen**.

## 4. A domain bought elsewhere (e.g. Namecheap)

1. Create a Route 53 hosted zone for it: `aws route53 create-hosted-zone --name hourss.app --caller-reference $(date +%s)`. Note its id and the four name servers.
2. At the registrar, switch the domain's nameservers to **Custom DNS** with those four name servers.
3. Redeploy the role from step 1 with `HostedZoneId=<the new zone id>`, and add `MULTI_DOMAIN_NAME` + `MULTI_HOSTED_ZONE_ID` as secrets. The next deploy creates the certificate, the domain and its DNS records.

## 5. Google login (optional)

1. Deploy once without Google. The run summary shows the **Google OAuth redirect URI**, `https://<stack>-<account id>.auth.<region>.amazoncognito.com/oauth2/idpresponse`.
2. In Google Cloud Console → APIs & Services → Credentials, create an **OAuth client ID** (type *Web application*). Add that URI under *Authorized redirect URIs*. On the consent screen, the scopes `openid`, `email` and `profile` are enough.
3. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` as secrets and deploy again. The login page now shows **Continue with Google**.
4. To let everyone (not only test users) sign in with Google, fill in the consent screen's **Branding**: home page `https://<your domain>/`, privacy policy `https://<your domain>/privacy.html`, your domain as an authorised domain. Then **Audience → Publish app**. With only `openid`, `email` and `profile`, Google doesn't require verification.

A Google sign-in and an email sign-up with the same address are two separate accounts.

## Testing accounts locally

`npm start` without `COGNITO_USER_POOL_ID` runs as one local user without login. To test real accounts against the deployed pool, put the stack outputs `UserPoolId`, `UserPoolClientId` and `CognitoDomain` into `.env` as `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_DOMAIN`, plus a `SESSION_SECRET`. `http://localhost:8787/auth/callback` is an allowed callback, so Google works locally too (`GOOGLE_LOGIN=true`).

## Notes

- **Updating:** push to `multi-user`. The DynamoDB tables and their data are kept. The template marks both tables `Retain`, so they survive even if you delete the stack.
- **Updating the deploy role:** if `aws/github-deploy-role.yaml` changed (for example, it now allows the log group), run the same `aws cloudformation deploy` command from step 1 again before pushing.
- **Logging out:** **Sources → Log out**. Changing `SESSION_SECRET` and redeploying logs out everyone.
- **Data kept if you delete the stack:** both tables and the user pool are `Retain`.
- **Logs:** CloudWatch → Log groups → `/aws/lambda/<stack>-reader` for the app and `/aws/lambda/<stack>-hourly` for the hourly refresh (each run logs a one-line report), kept 14 days.
- **Custom domain:** if the name already has a DNS record, delete that record first, or the deploy fails.
- **Removing everything:** in CloudShell, run `aws cloudformation delete-stack --stack-name readr-multi` (and the same for `readr-multi-github-oidc`). Delete the two DynamoDB tables and the Cognito user pool by hand if you want the data gone too.
- **Seeing what gets uploaded:** run `npm run build:aws` and look in `.aws-build/`.
