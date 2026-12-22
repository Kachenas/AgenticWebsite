# Website

A single-page marketing site built with Vue 3. It needs no packages: Vue is vendored in
`src/vendor/` and the build is a small Node.js script.

## Commands

| Command           | What it does                                                             |
| ----------------- | ------------------------------------------------------------------------ |
| `npm run build`   | Validates the content and builds the site into `dist/`                   |
| `npm test`        | Content, metadata, accessibility, and link checks on a fresh build       |
| `npm run preview` | Builds, then serves `dist/` at http://127.0.0.1:4173/ (`PORT` to change) |

## Where to make changes

- `src/content/site.json`: all text, navigation, and sections. The build rejects invalid content.
- `src/styles/theme.css`: brand colours, fonts, and spacing.
- `public/images/`: images referenced from the content.

Everything else is base template code (see `.atlas/template.lock.json`). Change it when a
requirement needs it; Atlas reports such changes as divergence from the template.
