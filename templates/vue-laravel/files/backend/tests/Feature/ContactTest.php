<?php

namespace Tests\Feature;

use Tests\TestCase;

class ContactTest extends TestCase
{
    public function test_health_endpoint(): void
    {
        $this->getJson('/api/health')->assertOk()->assertJson(['status' => 'ok']);
    }

    public function test_valid_inquiry_is_accepted(): void
    {
        $this->postJson('/api/contact', [
            'name' => 'Ana',
            'email' => 'ana@example.com',
            'message' => 'Hello',
        ])->assertStatus(202)->assertJson(['status' => 'received']);
    }

    public function test_invalid_inquiry_is_rejected(): void
    {
        $this->postJson('/api/contact', ['name' => 'Ana'])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['email', 'message']);
    }
}
