# 0002. License

- Status: Accepted
- Date: 2026-12-24

## Context

The project should be free to use for individuals and small organisations, and should be able to fund its own development from larger organisations that benefit from it. Permissive and copyleft open source licences were considered; neither asks profitable businesses to pay.

## Decision

Project Hail is licensed under the **PolyForm Small Business License 1.0.0**, and **paid commercial licenses** are offered by **SK Meridian LLC**, the copyright holder, to organisations that the PolyForm terms do not cover.

- The `LICENSE` file holds the unmodified PolyForm text followed by a `Required Notice` line naming the copyright holder.
- `COMMERCIAL-LICENSE.md` explains the model in plain language and how to ask for a commercial license.
- `package.json` declares `PolyForm-Small-Business-1.0.0`.

## Consequences

- **Wording.** This license is not approved by the Open Source Initiative. Hail is always described as **"source-available"**, never as "open source". This applies to the README, documentation, package metadata, commit messages and any announcement.
- **Contributor licence agreement.** Offering the same code under two sets of terms requires the right to relicense contributions. Contributions are therefore accepted only under the agreement in `CLA.md`, a licence grant under which contributors keep their copyright. The agreement is a draft pending legal review; agreement is recorded through a pull request checkbox until a proper signing process exists.
- **No OpenSSF Best Practices badge.** That programme requires software released under an open source licence, so Hail does not qualify and will not claim it. The OpenSSF Scorecard workflow still runs, because its checks are useful regardless of licence.
- **Dependencies.** Hail may depend on permissively licensed packages. Copyleft dependencies whose terms would conflict with commercial licensing must not be added.
- **Adoption cost.** Some organisations do not use source-available software, and some package ecosystems and distributions exclude it. This is accepted.
- **Open items.** The commercial license text and pricing do not exist yet, and both it and the CLA need legal review. No contact address has been published; inquiries go through an issue form.
