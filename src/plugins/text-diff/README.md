# Text Diff

This is the first-party adaptive diff plugin package.

- `index.tsx` registers the surface and launcher item contributions.
- `TextDiffSurface.tsx` owns the diff UI controls: text / JSON semantic / set modes, navigation, AI diff explanation, and editable dual editor wiring.
- `locales/{en,zh}.json` hold all user-facing copy; code references keys only.

The runtime registration comes from the same source plugin package through the bundled plugin loader.
