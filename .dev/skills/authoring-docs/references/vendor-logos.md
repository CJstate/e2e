# Vendor logos

The sidebar shows an icon on each group (`icon` on the group in
`docs/docs.json`), never on a page. Don't set `icon:` in a page's frontmatter;
`pnpm docs:check` fails on one.

**A vendor page gets the vendor's logo on its cards.** A vendor page is
every page under `docs/integrations/`, `docs/ci/`, and `docs/migrate/`
except an `index.mdx`. Never use a Font Awesome icon for it, not even as a
placeholder:

- Put the logo at `docs/images/integrations/<brand>.svg`, in brand colors.
  Use it on every `<Card>` that links to the page.
- Every vendor page also gets a card on its section's overview:
  `docs/integrations/index.mdx`, `docs/ci.mdx`, or `docs/migrate/index.mdx`.
- A near-black mark disappears in dark mode, and the site has no rule that
  inverts it yet (Expo's mark has this problem). Say so in the PR.

Take the logo from the vendor's own site or press kit, usually the favicon
SVG for the mark. If you can't get a logo, stop and ask the user. Don't
ship the page without one. `scripts/check-docs-logos.ts` (in
`pnpm docs:check`) fails on a card without a logo or a vendor page with no
overview card.

