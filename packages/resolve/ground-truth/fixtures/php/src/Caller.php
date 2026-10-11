<?php

namespace App\Real;

function speak()
{
    // One argument. The stub takes none, so it is not what this calls -- and
    // neither declaration is in this file, so no same-file rung can shortcut it.
    label('Save');

    // Two arguments, and both declarations accept two: App\Real\collect declares
    // exactly that many, and App\Stubs\collect declares none but reads
    // func_get_args(), which in PHP means any number. Nothing separates them,
    // so this must stay a candidate list rather than become an answer.
    collect('a', 'b');
}
