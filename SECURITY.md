# Security policy

## Supported versions

goatly is at 0.x. Security fixes go into the next release of `goatly` and the `@goatly/*` packages,
which share one version. Older versions get no fixes, so please update to the
[latest release](https://www.npmjs.com/package/goatly).

## Report a vulnerability

Please don't open a public issue. Report it in private instead:
[Report a vulnerability](https://github.com/goatly-org/goatly/security/advisories/new) (the Security
tab of this repository).

Helpful in a report:

- the package and its version (`npx gatsby info` prints them)
- what an attacker can do, and what they need for it
- the steps or a small site that shows it

We answer in the report, tell you there when a fix is planned, and publish an advisory together with
the fixed release. The advisory credits you, unless you prefer that it doesn't.

## What counts as a vulnerability

- A build or a page that goatly generated exposes data, or runs code, that neither the site nor its
  plugins put there.
- A website or another machine reads files or runs code through `gatsby develop` or `gatsby serve`, in
  a way that the site's configuration doesn't allow.
- A published package differs from what this repository builds.

`gatsby-config`, `gatsby-node`, and plugins are code that you chose to run: as in Gatsby, they have the
permissions of the build. What they do is not a vulnerability in goatly. `gatsby develop` is for
development and is not meant to be reachable from the internet.

Please report a vulnerability in a dependency, such as Vite, to its own project. Tell us as well if
goatly has to change its version range or how it uses the package.

## How releases are protected

GitHub Actions publishes to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers), so
no npm token is stored. Every version has a signed
[provenance](https://docs.npmjs.com/generating-provenance-statements) statement and is public only
after a maintainer approved it with two-factor authentication. To check the packages of your site:

```bash
npm audit signatures
```

The details are in [CONTRIBUTING.md](CONTRIBUTING.md#keeping-the-release-workflows-safe).
