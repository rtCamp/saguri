<?php
/**
 * The shape of `wp-admin/includes/noop.php`.
 *
 * WordPress declares empty no-argument stubs for the most-called functions in
 * the project, for requests that load none of it. Each stub makes the real
 * function an ambiguous name, and before argument counts were evidence the
 * ladder chose between the two by symbol id. 17,163 call sites in WordPress
 * core are this shape.
 */

namespace App\Stubs;

function label() {}

/** Declares no parameters and takes any number anyway. */
function collect()
{
    return func_get_args();
}
