<?php

namespace App\Http\Controllers;

use App\Http\Requests\ContactRequest;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\Log;

class ContactController
{
    /**
     * Accept a contact inquiry. Inquiries are written to the application log; replace this with
     * mail or a database model when the project requires it.
     */
    public function __invoke(ContactRequest $request): JsonResponse
    {
        $inquiry = $request->validated();

        Log::info('contact inquiry received', [
            'name' => $inquiry['name'],
            'email' => $inquiry['email'],
            'length' => mb_strlen($inquiry['message']),
        ]);

        return response()->json(['status' => 'received'], 202);
    }
}
