<?php
/**
 * `new class extends Base { ... }` -- a class with no name.
 *
 * The trap is that the enclosing class declares the same member. Visited
 * without a scope of its own, the anonymous body takes Host's qname and its
 * `$this` binds to Host, so `$this->tag()` reaches Host::tag. That is what
 * happened to the anonymous WP_HTML_Processor subclass in WordPress's
 * class-wp-block.php: ten references looked up on WP_Block.
 */

namespace App;

class Base
{
    public function tag(): string
    {
        return 'base';
    }
}

class Host
{
    public function tag(): string
    {
        return 'host';
    }

    public function make(): Base
    {
        return new class extends Base {
            public function shout(): string
            {
                // Inherited from Base, the anonymous class's parent. Never
                // Host::tag, however close it is written.
                return $this->tag();
            }
        };
    }
}
