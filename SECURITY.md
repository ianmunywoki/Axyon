# Security

Axyon handles financial, personal and business data. Please report suspected vulnerabilities privately to **security@radd.co.ke**. Do not open a public issue.

We acknowledge reports within 2 working days and keep you informed until the issue is fixed.

## Built-in checks

Every push and pull request runs:

- **Tests and type checks** (`test` job).
- **Secret scan** (`secrets` job): [gitleaks](https://github.com/gitleaks/gitleaks), pinned and checksum-verified, scans the full git history and fails the build if a key, token or password is committed. If it flags a real secret, rotate the secret first; removing it from the code is not enough.
- **Container images** (`images` job): both images are built (never pushed) from digest-pinned base images; the API image must refuse to start without its production settings; neither may run as root or contain `.env`, key or deployment files; the web image must serve pages read-only; both are scanned with [Trivy](https://github.com/aquasecurity/trivy) (pinned and checksum-verified), failing on critical vulnerabilities that have a fix. Actions are pinned to release commits.
- **Dependabot**: alerts and automatic fix pull requests for vulnerable dependencies, plus weekly version updates.

Never commit `.env` files or credentials. Use environment variables or the hosting provider's secret store.
