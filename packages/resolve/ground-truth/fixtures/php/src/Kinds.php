<?php
/**
 * A function and a method sharing one name, in one file.
 *
 * This is the shape that cost WordPress core two false edges: a `->` call
 * reaching the same-file *function*, and a bare call reaching the enclosing
 * class's *method*. Neither is expressible in PHP, so both must be refused
 * however tempting the name match is.
 */

namespace App;

function is_active(): bool
{
    return true;
}

class Session
{
    public function is_active(): bool
    {
        return false;
    }

    public function check(Session $other): bool
    {
        // A call with a receiver: must reach Session::is_active, never the
        // is_active() function declared above in this same file.
        return $other->is_active();
    }
}

class Counter
{
    public function count(): int
    {
        return 0;
    }

    public function total(array $items): int
    {
        // A bare call inside a class that declares a `count` method. PHP does
        // not resolve this to $this->count(); it is the builtin, and there is
        // no builtin in this tree, so it must abstain.
        return count($items);
    }
}

class Caught
{
    /**
     * A receiver whose type is stated and does not have the member.
     *
     * `Boom` is not declared anywhere in this tree, so `explode()` has no
     * target here and no name rung should look for one -- not even the
     * `explode` method on Session below, which is the only one in the tree and
     * is exactly what the globally-unique rung would have offered.
     */
    public function run(): void
    {
        try {
            risky();
        } catch (Boom $b) {
            $b->explode();
        }
    }
}

class Detonator
{
    public function explode(): void
    {
    }
}
