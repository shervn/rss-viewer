# Deploying HouRSS to AWS

GitHub Actions (`.github/workflows/deploy.yml`) deploys HouRSS as one CloudFormation stack, defined in `template.yaml`, on every push to `main`. You can also start it by hand under **Actions → Deploy to AWS → Run workflow**. The live instance's stack is called `readr-multi`, a name kept from before the rename, because renaming a stack means rebuilding its user pool and tables. You can pick any lowercase name for your own.

All of the stack's resources are collected in one **AWS Resource Group** with the stack's name (console → Resource Groups).

| Part | AWS service |
|---|---|
| Accounts: email + password, optional Google | **Cognito** user pool; hosted sign-in on `auth.<your domain>` (or Cognito's own address); Google identity provider |
| App and API | **Lambda** behind an **API Gateway HTTP API** (throttled at 50 requests/s) |
| Hourly refresh of every followed source | A second **Lambda**, run by an **EventBridge Scheduler** schedule (`rate(1 hour)`) |
| Articles of the last 24h with embeddings and translations; per-user sources, sections, seen/read, account info | **DynamoDB** table, on-demand; articles and caches expire by themselves |
| 👍 / 👎 per user and post, with one copy of each post | A second **DynamoDB** table, kept forever, with point-in-time recovery and an index `byPost` |
| Logs | **CloudWatch Logs**, 14 days |
| Custom domain (optional) | **ACM** certificates and **Route 53** records |

**Cost:** for a handful of readers, a few dollars a month at most. Lambda and Cognito stay in their free tiers, DynamoDB and API Gateway cost cents, and a Route 53 zone is $0.50. OpenAI charges only for new work: every new article is embedded once for everybody (about $0.02 per million tokens), headlines are translated once per article and language, and article bodies only when someone opens them. Around 12,000 new articles a day comes to roughly $10 to $20 a month in total.

## 1. Create the GitHub deploy role (once)

GitHub signs in to AWS with short-lived **OIDC** credentials, so no AWS access keys are stored anywhere. `aws/github-deploy-role.yaml` creates:
- GitHub's sign-in provider for your account (skip with `CreateOidcProvider=false` if it already exists),
- a role that only workflows on `main` of your repository can use. It may only manage this app's resources: things named `<stack>-*`, the SAM upload bucket, certificates, Cognito, the schedule, and DNS records in the one hosted zone you name.

Check which OIDC subject format your repository uses, because GitHub has two:

```sh
gh api repos/<owner>/<repo>/actions/oidc/customization/sub
# if it shows "use_immutable_subject": true, note the part after "repo:" in sub_claim_prefix,
# e.g. octocat@123456/hourss@987654321
```

Then create the role with admin credentials, for example in **AWS CloudShell**:

```sh
aws cloudformation deploy --template-file aws/github-deploy-role.yaml \
  --stack-name <stack>-github-oidc --capabilities CAPABILITY_NAMED_IAM --region eu-central-1 \
  --parameter-overrides \
    GitHubRepo=<owner>/<repo> AppStackName=<stack> \
    ImmutableRepoSubject=<owner@id/repo@id, or leave out> \
    HostedZoneId=<zone id, only for a custom domain>

aws cloudformation describe-stacks --stack-name <stack>-github-oidc --region eu-central-1 \
  --query "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue" --output text
```

The printed **role ARN** goes into the `MULTI_AWS_ROLE_ARN` secret. To change the role later, run the same command again; parameters you leave out keep their values.

## 2. Add repository secrets

**Settings → Secrets and variables → Actions → New repository secret.** Values must not contain spaces or quotes; the workflow checks before it deploys. (The `MULTI_` prefix is historical.)

| Secret | |
|---|---|
| `SESSION_SECRET` | **required**: 32+ random characters (`openssl rand -hex 32`). Signs session cookies; changing it signs everyone out |
| `OPENAI_API_KEY` | **required** |
| `MULTI_AWS_ROLE_ARN` | **required**: the role from step 1 |
| `AWS_REGION` | **required**, e.g. `eu-central-1` |
| `MULTI_STACK_NAME` | the stack name, lowercase (default `readr-multi`). Must match `AppStackName` from step 1 |
| `ALLOWED_EMAILS` | comma-separated emails and/or `@domain.com` allowed in. **Empty = anyone can sign up** and use your OpenAI key |
| `ADMIN_EMAILS` | who gets the admin panel |
| `NATIVE_LANGUAGES` | e.g. `en,de` (default `en`); the first is the default reading language for sources in other languages |
| `OPENAI_MODEL`, `OPENAI_ADMIN_KEY` | translation model (default: newest nano); admin key to show the real billed cost |
| `GA_MEASUREMENT_ID` | Google Analytics 4 id (`G-…`); loaded only after visitors agree |
| `MULTI_DOMAIN_NAME`, `MULTI_HOSTED_ZONE_ID` | custom domain, e.g. `hourss.app`, and its Route 53 hosted zone (step 4) |
| `MULTI_AUTH_CERT_ARN` | us-east-1 certificate for `auth.<domain>` (step 4) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | "Continue with Google" (step 5) |

## 3. Deploy

1. Push to `main`, or run the workflow by hand.
2. The run's summary shows **🚀 Deployed:** with the URL (`https://<your domain>/`, or `https://<id>.execute-api.<region>.amazonaws.com/` without one), the Google redirect URI and the resource group.
3. Open it, create an account, and add sources (or import OPML). On a phone, choose **Add to Home Screen**.

## 4. Custom domain

For a domain registered elsewhere (e.g. Namecheap):

1. Create a Route 53 hosted zone: `aws route53 create-hosted-zone --name <domain> --caller-reference $(date +%s)`. Note its id and the four name servers.
2. At the registrar, set the domain's nameservers to **Custom DNS** with those four.
3. Redeploy the role from step 1 with `HostedZoneId=<zone id>`, add `MULTI_DOMAIN_NAME` and `MULTI_HOSTED_ZONE_ID`, and deploy. The stack creates the certificate, the domain and its DNS records. If the name already has a DNS record, delete it first.
4. For sign-in on your own domain (`auth.<domain>`, which is also what Google's consent screen names), create its certificate in us-east-1, where Cognito needs it:
   ```sh
   aws cloudformation deploy --region us-east-1 --template-file aws/auth-certificate.yaml \
     --stack-name <stack>-auth-cert --parameter-overrides AuthDomainName=auth.<domain> HostedZoneId=<zone id>
   ```
   Put its output `CertificateArn` into `MULTI_AUTH_CERT_ARN` and deploy again.

## 5. Google login (optional)

1. Deploy once. The run summary shows the **Google OAuth redirect URI**: `https://auth.<domain>/oauth2/idpresponse` with step 4, otherwise Cognito's own `https://<stack>-<account id>.auth.<region>.amazoncognito.com/oauth2/idpresponse`.
2. In Google Cloud Console → Google Auth Platform: set up the consent screen (app name, support email, *External*), then create a **Web application** client with that redirect URI.
3. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` and deploy again. The landing page now shows **Continue with Google**.
4. To let everyone sign in with Google, not only test users: under **Branding**, add the home page `https://<domain>/`, the privacy policy `https://<domain>/privacy.html` and your domain as an authorised domain; then **Audience → Publish app**. Only `openid`, `email` and `profile` are used, so no app verification is needed. If you add a logo, Google wants brand verification, which needs your domain verified in Google Search Console (a DNS TXT record).

A Google sign-in and an email sign-up with the same address are two separate accounts.

## Testing accounts locally

`npm start` without `COGNITO_USER_POOL_ID` runs as one local user without login. To test against the deployed pool, put the stack outputs `UserPoolId`, `UserPoolClientId` and `CognitoDomain` into `.env` as `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` and `COGNITO_DOMAIN`, plus a `SESSION_SECRET`. `http://localhost:8787/auth/callback` is an allowed callback, so Google works locally too (`GOOGLE_LOGIN=true`).

## Notes

- **Updating:** push to `main`. Data is kept. Both tables and the user pool are `Retain`, so they even survive deleting the stack.
- **Updating the deploy role:** if `aws/github-deploy-role.yaml` changed, run the command from step 1 again before pushing.
- **Logs:** CloudWatch → `/aws/lambda/<stack>-reader` (app) and `/aws/lambda/<stack>-hourly` (each hourly run logs a one-line report: users, sources, new, embedded, translated).
- **Run the hourly refresh now:** `aws lambda invoke --function-name <the stack's HourlyFunction> out.json`.
- **Removing everything:** delete the stacks `<stack>`, `<stack>-github-oidc` and `<stack>-auth-cert` (us-east-1), then the two DynamoDB tables and the Cognito user pool by hand.
- **Seeing what gets uploaded:** `npm run build:aws`, then look in `.aws-build/`.
