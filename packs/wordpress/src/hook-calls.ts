export interface HookCall {
  /** Function whose call this is, e.g. `add_action`. */
  fn: string;
  /** Index of the argument holding the hook name. */
  nameArg: number;
  /** Index of the argument holding the callback, when there is one. */
  callbackArg?: number;
  priorityArg?: number;
  kind: 'action' | 'filter';
  role: 'fires' | 'listens' | 'removes';
}

/**
 * Registration functions, declaratively.
 *
 * Everything below is data rather than code because the shapes are regular.
 * The moment a framework needs something this cannot express -- Frappe's
 * `hooks.py` dict, for instance -- the pass is ordinary TypeScript and can just
 * do it, which is the point of scripted passes over a config-only surface.
 */
export const HOOK_CALLS: readonly HookCall[] = [
  { fn: 'do_action', nameArg: 0, kind: 'action', role: 'fires' },
  { fn: 'do_action_ref_array', nameArg: 0, kind: 'action', role: 'fires' },
  { fn: 'do_action_deprecated', nameArg: 0, kind: 'action', role: 'fires' },
  { fn: 'apply_filters', nameArg: 0, kind: 'filter', role: 'fires' },
  { fn: 'apply_filters_ref_array', nameArg: 0, kind: 'filter', role: 'fires' },
  { fn: 'apply_filters_deprecated', nameArg: 0, kind: 'filter', role: 'fires' },

  { fn: 'add_action', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'action', role: 'listens' },
  { fn: 'add_filter', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'filter', role: 'listens' },

  { fn: 'remove_action', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'action', role: 'removes' },
  { fn: 'remove_filter', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'filter', role: 'removes' },
];

export interface EntityCall {
  fn: string;
  nameArg: number;
  kind: string;
  /** Extra literal arguments worth keeping, by index and label. */
  extra?: Record<number, string>;
}

/**
 * Framework objects that become first-class nodes.
 *
 * REST routes are not here: a route is its namespace and path joined, with
 * callbacks inside an options array, and the facts pass builds it whole.
 */
export const ENTITY_CALLS: readonly EntityCall[] = [
  { fn: 'register_post_type', nameArg: 0, kind: 'post_type' },
  { fn: 'register_taxonomy', nameArg: 0, kind: 'taxonomy' },
  { fn: 'add_shortcode', nameArg: 0, kind: 'shortcode' },
  { fn: 'register_block_type', nameArg: 0, kind: 'block' },
  { fn: 'register_setting', nameArg: 1, kind: 'setting' },
  // A settings page field: its id is the option the page edits.
  { fn: 'add_settings_field', nameArg: 0, kind: 'setting', extra: { 3: 'page' } },
  { fn: 'add_meta_box', nameArg: 0, kind: 'meta_box' },
  { fn: 'wp_register_script', nameArg: 0, kind: 'script' },
  { fn: 'wp_enqueue_script', nameArg: 0, kind: 'script' },
  { fn: 'wp_register_style', nameArg: 0, kind: 'style' },
  { fn: 'wp_enqueue_style', nameArg: 0, kind: 'style' },
  { fn: 'wp_schedule_event', nameArg: 2, kind: 'cron_event' },
  { fn: 'wp_schedule_single_event', nameArg: 1, kind: 'cron_event' },
  { fn: 'register_activation_hook', nameArg: 1, kind: 'lifecycle' },
  { fn: 'register_deactivation_hook', nameArg: 1, kind: 'lifecycle' },
];
