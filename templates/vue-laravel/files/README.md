# Website

A Vue 3 frontend (`frontend/`) and a Laravel 12 API (`backend/`).

## Frontend

Requires Node.js 22 or later and no packages.

| Command           | What it does                                             |
| ----------------- | -------------------------------------------------------- |
| `npm run build`   | Builds the frontend into `frontend/dist/`                |
| `npm test`        | Frontend content, metadata, and link checks              |
| `npm run preview` | Builds and serves the frontend at http://127.0.0.1:4173/ |

## Backend

Requires PHP 8.2+ and Composer.

```sh
cd backend
composer install
cp .env.example .env
php artisan key:generate
php artisan test
php artisan serve
```

`POST /api/contact` validates `{ name, email, message }` and returns 202, or 422 with errors.

Serve the frontend and the API from the same origin so the contact form can reach `/api/contact`.
