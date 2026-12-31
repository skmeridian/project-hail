# Governance

How Project Hail is run today.

## Current model

Hail has a single maintainer ([`@TheSaltyKorean`](https://github.com/TheSaltyKorean)), acting for SK Meridian LLC, which holds the copyright and offers the commercial licenses.

The maintainer:

- sets the roadmap and decides what is in scope;
- reviews and merges every pull request;
- cuts releases;
- handles security reports and Code of Conduct reports.

There is no steering committee and no voting process.

## How decisions are made

- Day-to-day decisions happen in issues and pull requests, in the open.
- Decisions that shape the architecture or the project's direction are recorded as architecture decision records in [docs/decisions/](docs/decisions/README.md). Anyone may propose one through a pull request.
- The maintainer makes the final call and explains it in writing.

## Merging

Changes to `main` go through pull requests and must pass the `ci` status check. That applies to the maintainer as well.

## Contributions and ownership

Contributors keep the copyright in their contributions and grant SK Meridian LLC a licence under the [contributor licence agreement](CLA.md). That grant is what allows the project to be offered under both the PolyForm Small Business License and commercial licenses.

## Continuity

Hail has one maintainer. Whoever depends on it carries the risk that the work stops. If the project is discontinued, the top of the README will say so. The licence you received with any released version continues to apply to that version.

## Changing this document

As the project grows, this model is expected to change (for example by adding maintainers). Changes to governance are made by pull request and recorded in an ADR.
