<?php

namespace App\Real;

function speak()
{
    // One argument. The stub takes none, so it is not what this calls -- and
    // neither declaration is in this file, so no same-file rung can shortcut it.
    label('Save');

    // Two arguments, which both declarations accept. The namespace separates
    // them: PHP looks in App\Real and then the global one, never in App\Stubs.
    collect('a', 'b');
}
