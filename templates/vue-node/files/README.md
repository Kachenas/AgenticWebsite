# Website

A Vue 3 site served by a small Node.js server that also provides a JSON API. No packages are
needed: Vue is vendored in `src/vendor/` and the server uses only Node.js built-ins.

## Commands

| Command           | What it does                                                   |
| ----------------- | -------------------------------------------------------------- |
| `npm run build`   | Validates the content and builds the site into `dist/`         |
| `npm test`        | Site checks and API tests                                      |
| `npm run preview` | Builds, then starts the site and API at http://127.0.0.1:4173/ |
| `npm start`       | Starts the server (`HOST`, `PORT`, `DATA_DIR`)                 |

## API

- `GET /api/health` returns `{ "status": "ok" }`.
- `POST /api/contact` with `{ name, email, message }` returns 202, or 400 with field errors.
  Inquiries are appended to `DATA_DIR/inquiries.jsonl`.

## Where to make changes

- `src/content/site.json`, `src/styles/theme.css`, and `public/images/` for content and brand.
- `server/` for API routes, with tests in `tests/`.

Base template files are listed in `.atlas/template.lock.json`.
