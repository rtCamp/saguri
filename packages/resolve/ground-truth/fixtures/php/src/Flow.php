<?php
/**
 * Types that arrive from a call rather than from a declaration.
 *
 * Both classes below declare `shift` and `value`, so nothing separates them by
 * name or by argument count. sodium_compat is written this way throughout: PHP 5
 * code with no type declarations at all, where every type is in a docblock and
 * every local is whatever the last call returned.
 */

namespace App\Flow;

class Int32
{
    /** @return Int32 */
    public function shift()
    {
        return $this;
    }

    public function value(): int
    {
        return 32;
    }
}

class Int64
{
    /** @return Int64 */
    public function shift()
    {
        return $this;
    }

    public function value(): int
    {
        return 64;
    }
}

class Carry
{
    /**
     * @param Int64 $start
     * @return Int64
     */
    public function twice($start)
    {
        // The parameter's type is stated only in the docblock.
        $carry = $start->shift();

        // And `$carry` is whatever that call returned.
        return $carry->shift();
    }

    public function chained(Int64 $start): int
    {
        // The receiver is not a variable at all: it is a call, and what that
        // call returns is the only thing that says what `value` is called on.
        return $start->shift()->value();
    }
}
