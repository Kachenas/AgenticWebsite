<?php

use Illuminate\Support\Facades\Route;

// The site itself is the Vue frontend (frontend/); Laravel serves the API under /api.
Route::get('/', fn () => response()->json(['service' => 'site-backend']));
