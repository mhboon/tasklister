# Tasklister

Lists, sharing, agenda, priorities and recurring items, at
`https://<your-domain>`. See [`SPEC.md`](SPEC.md) (what) and
[`ARCHITECTURE.md`](ARCHITECTURE.md) (how); working conventions are in
[`CLAUDE.md`](CLAUDE.md).

- `infra/` — AWS CDK app, Lambda code (`lambda/`), GraphQL schema, tests
- `web/` — React + Vite frontend

## Local checks

```bash
nvm use && npm install
npm test                          # recurrence unit tests
npm run lint --workspace infra && npm run build --workspace infra
npm run lint --workspace web   && npm run build --workspace web
```

## First deploy (one-time)

Uses whatever AWS credentials are active (`aws login`). Region `eu-west-1`.

1. **Bootstrap both regions** (the certificate must be in us-east-1; popla
   probably already bootstrapped eu-west-1):
   ```bash
   cd infra
   npx cdk bootstrap aws://<account>/eu-west-1 aws://<account>/us-east-1
   ```
2. **Find the Route 53 zone ID** of your zone:
   `aws route53 list-hosted-zones-by-name --dns-name <your-zone>`
3. **Deploy the backend**, then build the web app with its outputs, then the rest:
   ```bash
   export HOSTED_ZONE_ID=<zone id>
   export HOSTED_ZONE_NAME=<your-zone>        # e.g. example.com
   export SITE_DOMAIN=<your-domain>           # inside the zone, e.g. lists.example.com
   npx cdk deploy TasklisterBackendStack --outputs-file cdk-outputs.json
   cp ../web/.env.example ../web/.env.local   # fill in ApiUrl / UserPoolId / UserPoolClientId
   (cd ../web && npm run build)
   npx cdk deploy TasklisterCertStack TasklisterWebStack
   npx cdk deploy TasklisterMailStack      # optional: items by email (needs the three variables above)
   npx cdk deploy TasklisterMcpStack       # optional: the MCP connector at mcp.<your-domain>
   ```
   The certificate validates through DNS in that zone; allow a few minutes.
4. **Create the first admin** (nothing exists to sign in with yet):
   ```bash
   POOL=<UserPoolId>; EMAIL=you@example.com
   aws cognito-idp admin-create-user --user-pool-id $POOL --username $EMAIL \
     --user-attributes Name=email,Value=$EMAIL Name=email_verified,Value=true \
     --message-action SUPPRESS
   aws cognito-idp admin-set-user-password --user-pool-id $POOL --username $EMAIL \
     --password '<temporary>'                       # no --permanent
   aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username $EMAIL \
     --group-name Admins
   ```
   Sign in, choose a real password, then add everyone else on the **Users** page.

## CI/CD setup (one-time)

```bash
cd infra
npx cdk deploy TasklisterGithubOidcStack -c githubRepo=<owner>/tasklister \
  -c githubOwnerId=<id> -c githubRepoId=<id>
```
Then in GitHub → Settings → Secrets and variables → Actions: secret
`AWS_DEPLOY_ROLE_ARN` (the printed `DeployRoleArn`), variables `AWS_REGION`
(`eu-west-1`), `HOSTED_ZONE_ID`, `HOSTED_ZONE_NAME` and `SITE_DOMAIN`. Until set, the deploy workflow skips itself.
Protect `main` (PR required) like popla.

CI builds the site before it deploys anything, so it also needs the outputs of the backend you deployed above (not
secret, they are in the public site). Without them the workflow fails. Do this again if one ever changes; the workflow
stops before the web stack when they differ.

```bash
gh variable set VITE_APPSYNC_URL --body "$(jq -r .TasklisterBackendStack.ApiUrl cdk-outputs.json)"
gh variable set VITE_USER_POOL_ID --body "$(jq -r .TasklisterBackendStack.UserPoolId cdk-outputs.json)"
gh variable set VITE_USER_POOL_CLIENT_ID --body "$(jq -r .TasklisterBackendStack.UserPoolClientId cdk-outputs.json)"
```

Every push to `main` deploys, and so does a daily schedule. Only the deploy job can sign in to AWS, and it runs no
project or dependency code, only the CDK CLI.

The daily run has nobody watching, so it uses `cdk deploy --require-approval broadening`: a stack that would get new
IAM permissions or an opened security group is not changed, and the run fails. Look at what changed (a dependency
update?) **before you merge or start anything else**, because a run you start yourself, by merging or with Run workflow,
deploys without asking. If it is fine, start the Deploy workflow by hand; running the failed run again keeps the check.

What this does and does not stop:

- It catches new statements in roles and policies, managed policies on a role or user, resource policies and security
  group rules, as the CDK CLI shows them.
- It does not catch changed Lambda code, a nested stack (the contents are not looked at), an IAM user or access key
  without a policy, or newer types such as `AWS::IAM::UserPolicy`. So it stops accidents and simple tampering, not an
  attacker who knows it is there.
- Stacks deployed before the refused one stay deployed, and the files of the refused one are already in the CDK bucket.

## Local frontend dev

`web/.env.local` with the backend's outputs, then `npm run dev --workspace web`.
This talks to the real (only) environment.
