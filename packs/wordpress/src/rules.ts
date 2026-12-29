/** What each WordPress function does with the name it is given: the kind of thing, the argument holding the name, and the link. */
export const RULES: Record<string, [string, number, string]> = {
  get_option: ['option', 0, 'reads'],
  get_site_option: ['option', 0, 'reads'],
  add_option: ['option', 0, 'writes'],
  update_option: ['option', 0, 'writes'],
  delete_option: ['option', 0, 'writes'],
  update_site_option: ['option', 0, 'writes'],
  add_site_option: ['option', 0, 'writes'],
  delete_site_option: ['option', 0, 'writes'],
  get_network_option: ['option', 1, 'reads'],
  add_network_option: ['option', 1, 'writes'],
  update_network_option: ['option', 1, 'writes'],
  delete_network_option: ['option', 1, 'writes'],
  get_user_option: ['meta', 0, 'reads'],
  update_user_option: ['meta', 1, 'writes'],
  delete_user_option: ['meta', 1, 'writes'],
  get_theme_mod: ['theme_mod', 0, 'reads'],
  set_theme_mod: ['theme_mod', 0, 'writes'],
  remove_theme_mod: ['theme_mod', 0, 'writes'],
  get_transient: ['transient', 0, 'reads'],
  set_transient: ['transient', 0, 'writes'],
  delete_transient: ['transient', 0, 'writes'],
  get_site_transient: ['transient', 0, 'reads'],
  set_site_transient: ['transient', 0, 'writes'],
  delete_site_transient: ['transient', 0, 'writes'],
  get_post_meta: ['meta', 1, 'reads'],
  update_post_meta: ['meta', 1, 'writes'],
  add_post_meta: ['meta', 1, 'writes'],
  delete_post_meta: ['meta', 1, 'writes'],
  get_user_meta: ['meta', 1, 'reads'],
  update_user_meta: ['meta', 1, 'writes'],
  get_term_meta: ['meta', 1, 'reads'],
  update_term_meta: ['meta', 1, 'writes'],
  get_comment_meta: ['meta', 1, 'reads'],
  update_comment_meta: ['meta', 1, 'writes'],
  add_user_meta: ['meta', 1, 'writes'],
  delete_user_meta: ['meta', 1, 'writes'],
  add_term_meta: ['meta', 1, 'writes'],
  delete_term_meta: ['meta', 1, 'writes'],
  add_comment_meta: ['meta', 1, 'writes'],
  delete_comment_meta: ['meta', 1, 'writes'],
  register_meta: ['meta', 1, 'registers'],
  register_post_meta: ['meta', 1, 'registers'],
  register_term_meta: ['meta', 1, 'registers'],
  wp_clear_scheduled_hook: ['action', 0, 'unschedules'],
  wp_unschedule_hook: ['action', 0, 'unschedules'],
  wp_unschedule_event: ['action', 1, 'unschedules'],
  register_post_status: ['post_status', 0, 'registers'],
  wp_register_ability: ['ability', 0, 'registers'],
  current_user_can: ['capability', 0, 'checks'],
  user_can: ['capability', 1, 'checks'],
  add_cap: ['capability', 0, 'writes'],
  remove_cap: ['capability', 0, 'writes'],
  wp_register_script: ['script', 0, 'registers'],
  wp_enqueue_script: ['script', 0, 'enqueues'],
  wp_register_style: ['style', 0, 'registers'],
  wp_enqueue_style: ['style', 0, 'enqueues'],
  add_command: ['cli_command', 0, 'registers'],
  registerBlockType: ['block', 0, 'registers'],
  serialize_block: ['api', -1, 'calls_api'],
};
/**
 * The names in RULES that also count as methods. The rest are functions, so
 * `$plugin->get_option()` is not WordPress's. A plugin's own
 * `current_user_can()` still names a WordPress capability.
 */
export const METHODS = ['add_cap', 'remove_cap', 'add_command', 'registerBlockType', 'current_user_can'];

/**
 * Functions given a callback that WordPress runs later: the kind of thing
 * registered, the argument naming it, and the arguments holding a callback. A
 * lifecycle hook has no name, so it takes the name of its callback.
 */
export const CALLBACKS: Record<string, [string, number, number[]]> = {
  add_settings_section: ['settings_section', 0, [2]],
  add_settings_field: ['setting', 0, [2]],
  register_setting: ['setting', 1, [2]],
  add_meta_box: ['meta_box', 0, [2]],
  wp_add_dashboard_widget: ['dashboard_widget', 0, [2, 3]],
  register_activation_hook: ['lifecycle', 1, [1]],
  register_deactivation_hook: ['lifecycle', 1, [1]],
  register_uninstall_hook: ['lifecycle', 1, [1]],
};
/** Stored data, whose names often end with an ID. */
export const STORED = ['option', 'theme_mod', 'transient', 'meta'];

/** Functions that schedule an action hook to run later, by the argument holding the hook name. */
export const SCHEDULERS: Record<string, number> = {
  wp_schedule_event: 2,
  wp_schedule_single_event: 1,
  as_schedule_single_action: 1,
  as_schedule_recurring_action: 2,
  as_schedule_cron_action: 2,
  as_enqueue_async_action: 0,
};

/** Functions that send an HTTP request to the URL in their first argument. */
export const REMOTE = [
  'wp_remote_get',
  'wp_remote_post',
  'wp_remote_request',
  'wp_safe_remote_get',
  'wp_safe_remote_post',
  'wp_safe_remote_request',
];

/** Admin menu pages: the argument positions of the page slug and the render callback. */
export const ADMIN_PAGES: Record<string, { slug: number; callback: number }> = {
  add_menu_page: { slug: 3, callback: 4 },
  add_submenu_page: { slug: 4, callback: 5 },
  ...Object.fromEntries(
    [
      'add_options_page',
      'add_management_page',
      'add_theme_page',
      'add_plugins_page',
      'add_users_page',
      'add_dashboard_page',
      'add_posts_page',
      'add_pages_page',
      'add_media_page',
      'add_links_page',
      'add_comments_page',
    ].map((name) => [name, { slug: 3, callback: 4 }]),
  ),
};
