<?php
/**
 * A receiver that is a class name, and `parent::`.
 *
 * Both state their target exactly, and both used to resolve by bare name.
 * WordPress's sodium_compat calls `ParagonIE_Sodium_Crypto32::box_secretkey()`
 * one line after `ParagonIE_Sodium_Crypto::box_secretkey()`, and a bare
 * `box_secretkey` cannot tell them apart.
 */

namespace App;

class Crypto
{
    public static function seal(string $message): string
    {
        return $message;
    }
}

class Crypto32 extends Crypto
{
    public static function seal(string $message): string
    {
        // The base class states the target: never Crypto32::seal, the method
        // this call is written inside.
        return parent::seal($message);
    }
}

class Dispatcher
{
    public function dispatch(string $message): string
    {
        // Two classes declare `seal`. The receiver says which one.
        return Crypto32::seal($message);
    }
}
