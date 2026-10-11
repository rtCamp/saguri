/** Synchronize an invoice from the client. */
export function syncInvoice() {
  return frappe.call({method: 'app.api.sync_invoice'});
}
frappe.ui.form.on('Invoice', {refresh: syncInvoice});
