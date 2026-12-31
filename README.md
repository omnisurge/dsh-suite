# Omnisurge DSH Suite

Independent extensions for DeepSeek Harness. This curated source export contains the Suite build inputs and portable checks.

## Terms

The [Omnisurge Source Available License 1.0](LICENSE) covers designated Suite code. This source-available license permits commercial use, modification, redistribution and ordinary AI-assisted development. [NoClaude](NOCLAUDE.md) explains the restrictions on collection for model training, fine-tuning and distillation. The Chinese text governs.

The [prior MIT grant](packages/suite/NOTICE-MIT.txt) and third-party licenses remain in effect for the materials they cover. The [data terms](packages/suite/DATA-TERMS.md) and [service terms](packages/suite/SERVICE-TERMS.md) apply only when separately adopted and accepted.

The MCP observer and its inlined code are governed by the [SDK module license](vendor/dsh-sdk/LICENSE) and [notice](vendor/dsh-sdk/NOTICE). The original module is included unchanged. It may be redistributed with the Suite and its modifications.

The [GitHub hosting exception](GITHUB-EXCEPTION.md) permits GitHub and its affiliates to use the public repository and release assets under section D.4 of the GitHub Terms of Service, including for model training. It covers the bundled MCP module and grants no additional training rights to other users.

## Build and portable checks

Use Node.js 24 and the pnpm version declared in package.json. Run `pnpm install --frozen-lockfile`, `pnpm run build` and `pnpm run test:portable`.

The release version is declared in `packages/suite/package.json`. Building does not install the Suite or establish compatibility with other platforms.
