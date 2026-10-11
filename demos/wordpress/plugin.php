<?php
/** Save an invoice and notify its listeners.
 * @param int $id Invoice ID.
 * @return void
 */
function save_invoice($id) {
    update_post_meta($id, 'invoice_status', 'saved');
    do_action('invoice_saved', $id);
}
/** Send the invoice to the accounting API. */
function notify_accounting($id) {
    wp_remote_post('https://accounting.example.com/invoices');
}
/** Return invoice data to the REST client. */
function invoice_endpoint() {
    save_invoice(42);
    return get_option('invoice_currency', 'USD');
}
add_action('invoice_saved', 'notify_accounting');
register_rest_route('demo/v1', '/invoice', array('methods' => 'POST', 'callback' => 'invoice_endpoint'));
WP_CLI::add_command('invoice sync', 'invoice_endpoint');
wp_schedule_event(time(), 'hourly', 'invoice_saved');
wp_register_script('demo-invoice', 'invoice.js', array('wp-api-fetch'));
wp_enqueue_script('demo-invoice');
