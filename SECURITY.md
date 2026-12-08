# Security Policy

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them via email to: **security@riffado.com** (or create a private GitHub security advisory)

You should receive a response within 48 hours. If for some reason you do not, please follow up via email to ensure we received your original message.

Please include the following information in your report:

- Type of issue (e.g. buffer overflow, SQL injection, cross-site scripting, etc.)
- Full paths of source file(s) related to the manifestation of the issue
- The location of the affected source code (tag/branch/commit or direct URL)
- Any special configuration required to reproduce the issue
- Step-by-step instructions to reproduce the issue
- Proof-of-concept or exploit code (if possible)
- Impact of the issue, including how an attacker might exploit it

This information will help us triage your report more quickly.

## Security Best Practices

- Generate a random `BETTER_AUTH_SECRET` and a random 64-hex-character
  `ENCRYPTION_KEY`. Keep your environment files out of version control.
- Choose a strong database password and restrict database access to the
  services and operators that need it.
- Put internet-facing installs behind an HTTPS reverse proxy and restrict
  direct access to the app port.
- The default app container runs as root, including when it processes
  uploads with FFmpeg. Keep the image up to date and limit host mounts to
  the paths the deployment needs.
- Protect recordings and backups with filesystem permissions or private
  bucket policies.

## Security Updates

See the release notes for fixes and GitHub Security Advisories for published advisories.

## Disclosure Policy

When we receive a security bug report, we will:

1. Confirm the problem and determine affected versions
2. Audit code to find similar problems
3. Prepare a fix
4. Release new versions as soon as possible

We aim for a 90-day disclosure timeline from report to public disclosure.

## Credits

We appreciate the security research community and will acknowledge researchers who report valid security issues (with permission).

## Contact

For security concerns: security@riffado.com
For general issues: GitHub Issues
For discussions: GitHub Discussions
