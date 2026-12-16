<?php
/**
 * A global, and the one place its type is stated.
 *
 * `global $wp_styles;` says the name is not a local and nothing more. WordPress
 * states the type once, in `wp_styles()`, and `$wp_styles->reset()` in
 * script-loader.php is one of six classes declaring `reset`. Two classes below
 * declare `reset` for the same reason.
 */

namespace App\Globals;

class Registry
{
    public function reset(): void
    {
    }
}

class Cache
{
    public function reset(): void
    {
    }
}

function registry(): Registry
{
    global $registry;

    if (! ($registry instanceof Registry)) {
        // The assignment is written inside a block, and the name is declared
        // global one scope out -- so the type belongs to that scope, where every
        // other function can see it.
        $registry = new Registry();
    }

    return $registry;
}

function clear(): void
{
    global $registry;

    $registry->reset();
}
