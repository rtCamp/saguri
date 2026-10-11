<?php
/**
 * Where a type is stated outside a signature.
 *
 * Two classes declare `read`, so every call below is ambiguous by name and by
 * argument count. What separates them is the type of the receiver -- from an
 * assignment, a declared property type, a `@var` docblock, a promoted
 * constructor property, or an `instanceof` guard.
 */

namespace App\Fields;

class Reader
{
    public function read(): string
    {
        return 'r';
    }
}

class Writer
{
    public function read(): string
    {
        return 'w';
    }
}

class Store
{
    /**
     * WordPress is mostly older than typed properties, so the docblock is
     * often the only place the type appears.
     *
     * @var Reader
     */
    private $legacy;

    private Writer $typed;

    public function __construct(private Reader $injected)
    {
    }

    public function viaAssignment(): string
    {
        $tool = new Writer();
        return $tool->read();
    }

    public function viaDocblock(): string
    {
        return $this->legacy->read();
    }

    public function viaDeclaredType(): string
    {
        return $this->typed->read();
    }

    public function viaPromotedProperty(): string
    {
        return $this->injected->read();
    }

    public function eitherWay(bool $flag): string
    {
        $tool = new Reader();
        if ($flag) {
            $tool = new Writer();
        }

        // Assigned two types in one scope. That says `$tool` is a local and
        // says nothing reliable about which class, so resolving it to whichever
        // was written first would be a guess wearing a type's clothes.
        return $tool->read();
    }

    public function narrowed($thing): string
    {
        if ($thing instanceof Writer) {
            // Certain here, and only here: the parameter has no type at all.
            return $thing->read();
        }

        return '';
    }
}
