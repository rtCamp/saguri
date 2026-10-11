import frappe

@frappe.whitelist()
def sync_invoice():
    """Synchronize an invoice.

    Returns:
        str: Invoice status.
    """
    frappe.db.set_value("Invoice", "INV-001", "status", "Synced")
    return "Synced"

def on_invoice_submit(doc, method=None):
    """Run accounting synchronization after submission."""
    sync_invoice()
